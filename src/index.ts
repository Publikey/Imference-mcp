#!/usr/bin/env node
/**
 * imference-mcp — MCP server (stdio) wrapping the Imference generation API.
 *
 * Environment:
 *   IMFERENCE_API_KEY              Bearer key for the credits rail, read once at startup
 *   IMFERENCE_API_KEY_FILE         path of a file holding that key, re-read before each call
 *                                  (the key can be added after the server started). With
 *                                  neither: the key of the Imference Desktop account, when
 *                                  Desktop lets agents use it
 *   IMFERENCE_WALLET_PRIVATE_KEY   EVM private key (USDC on Base) for the x402 rail
 *   IMFERENCE_X402_MAX_USD         hard cap per x402 payment (default 10; enforced
 *                                  server-side, whatever the tool call asks for)
 *   IMFERENCE_X402_SESSION_MAX_USD cumulative x402 cap for this process (default: off)
 *   IMFERENCE_BASE_RPC_URL         Base mainnet RPC for wallet_balance (default mainnet.base.org)
 *   IMFERENCE_BASE_URL             API base URL (default https://imference.com)
 *   IMFERENCE_DESKTOP_URL / _TOKEN override Imference Desktop's local API discovery
 *                                  (default: <UserConfigDir>/imference-desktop-go/local-api.json)
 *   IMFERENCE_TOOLS_CATALOG        'bundled' = skip fetching the live editing-tool catalog
 *
 * At least one of an Imference key / a wallet is needed to generate; catalog tools and
 * status polling work without any credential.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  acceptsLoras,
  computeCreditCost,
  ImferenceClient,
  ImferenceError,
  isEditModel,
  isVideoModel,
  modelKind,
  MAX_LORAS,
  resolveFormat,
  type GeneratePayload,
  type MediaRow,
} from "./client.js";
import { loadCatalog, type Catalog } from "./catalog.js";
import {
  batchNote,
  KEY_RESTART_HINT,
  mediaSummary,
  pendingFields,
  pendingNote,
  progressReporter,
  readKeyFile,
  reportPending,
  SubmitOnce,
  withHeartbeat,
  type ProgressExtra,
  type Submitted,
} from "./cloud-wait.js";
import { DesktopClient } from "./desktop.js";
import { VERSION } from "./version.js";
import { isRemoteUrl, localAvailability, planGenerate, runLocalGenerate } from "./generate.js";
import { checkLocal, isLocalRequestId, LOCAL_WAIT_DEFAULT_S } from "./local-jobs.js";
import { reportCloudEnd, reportCloudStart } from "./agent-report.js";
import { fail, ok, previewFromUrl, type ContentBlock } from "./results.js";
import {
  buildMcpTool,
  isToolMedia,
  listToolsSummary,
  previewOutputs,
  resolveRail as resolveRailFor,
  runEditTool,
  summarizeToolMedia,
  waitForStatus,
  type ToolsContext,
} from "./tools.js";

function envNumber(name: string, fallback?: number): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.error(`Ignoring invalid ${name}='${raw}' (expected a non-negative number)`);
    return fallback;
  }
  return n;
}

const client = new ImferenceClient({
  baseUrl: process.env.IMFERENCE_BASE_URL ?? "https://imference.com",
  apiKey: process.env.IMFERENCE_API_KEY,
  walletPrivateKey: process.env.IMFERENCE_WALLET_PRIVATE_KEY,
  x402MaxUsdPerCall: envNumber("IMFERENCE_X402_MAX_USD", 10),
  x402SessionMaxUsd: envNumber("IMFERENCE_X402_SESSION_MAX_USD"),
  baseRpcUrl: process.env.IMFERENCE_BASE_RPC_URL,
});

/** Operator-chosen model used when a generate call doesn't name one. */
const DEFAULT_MODEL = process.env.IMFERENCE_DEFAULT_MODEL;

const server = new McpServer({
  name: "imference",
  version: VERSION,
});

// ---------------------------------------------------------------------------
// The credits key: IMFERENCE_API_KEY (read at startup), else the file named
// by IMFERENCE_API_KEY_FILE, else Imference Desktop's Imference key. The file
// is read before each tool call and Desktop asked (cached a few seconds), so a
// key added after the server started, or Desktop's permission turned off,
// applies at once.
// ---------------------------------------------------------------------------

const ENV_API_KEY = process.env.IMFERENCE_API_KEY || undefined;
const API_KEY_FILE = process.env.IMFERENCE_API_KEY_FILE || undefined;
let keySource: "env" | "file" | "desktop" | "none" = ENV_API_KEY ? "env" : "none";
let keySyncedAt = 0;
let keySync: Promise<void> | undefined;
const KEY_SYNC_MS = 5000;

