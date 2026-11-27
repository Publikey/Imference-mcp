/**
 * Waiting on a cloud request (generate, an editing tool, check_status): what
 * a 'pending' result tells the agent, MCP progress notifications while a call
 * waits, the summary of a finished generation, and retries of one generate
 * call (client_request_id).
 */

import { readFile } from "node:fs/promises";

import type { MediaRow, PendingProgress } from "./client.js";

/** Tool-call default wait, in seconds (under the ~60 s MCP clients allow). */
const DEFAULT_WAIT_S = 50;

// ---------------------------------------------------------------------------
// Pending results
// ---------------------------------------------------------------------------

/** "queued, 3 ahead, about 40s left" from what the API reported; "" when nothing. */
export function describeProgress(p: PendingProgress | undefined): string {
  if (!p) return "";
  const parts: string[] = [];
  if (p.state) parts.push(p.state);
  if (typeof p.queue_position === "number") {
    parts.push(p.queue_position === 0 ? "next in the queue" : `${p.queue_position} ahead in the queue`);
  }
  if (typeof p.eta_seconds === "number") parts.push(`about ${p.eta_seconds}s left (estimate)`);
  return parts.join(", ");
}

/**
 * The fields every cloud 'pending' result carries: where the job stands (when
 * the API says), how long to wait before asking again, and the exact
 * check_status call that waits for the result.
 */
export function pendingFields(requestId: string, progress?: PendingProgress) {
  const retry = progress?.retry_after_seconds ?? 5;
  const out: Record<string, unknown> = {};
  if (progress?.state) out.state = progress.state;
  if (typeof progress?.queue_position === "number") out.queue_position = progress.queue_position;
  if (typeof progress?.eta_seconds === "number") out.eta_seconds = progress.eta_seconds;
  if (typeof progress?.elapsed_seconds === "number") out.elapsed_seconds = progress.elapsed_seconds;
  if (progress?.model) out.model = progress.model;
  if (progress?.label) out.label = progress.label;
  out.retry_after_seconds = retry;
  out.next = { tool: "check_status", arguments: { request_id: requestId, wait_seconds: DEFAULT_WAIT_S } };
  return out;
}

/** The note of a cloud 'pending' result. */
export function pendingNote(requestId: string, waitedS: number | undefined, progress?: PendingProgress): string {
  const where = describeProgress(progress);
  return (
    (waitedS === undefined ? "Still running" : `Still running after ${waitedS}s`) +
    (where ? ` (${where})` : "") +
    `. It is already paid for: do NOT call the tool again, that would start and bill a second run. ` +
    `Call check_status with {"request_id": "${requestId}", "wait_seconds": ${DEFAULT_WAIT_S}} ` +
    `(it waits for the result), or poll it every ${progress?.retry_after_seconds ?? 5}s.`
  );
}

// ---------------------------------------------------------------------------
// MCP progress notifications
// ---------------------------------------------------------------------------

/** One progress update: seconds waited so far, and what to say. */
export type ProgressFn = (elapsedS: number, message: string, totalS?: number) => void;

/** The part of a tool callback's `extra` used here. */
export interface ProgressExtra {
  _meta?: { progressToken?: string | number };
  sendNotification?: (n: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; total?: number; message?: string };
  }) => Promise<void>;
}

/**
 * A ProgressFn sending notifications/progress for this call, or undefined when
 * the client sent no progressToken. Many clients reset their request timeout
 * on progress, which is what lets a call wait longer than a minute. A failed
 * send is ignored: progress is a courtesy.
 */
export function progressReporter(extra: ProgressExtra | undefined): ProgressFn | undefined {
  const token = extra?._meta?.progressToken;
  const send = extra?.sendNotification;
  if (token === undefined || !send) return undefined;
  let last = -1;
  return (elapsedS, message, totalS) => {
    // MCP: progress must increase with every notification.
    const progress = Math.max(Math.round(elapsedS), last + 1);
    last = progress;
    const params: { progressToken: string | number; progress: number; total?: number; message?: string } = {
      progressToken: token,
      progress,
      message,
    };
    if (totalS !== undefined && totalS > progress) params.total = Math.round(totalS);
    void send({ method: "notifications/progress", params }).catch(() => {});
  };
}

/** Progress for one status probe of a cloud request. */
export function reportPending(report: ProgressFn | undefined, elapsedMs: number, progress?: PendingProgress): void {
  if (!report) return;
  const elapsedS = elapsedMs / 1000;
  const total = typeof progress?.eta_seconds === "number" ? elapsedS + progress.eta_seconds : undefined;
  report(elapsedS, describeProgress(progress) || "running", total);
}