/** Parallel tool calls share one Desktop lookup (and all wait for it). */
async function syncKey(): Promise<void> {
  if (ENV_API_KEY) return;
  // The file is read on every call (it is cheap): a key written to it works
  // on the very next call.
  if (API_KEY_FILE) {
    const key = await readKeyFile(API_KEY_FILE);
    if (key) {
      client.setApiKey(key);
      keySource = "file";
      return;
    }
  }
  if (keySync && Date.now() - keySyncedAt < KEY_SYNC_MS) return keySync;
  keySyncedAt = Date.now();
  keySync = lookupKey().catch(() => {
    client.setApiKey(undefined, noKeyHint());
    keySource = "none";
  });
  return keySync;
}

/** Why no key was found, in terms of how this server was configured. */
function noKeyHint(desktopHint?: string): string {
  const own = API_KEY_FILE
    ? `IMFERENCE_API_KEY_FILE is set to '${API_KEY_FILE}' but that file is missing or empty: ` +
      "write the key in it (no restart needed, it is re-read on every call)."
    : KEY_RESTART_HINT;
  return desktopHint ? `${own} ${desktopHint}` : own;
}

async function lookupKey(): Promise<void> {
  const ep = await desktop.endpoint();
  if ("error" in ep) {
    client.setApiKey(undefined, noKeyHint());
    keySource = "none";
    return;
  }
  const c = await desktop.cloudCredentials(ep);
  client.setApiKey(
    c.api_key,
    noKeyHint(
      c.code === "not_allowed"
        ? "Or let this server use Imference Desktop's Imference key: in Imference Desktop, turn on Settings › AI agents › " +
            "Let AI agents spend my credits (the user must do it)."
        : c.code === "no_api_key"
          ? "Imference Desktop has no Imference key yet: the user can buy credits in it (Settings › Credits & key)."
          : undefined,
    ),
  );
  keySource = c.api_key ? "desktop" : "none";
}

/** server.registerTool, refreshing the key (file / Desktop) before each call. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const registerTool = ((name: string, config: any, cb: (...a: any[]) => any) =>
  server.registerTool(name, config, async (...a: unknown[]) => {
    await syncKey();
    return cb(...a);
  })) as typeof server.registerTool;

/** Desktop's local models (empty when Desktop isn't running). Never throws. */
async function localModels() {
  const probe = await desktop.probe();
  if (!probe.reachable) return localAvailability(undefined);
  return localAvailability(await desktop.generationInfo(probe.endpoint));
}

/** generate calls already submitted by this process, by client_request_id. */
const submitted = new SubmitOnce();

/**
 * Best-effort inline preview of a finished image so the agent can SEE the
 * result and iterate on its prompt. Skips videos, oversized files, and any
 * download hiccup — the URL in the JSON is always the source of truth.
 */
async function imagePreview(media: MediaRow): Promise<ContentBlock[]> {
  if (media.Kind !== "image") return [];
  return previewFromUrl(client, media.URL, media.Format);
}

// ---------------------------------------------------------------------------
// Catalog tools (no Imference key required)
// ---------------------------------------------------------------------------

registerTool(
  "list_models",
  {
    title: "List Imference models",
    description:
      "Overview of the generation models, made for PICKING the right one for the need: kind " +
      "(image or video; kind image-edit lists the instruction-edit models of edit_with_instructions instead), style/family, one-line description, cost in credits (1 credit = " +
      "$0.001), and capabilities (img2img, audio). Once a model is chosen, call get_model for " +
      "its full description, recommended prompting and exact parameter bounds before generating.",
    inputSchema: {
      kind: z
        .enum(["image", "video", "image-edit", "all"])
        .optional()
        .describe(
          "Filter by kind (default: image + video, the generation models). image-edit = the " +
            "instruction-edit models for edit_with_instructions; all = everything.",
        ),
    },
  },
  async ({ kind }) => {
    try {
      const [models, local] = await Promise.all([client.listModels(), localModels()]);
      const rows = models
        .map((m) => ({
          model_code: m.model_code,
          name: m.name,
          kind: modelKind(m),
          cost_credits: m.im_cost,
          description: m.short_description || m.medium_description || m.description,
          family: m.family_name || undefined,
          // How this model wants to be prompted — decisive for output quality.
          prompt_style:
            m.family_prompt_style === "tags"
              ? "tags (comma-separated booru-style tags)"
              : m.family_prompt_style === "natural"
                ? "natural language"
                : undefined,
          img2img: m.accepts_image_input ? true : undefined,
          audio: m.has_audio ? true : undefined,
          engine: m.im_engine || undefined,
          // Instruction-edit models are used through edit_with_instructions.
          edit_model: isEditModel(m) ? true : undefined,
          max_duration_s: m.duration_s_max ?? undefined,
          // Imference Desktop on this computer: ready = generate with run_on local (free).
          local: local.get(m.model_code),
        }))
        .filter((m) => (kind ? kind === "all" || m.kind === kind : m.kind !== "image-edit"));
      return ok({
        count: rows.length,
        models: rows,
        note:
          "Call get_model with a model_code for full details (parameters, bounds, formats, prompting tips). " +
          "Instruction-edit models (kind image-edit, list them with kind: \"image-edit\") edit an existing " +
          "image from a plain-words instruction: use them with the edit_with_instructions tool (its `model`), " +
          "never with generate." +
          (local.size
            ? " `local: ready` = Imference Desktop runs it on this computer for free (generate's default " +
              "run_on 'auto' uses it); `not_downloaded` = download it in Desktop first."
            : ""),
      });
    } catch (e) {
      return fail(e);
    }
  },
);

registerTool(
  "get_model",
  {
    title: "Get full details of one model",
    description:
      "Everything about one model before generating with it: full description, how to prompt it " +
      "(style and recommended prompt prefix), the exact parameters it accepts with bounds and " +
      "defaults (the same list the API validates against — anything else is refused with a 400), " +
      "its output formats with price multipliers, and its capabilities.",
    inputSchema: {
      model: z.string().describe("Model code from list_models"),
    },
  },
  async ({ model }) => {
    try {
      const [models, formats] = await Promise.all([client.listModels(), client.listFormats()]);
      const m = models.find((x) => x.model_code === model);
      if (!m) {
        return fail(
          new ImferenceError(`Unknown model '${model}'. Use list_models to see valid model codes.`),
        );
      }
      return ok({
        model_code: m.model_code,
        name: m.name,
        kind: modelKind(m),
        family: m.family_name || undefined,
        engine: m.im_engine || undefined,
        edit_model: isEditModel(m)
          ? {
              tool: "edit_with_instructions",
              note: "Instruction-edit model: pass it as `model` to edit_with_instructions (image + instruction).",
            }
          : undefined,
        cost_credits: m.im_cost,
        cost_note:
          "Base cost per generation. Multiplied by the chosen format's credit_multiplier, " +
          "by batch_nbr, and (video) by the clip duration over the model's default.",
        description: m.medium_description || m.short_description || undefined,
        details: m.description || undefined,
        prompting: {
          style:
            m.family_prompt_style === "tags"
              ? "tags — comma-separated booru-style tags (quality tags, subject, setting), not sentences"
              : "natural language sentences",
          // The API does NOT prepend it — the client is expected to.
          recommended_prompt_prefix: m.prompt_pre
            ? { value: m.prompt_pre, note: "Prepend this to your prompt yourself for best quality." }
            : undefined,
          default_negative_prompt: m.prompt_negative
            ? {
                value: m.prompt_negative,
                note:
                  "Applied by the server when negative_prompt is omitted. Sending your own " +
                  "REPLACES it entirely — to add exclusions, include these tags plus yours.",
              }
            : undefined,
        },
        // The enforced schema: what generate may send for this model.
        parameters: m.parameters ?? undefined,
        formats: formats
          .filter((f) => f.model_code === m.model_code)
          .map((f) => ({
            format_code: f.format_code,
            width: f.width,
            height: f.height,
            ratio: f.ratio,
            is_default: f.is_default,
            credit_multiplier: f.credit_multiplier ?? 1,
          })),
        capabilities: {
          image_input: m.accepts_image_input
            ? { max_images: m.image_input_max ?? 1, note: "Pass a source image with img_url." }
            : false,
          audio: !!m.has_audio,
          // Opt-in only — see list_loras. A flag, not a list, on purpose.
          loras: acceptsLoras(m)
            ? { max: MAX_LORAS, note: "Only when the user asks for one — see list_loras." }
            : false,
        },
      });
    } catch (e) {
      return fail(e);
    }
  },
);

registerTool(
  "list_formats",
  {
    title: "List model formats",
    description:
      "List the predefined output formats per model: format_code (e.g. 'square', 'portrait', " +
      "'landscape-wide'), its resolution/ratio, and its price multiplier (credit_multiplier — HD " +
      "tiers bill more). Pass a format_code to generate to pick a size; each model has a default.",
    inputSchema: {
      model: z.string().optional().describe("Filter formats for a single model_code"),
    },
  },
  async ({ model }) => {
    try {
      const formats = await client.listFormats();
      const rows = formats.filter((f) => !model || f.model_code === model);
      return ok({ count: rows.length, formats: rows });
    } catch (e) {
      return fail(e);
    }
  },
);

const LORA_OPT_IN =
  "LoRAs are OPT-IN: only use one when the user explicitly asks for a LoRA, or for a specific " +
  "style / character / effect they want added that the model can't do on its own. A LoRA " +
  "strongly changes the output (some are deliberately lo-fi or stylized), so never add one " +
  "on your own initiative to 'improve' an image — if one looks relevant, SUGGEST it to the " +
  "user and wait for their go-ahead.";