/**
 * Run work() while reporting "still running" every intervalMs: for waits with
 * nothing to probe (a local run in Imference Desktop).
 */
export async function withHeartbeat<T>(
  report: ProgressFn | undefined,
  message: string,
  work: () => Promise<T>,
  intervalMs = 5000,
): Promise<T> {
  if (!report) return work();
  const started = Date.now();
  const timer = setInterval(() => report((Date.now() - started) / 1000, message), intervalMs);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

// ---------------------------------------------------------------------------
// A finished generation
// ---------------------------------------------------------------------------

function field(o: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== "") return o[k];
  return undefined;
}

/**
 * Summary of a finished generation. `url` is the first output (as always);
 * `urls` lists every output of the request, so a batch (batch_nbr > 1) is
 * never mistaken for a single image.
 */
export function mediaSummary(m: MediaRow) {
  const rows = Array.isArray(m.Outputs) ? m.Outputs.filter((o) => o && typeof o === "object") : [];
  const outputs = rows
    .map((o) => ({
      url: field(o, "url", "URL") as string | undefined,
      format: field(o, "format", "Format") as string | undefined,
      seed: field(o, "seed", "Seed") as number | string | undefined,
    }))
    .filter((o): o is { url: string; format: string | undefined; seed: number | string | undefined } => typeof o.url === "string");
  const urls = outputs.length ? outputs.map((o) => o.url) : m.URL ? [m.URL] : [];
  const out: Record<string, unknown> = {
    request_id: m.RequestID,
    kind: m.Kind,
    url: m.URL,
    urls,
    format: m.Format,
    seed: m.Seed,
    timestamp: m.Timestamp,
  };
  if (outputs.length > 1) {
    out.outputs = outputs;
    out.count = outputs.length;
  }
  if (typeof m.Model === "string" && m.Model) out.model = m.Model;
  if (typeof m.FormatCode === "string" && m.FormatCode) out.format_code = m.FormatCode;
  if (typeof m.Label === "string" && m.Label) out.label = m.Label;
  return out;
}

/** What to tell the agent about a batch: every image is in `urls`. */
export function batchNote(summary: Record<string, unknown>): string | undefined {
  const n = Array.isArray(summary.urls) ? summary.urls.length : 0;
  if (n < 2) return undefined;
  return `This request produced ${n} outputs: all of them are in \`urls\` (only the first is embedded here). Show every one to the user.`;
}

// ---------------------------------------------------------------------------
// Retries of one generate call
// ---------------------------------------------------------------------------

export interface Submitted {
  request_id: string;
  kind: string;
  payment?: unknown;
  /** The API recognised the client_request_id: an earlier request, not a new one. */
  duplicate?: boolean;
}

/**
 * client_request_id → the request it started, for this server process. A
 * generate call repeated with the same id (the agent's client timed out and it
 * is asking again) picks the first request up instead of paying for another.
 * The API does the same on the credits rail across processes; this also covers
 * the x402 rail and an API that predates the feature.
 */
export class SubmitOnce {
  private readonly seen = new Map<string, Promise<Submitted>>();

  constructor(private readonly max = 500) {}

  /** submit() unless `id` was already submitted. reused says which. */
  async run(id: string | undefined, submit: () => Promise<Submitted>): Promise<Submitted & { reused: boolean }> {
    if (!id) return { ...(await submit()), reused: false };
    const known = this.seen.get(id);
    if (known) return { ...(await known), reused: true };
    const p = submit();
    this.seen.set(id, p);
    // A failed submit charged nothing: the same id may try again.
    p.catch(() => {
      if (this.seen.get(id) === p) this.seen.delete(id);
    });
    if (this.seen.size > this.max) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return { ...(await p), reused: false };
  }
}

// ---------------------------------------------------------------------------
// The Imference key from a file
// ---------------------------------------------------------------------------

/**
 * The key in IMFERENCE_API_KEY_FILE: the file's first non-empty line, trimmed.
 * undefined when the file is missing, unreadable or empty (the key may simply
 * not be there yet).
 */
export async function readKeyFile(path: string): Promise<string | undefined> {
  try {
    const text = await readFile(path, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const v = line.trim();
      if (v) return v;
    }
  } catch {
    // Not there (yet).
  }
  return undefined;
}

/** Said when IMFERENCE_API_KEY isn't set: it is only read at startup. */
export const KEY_RESTART_HINT =
  "IMFERENCE_API_KEY is read once, when the MCP server starts: if you just set it, restart the MCP server " +
  "(or set IMFERENCE_API_KEY_FILE to a file holding the key: that file is re-read on every call).";