registerTool(
  "list_loras",
  {
    title: "List curated LoRAs",
    description:
      "List the curated LoRAs (add-ons that push a style, character or effect on top of a " +
      "model) with their pre-tuned weights and trigger words. " +
      LORA_OPT_IN +
      " Don't call this before every generation — only when LoRAs are in play. Pass model to " +
      "keep the ones that go on that model (a LoRA only works on its compatible families).",
    inputSchema: {
      model: z.string().optional().describe("Only the LoRAs compatible with this model_code"),
      category: z
        .string()
        .optional()
        .describe("Filter by category: style, character, concept, clothing, pose, detail, other"),
    },
  },
  async ({ model, category }) => {
    try {
      const loras = await client.listLoras(model);
      const rows = loras
        .filter((l) => !category || l.category === category)
        .map((l) => ({
          lora_code: l.lora_code,
          name: l.name,
          category: l.category || undefined,
          description: l.medium_description || l.short_description || undefined,
          // Full write-up: usually carries the creator's prompting tips.
          details: l.description || undefined,
          compatible_families: l.compatible_family_codes,
          weight: { default: l.weight_default, min: l.weight_min, max: l.weight_max },
          trigger_words: l.trigger_words.length
            ? {
                words: l.trigger_words,
                note:
                  l.text_encoder_trained === false
                    ? "Optional: this LoRA applies regardless of the prompt; the words can reinforce it."
                    : "Add them to the prompt yourself — the server doesn't.",
              }
            : undefined,
        }));
      return ok({
        count: rows.length,
        loras: rows,
        usage:
          `Pass loras: [{ code: lora_code, weight? }] to generate (at most ${MAX_LORAS}; ` +
          "weight_default when omitted; same price). " + LORA_OPT_IN,
      });
    } catch (e) {
      return fail(e);
    }
  },
);

// ---------------------------------------------------------------------------
// Generation tools (require IMFERENCE_API_KEY)
// ---------------------------------------------------------------------------

function resolveRail(requested?: "credits" | "x402"): "credits" | "x402" {
  return resolveRailFor(client, requested);
}

registerTool(
  "generate",
  {
    title: "Generate an image or video",
    description:
      "Generate an image or video and wait for the result — on this computer's GPU with Imference " +
      "Desktop (free, run_on), or in the Imference cloud. The media kind (image " +
      "or video) is determined by the model — use list_models to pick a model_code, and " +
      "get_model to learn how to prompt it and which parameters it accepts. Size and " +
      "aspect ratio are chosen with format_code (a predefined format from list_formats), never " +
      "with raw dimensions. Payment: " +
      "either the credits rail (Imference key balance) or the x402 rail (pay-per-generation in USDC " +
      "on Base, signed with the configured wallet); defaults to credits when an Imference key is set, " +
      "else x402 when a wallet is set. Returns the media URL when done (`urls` lists every output " +
      "of a batch); if the generation is still running after wait_seconds, returns status 'pending' " +
      "with the request_id, where it stands in the queue when known, and the check_status call to make. " +
      "A pending generation is already paid: never call generate again for it. To make a retry safe " +
      "(your call timed out and you don't know if it went through), pass the same client_request_id " +
      "both times: the second call returns the first generation instead of paying for a new one. " +
      "run_on 'auto' (default) generates locally when Imference Desktop is running and has the model " +
      "downloaded (list_models shows `local`), else in the cloud; a local failure is reported, never " +
      "silently retried as a paid cloud run. The result's `ran` says where it ran: always tell the " +
      "user (local = on their computer, free; cloud = paid, with the credits spent).",
    inputSchema: {
      run_on: z
        .enum(["auto", "local", "cloud"])
        .optional()
        .describe(
          "Where to generate: 'local' = Imference Desktop on this computer (free; the model must be " +
            "downloaded in Desktop; LoRAs, batches and video knobs are cloud-only), 'cloud' = the " +
            "Imference cloud (paid), 'auto' (default) = local when Desktop can, else cloud.",
        ),
      rail: z
        .enum(["credits", "x402"])
        .optional()
        .describe(
          "Payment rail: 'credits' (Imference key balance) or 'x402' (per-request USDC payment " +
            "on Base). Default: credits if an Imference key is configured, else x402.",
        ),
      model: DEFAULT_MODEL
        ? z
            .string()
            .optional()
            .describe(
              `Model code from list_models. Defaults to '${DEFAULT_MODEL}' (operator-configured) — ` +
                "only pick a different model when the user asks for a specific style or for video.",
            )
        : z
            .string()
            .optional()
            .describe(
              "Model code from list_models. Required in the cloud; locally, omitted = the model " +
                "selected in Imference Desktop.",
            ),
      prompt: z.string().describe("Text prompt describing the desired output"),
      negative_prompt: z.string().optional().describe("What to avoid (model default if omitted)"),
      format_code: z
        .string()
        .optional()
        .describe(
          "Output size/ratio as a predefined format code from list_formats, e.g. 'square', " +
            "'portrait', 'landscape-wide' (model's default format if omitted). This is the ONLY " +
            "way to pick a size or aspect ratio — raw dimensions are not accepted. Some formats " +
            "(HD tiers) multiply the price; list_formats shows each one's credit_multiplier.",
        ),
      steps: z.number().int().positive().optional().describe("Diffusion steps (model default if omitted)"),
      guidance_scale: z.number().positive().optional().describe("CFG scale (model default if omitted)"),
      seed: z.number().int().optional().describe("Seed for reproducibility (random if omitted)"),
      batch_nbr: z
        .number()
        .int()
        .min(1)
        .max(4)
        .optional()
        .describe(
          "Number of images to generate in one request (default 1, max 4). Each image is " +
            "billed. The result lists every image in `urls` (`url` is the first one, the only one embedded).",
        ),
      scheduler: z.string().optional().describe("Sampler/scheduler (model default if omitted)"),
      img_url: z
        .string()
        .optional()
        .describe(
          "Source image — for img2img on image models, or image-to-video on video models. An https " +
            "URL; local runs also take a file path (e.g. a previous local output) or a data: URI.",
        ),
      loras: z
        .array(
          z.object({
            code: z.string().describe("lora_code from list_loras"),
            weight: z
              .number()
              .optional()
              .describe("Strength within the LoRA's weight bounds (its default if omitted)"),
          }),
        )
        .max(MAX_LORAS)
        .optional()
        .describe(
          "OMIT unless the user asked for it. Curated LoRAs to stack on the model (codes from " +
            "list_loras, compatible with the model; same price). " +
            LORA_OPT_IN,
        ),
      num_frames: z.number().int().positive().optional().describe("Video only: number of frames"),
      fps: z.number().int().positive().optional().describe("Video only: frames per second"),
      duration_s: z
        .number()
        .positive()
        .optional()
        .describe(
          "Video only: clip length in seconds, for models whose duration_s in list_models says " +
            "the knob exists. Billed proportionally to the model's default duration (a 10s clip " +
            "on a 5s-default model costs ×2).",
        ),
      label: z
        .string()
        .max(64)
        .optional()
        .describe(
          "Your own short name for this generation (e.g. 'hero-v2'), max 64 characters. Returned by " +
            "check_status and list_history, so parallel generations can be told apart. Stored by " +
            "Imference (the prompt never is): don't put anything private in it.",
        ),
      client_request_id: z
        .string()
        .max(64)
        .regex(/^[A-Za-z0-9._:-]+$/)
        .optional()
        .describe(
          "Idempotency key you choose (letters, digits, - _ . :), unique per generation. Calling " +
            "generate again with the same value returns the generation it already started (pending or " +
            "done) and charges nothing. Use it whenever a call might be retried; use a NEW value to " +
            "really generate again.",
        ),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(600)
        .optional()
        .describe(
          "How long to wait for completion before returning the request_id to poll with " +
            "check_status (default 50 — MCP clients give up on a tool call after ~60s; 0 = return " +
            "immediately). Progress notifications are sent while waiting when the client asks for " +
            "them, so a client that resets its timeout on progress can wait longer.",
        ),
      include_image: z
        .boolean()
        .optional()
        .describe(
          "Embed the finished image in the result so you can see it (default true; " +
            "images ≤ 3MB only, never videos)",
        ),
    },
  },
  async (args, extra: ProgressExtra) => {
    const { wait_seconds, rail: requestedRail, include_image, run_on, ...rest } = args;
    const payload = rest as GeneratePayload;
    const progress = progressReporter(extra);
    try {
      payload.model = payload.model || DEFAULT_MODEL || "";
      if (payload.label !== undefined) payload.label = payload.label.trim() || undefined;
      // An explicit rail asks for the cloud.
      const plan = await planGenerate(toolsCtx, run_on ?? (requestedRail ? "cloud" : "auto"), payload, payload.model || undefined);
      if (plan.where === "local") {
        return await runLocalGenerate({ ...toolsCtx, progress }, plan, { include_image, wait_seconds });
      }
      const routeNote = plan.note;
      if (payload.img_url && !isRemoteUrl(payload.img_url)) {
        return fail(
          new ImferenceError(
            "img_url must be an http(s) URL in the cloud — a local file or data: URI only works with " +
              "run_on: 'local' (Imference Desktop).",
          ),
        );
      }
      if (!payload.model) {
        return fail(
          new ImferenceError(
            "No model specified and no IMFERENCE_DEFAULT_MODEL configured. " +
              "Pick a model_code with list_models.",
          ),
        );
      }
      const rail = resolveRail(requestedRail);

      const submit = async (): Promise<Submitted> => {
        if (rail === "x402") {
          // Resolve the catalog price of THIS request — im_cost scaled by the
          // chosen format, clip duration and batch size, the same formula the
          // API prices the 402 challenge with — so the spending guards run
          // against the real amount and the wallet signs for exactly that.
          // An unknown model or format fails here, before any payment.
          const [models, allFormats] = await Promise.all([client.listModels(), client.listFormats()]);
          const model = models.find((m) => m.model_code === payload.model);
          if (!model) {
            throw new ImferenceError(`Unknown model '${payload.model}'. Use list_models to see valid model codes.`);
          }
          const formats = allFormats.filter((f) => f.model_code === payload.model);
          const format = resolveFormat(formats, payload.format_code);
          if (payload.format_code && format?.format_code.toLowerCase() !== payload.format_code.trim().toLowerCase()) {
            throw new ImferenceError(
              `Unknown format_code '${payload.format_code}' for ${payload.model}. ` +
                "Use list_formats to see its valid format codes.",
            );
          }
          return client.generateX402(payload, computeCreditCost(model, format, payload));
        }
        return client.generate(payload);
      };
      // A repeat of a call this process already submitted (same
      // client_request_id) picks that request up: nothing is sent or paid again.
      const sent = await submitted.run(payload.client_request_id, submit);
      const { request_id, kind, payment } = sent;
      const repeated = sent.reused || sent.duplicate === true;
      const repeatNote = repeated
        ? `client_request_id '${payload.client_request_id}' was already used: this is the generation it started, nothing new was charged.`
        : undefined;
      const notes = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" ") || undefined;

      const waitMs = (wait_seconds ?? LOCAL_WAIT_DEFAULT_S) * 1000;
      // Shown in Imference Desktop too (Activity, then the gallery) when it runs.
      if (!repeated) await reportCloudStart(desktop, request_id, payload.prompt, payload.model);
      // A repeat is probed at once: it may have finished long ago.
      let status = repeated ? await client.status(request_id) : undefined;
      if (!status || status.state === "pending") {
        const waited = await waitForStatus(client, request_id, waitMs, {
          onPending: (ms, p) => reportPending(progress, ms, p),
        });
        if (waited.state !== "pending" || waited.progress || !status) status = waited;
      }
      if (status.state === "failed") {
        await reportCloudEnd(desktop, request_id, "error", status.error);
        // A failed generation was refunded; its client_request_id stays tied to it.
        const again = repeated
          ? ` (client_request_id '${payload.client_request_id}' is the id of that failed generation: use a new one to try again)`
          : "";
        return fail(new ImferenceError(status.error + again, undefined, status.code));
      }
      if (status.state === "done") {
        await reportCloudEnd(desktop, request_id, "done");
        const preview = include_image === false ? [] : await imagePreview(status.media);
        const summary = mediaSummary(status.media);
        return ok(
          {
            status: "done",
            ran: "cloud",
            where: "the Imference cloud (paid)",
            note: notes(routeNote, repeatNote, batchNote(summary)),
            duplicate: repeated || undefined,
            rail,
            payment,
            loras: payload.loras,
            label: payload.label,
            ...summary,
          },
          preview,
        );
      }

      return ok({
        status: "pending",
        request_id,
        kind,
        ran: "cloud",
        rail,
        payment,
        duplicate: repeated || undefined,
        loras: payload.loras,
        label: payload.label,
        ...pendingFields(request_id, status.progress),
        note: notes(routeNote, repeatNote, pendingNote(request_id, waitMs / 1000, status.progress)),
      });
    } catch (e) {
      return fail(e);
    }
  },
);

registerTool(
  "check_status",
  {
    title: "Check a generation or tool request",
    description:
      "Check the status of a previously submitted generation or editing-tool run. Returns " +
      "the media URL (`urls`: every output of a batch; tools: every output, plus the text of " +
      "describe_image) when done, the failure reason, or 'pending' while still running — then with " +
      "where it stands when known (state queued/running, queue_position, eta_seconds) and " +
      "retry_after_seconds, the delay to wait before asking again. Pass wait_seconds to let this " +
      "call wait for the result instead of polling yourself. A local run (request_id local_…, still " +
      "running in Imference Desktop) is waited for up to wait_seconds, then its file path is returned.",
    inputSchema: {
      request_id: z.string().describe("The request_id returned by generate or an editing tool"),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(600)
        .optional()
        .describe(
          "How long to wait for the end before answering 'pending'. Cloud requests: default 0 " +
            "(answer at once); 50 is a good value. Local runs (local_…): default 50.",
        ),
      include_image: z
        .boolean()
        .optional()
        .describe("Embed the finished image in the result (default true; images ≤ 3MB only)"),
    },
  },
  async ({ request_id, include_image, wait_seconds }, extra: ProgressExtra) => {
    try {
      const progress = progressReporter(extra);
      if (isLocalRequestId(request_id)) {
        return await withHeartbeat(progress, "running in Imference Desktop", () =>
          checkLocal(request_id, (wait_seconds ?? LOCAL_WAIT_DEFAULT_S) * 1000),
        );
      }
      let status = await client.status(request_id);
      if (status.state === "pending" && wait_seconds) {
        reportPending(progress, 0, status.progress);
        const waited = await waitForStatus(client, request_id, wait_seconds * 1000, {
          onPending: (ms, p) => reportPending(progress, ms, p),
        });
        if (waited.state !== "pending" || waited.progress) status = waited;
      }
      if (status.state !== "pending") {
        await reportCloudEnd(desktop, request_id, status.state === "done" ? "done" : "error", status.state === "failed" ? status.error : undefined);
      }
      if (status.state === "done") {
        if (isToolMedia(status.media)) {
          // Several outputs: an editing tool, or a batch generation (the API
          // gives both the same shape). Every URL is listed either way.
          const summary = summarizeToolMedia(status.media);
          const urls = summary.outputs.map((o) => o.url).filter((u): u is string => !!u);
          const { model, format_code, label } = mediaSummary(status.media);
          const preview = include_image === false ? [] : await previewOutputs(client, summary.outputs);
          return ok(
            {
              status: "done",
              ...summary,
              url: urls[0],
              urls,
              model,
              format_code,
              label,
              note: summary.tool_id ? undefined : batchNote({ urls }),
            },
            preview,
          );
        }
        const preview = include_image === false ? [] : await imagePreview(status.media);
        const summary = mediaSummary(status.media);
        return ok({ status: "done", ...summary, note: batchNote(summary) }, preview);
      }
      if (status.state === "failed") return fail(new ImferenceError(status.error, undefined, status.code));
      return ok({
        status: "pending",
        request_id,
        ...pendingFields(request_id, status.progress),
        note: pendingNote(request_id, wait_seconds || undefined, status.progress),
      });
    } catch (e) {
      return fail(e);
    }
  },
);

registerTool(
  "download_media",
  {
    title: "Download a generated media file",
    description:
      "Download a generated image or video to a local file. Pass either the media URL " +
      "(from generate / check_status / list_media) or a request_id of a finished generation.",
    inputSchema: {
      url: z.string().url().optional().describe("Media URL to download"),
      request_id: z
        .string()
        .optional()
        .describe("Alternatively, the request_id of a finished generation"),
      output_path: z
        .string()
        .describe("Destination file path (parent directories are created)"),
    },
  },
  async ({ url, request_id, output_path }) => {
    try {
      let mediaUrl = url;
      if (!mediaUrl) {
        if (!request_id) {
          return fail(new ImferenceError("Provide either url or request_id."));
        }
        const status = await client.status(request_id);
        if (status.state === "pending") {
          return fail(new ImferenceError(`Request ${request_id} is still pending — nothing to download yet.`));
        }
        if (status.state === "failed") return fail(new ImferenceError(status.error));
        mediaUrl = status.media.URL;
      }
      const { bytes, contentType } = await client.downloadMedia(mediaUrl);
      const path = resolve(output_path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
      return ok({ path, bytes: bytes.length, content_type: contentType, source_url: mediaUrl });
    } catch (e) {
      return fail(e);
    }
  },
);

registerTool(
  "get_balance",
  {
    title: "Get credit balance",
    description:
      "Get the remaining credit balance of the configured Imference key (1 credit = $0.001). " +
      "Compare with a model's cost_credits from list_models before generating.",
    inputSchema: {},
  },
  async () => {
    try {
      const credits = await client.balance();
      return ok({ credits, approx_usd: credits * 0.001 });
    } catch (e) {
      return fail(e);
    }
  },
);

registerTool(
  "payment_config",
  {
    title: "Show configured payment rails",
    description:
      "Show which payment rails this server can use: credits (an Imference key: IMFERENCE_API_KEY, or the file " +
      "named by IMFERENCE_API_KEY_FILE) and/or x402 " +
      "(wallet paying USDC on Base), plus the spending caps and what has been spent so far. " +
      "Returns the wallet's public address when configured — fund it with USDC on Base mainnet " +
      "to enable x402 payments. Never exposes key material.",
    inputSchema: {},
  },
  async () => {
    const caps = client.spendingCaps;
    return ok({
      base_url: process.env.IMFERENCE_BASE_URL ?? "https://imference.com",
      credits_rail: client.hasApiKey
        ? keySource === "desktop"
          ? "configured (Imference Desktop's Imference key — allowed in Desktop's Settings › AI agents)"
          : keySource === "file"
            ? "configured (key read from IMFERENCE_API_KEY_FILE)"
            : "configured (IMFERENCE_API_KEY set)"
        : "not configured" + (client.missingKeyHint ? ` — ${client.missingKeyHint}` : ""),
      x402_rail: client.hasWallet
        ? {
            status: "configured",
            wallet_address: client.walletAddress,
            network: "base (mainnet)",
            currency: "USDC",
            max_usd_per_payment: caps.perCallUsd ?? "unlimited",
            session_max_usd: caps.sessionMaxUsd ?? "unlimited",
            session_spent_usd: caps.sessionSpentUsd,
          }
        : "not configured (set IMFERENCE_WALLET_PRIVATE_KEY)",
      default_rail: client.hasApiKey ? "credits" : client.hasWallet ? "x402" : "none",
      default_model: DEFAULT_MODEL ?? "none (the agent picks from list_models)",
    });
  },
);

registerTool(
  "wallet_balance",
  {
    title: "Get wallet USDC balance",
    description:
      "Read the configured wallet's USDC balance on Base mainnet (read-only RPC call). Use it " +
      "to check the wallet can cover a generation before paying. x402 payments are " +
      "gasless for the payer — only USDC is needed, no ETH.",
    inputSchema: {},
  },
  async () => {
    try {
      const { address, usdc } = await client.usdcBalance();
      return ok({ address, usdc_balance: usdc, network: "base (mainnet)" });
    } catch (e) {
      return fail(e);
    }
  },
);

registerTool(
  "list_media",
  {
    title: "List generated media",
    description:
      "List all images and videos previously generated with the configured Imference key, newest first.",
    inputSchema: {
      limit: z.number().int().positive().max(200).optional().describe("Max rows to return (default 25)"),
    },
  },
  async ({ limit }) => {
    try {
      const rows = await client.allMedia();
      const sliced = rows.slice(0, limit ?? 25);
      return ok({ total: rows.length, returned: sliced.length, media: sliced.map(mediaSummary) });
    } catch (e) {
      return fail(e);
    }
  },
);

registerTool(
  "list_history",
  {
    title: "List call history",
    description:
      "List past calls (generations and editing tools), newest first, for the Imference key (credits " +
      "rail) or the configured wallet (x402 rail, signed in automatically, no payment). Each call " +
      "has its status, rail, kind, credits charged and its outputs, and for a generation its " +
      "model_code, format_code and the label passed to generate (pass a label to tell parallel " +
      "generations apart). Prompts and other settings are never stored, so they are not listed. Output URLs are given for 24 h: pass one to download_media " +
      "to fetch the file again; after that the call shows expired: true and no URL.",
    inputSchema: {
      rail: z
        .enum(["credits", "x402"])
        .optional()
        .describe("Whose calls: the Imference key's (credits) or the wallet's (x402). Default: credits when an Imference key is set, else x402"),
      limit: z.number().int().positive().max(200).optional().describe("Max calls (default 25)"),
      cursor: z.string().optional().describe("next_cursor of the previous page"),
      since: z.string().optional().describe("Only calls at or after this RFC 3339 time"),
    },
  },
  async ({ rail, limit, cursor, since }) => {
    try {
      const which = rail ?? (client.hasApiKey ? "credits" : "x402");
      const page = await client.history(which, { limit: limit ?? 25, cursor, since });
      return ok({ rail: which, ...page });
    } catch (e) {
      return fail(e);
    }
  },
);

// ---------------------------------------------------------------------------
// Editing tools (one MCP tool per catalog entry) + list_tools
// ---------------------------------------------------------------------------

// Desktop labels the runs it starts for us with the client's name ("via Claude").
const desktop = new DesktopClient({ agentName: () => server.server.getClientVersion()?.name });
const toolsCtx: ToolsContext = { client, desktop };

function registerEditingTools(catalog: Catalog): void {
  registerTool(
    "list_tools",
    {
      title: "List editing tools",
      description:
        "List the image/video editing tools (remove background, upscale, describe, outpaint, " +
        "crop, convert, video trim/join...) with their price per cloud run (1 credit = $0.001), " +
        "whether each runs in the cloud and/or locally in Imference Desktop (free), and whether " +
        "Desktop is running right now. Each tool is also its own MCP tool (the `tool` name).",
      inputSchema: {
        category: z
          .enum(["image", "video", "generation", "all"])
          .optional()
          .describe("Filter by category (default: all)"),
      },
    },
    async ({ category }) => {
      try {
        return ok(listToolsSummary(catalog, await desktop.probe(), category));
      } catch (e) {
        return fail(e);
      }
    },
  );

  const taken = new Set([
    "list_models", "get_model", "list_formats", "list_loras", "generate", "check_status",
    "download_media", "get_balance", "payment_config",
    "wallet_balance", "list_media", "list_tools",
  ]);
  for (const tool of catalog.tools) {
    if (taken.has(tool.mcp_name)) {
      console.error(`Skipping editing tool '${tool.id}': MCP name '${tool.mcp_name}' is already used`);
      continue;
    }
    let def;
    try {
      def = buildMcpTool(tool);
    } catch (e) {
      console.error(`Skipping editing tool '${tool.id}': ${e instanceof Error ? e.message : e}`);
      continue;
    }
    taken.add(def.name);
    registerTool(
      def.name,
      { title: def.title, description: def.description, inputSchema: def.inputSchema },
      async (args: unknown, extra: ProgressExtra) =>
        runEditTool({ ...toolsCtx, progress: progressReporter(extra) }, def, (args ?? {}) as Record<string, unknown>),
    );
  }
}

async function main() {
  const catalog = await loadCatalog(client, {
    timeoutMs: 2500,
    bundledOnly: process.env.IMFERENCE_TOOLS_CATALOG === "bundled",
  });
  if (catalog.source === "bundled" && catalog.fallback_reason) {
    console.error(`Editing tools: using the bundled catalog (${catalog.fallback_reason})`);
  }
  registerEditingTools(catalog);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("imference-mcp server running on stdio");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
