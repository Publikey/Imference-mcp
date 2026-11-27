// Waiting on cloud requests: pending results (queue position, estimate, the
// check_status call to make), progress notifications, every URL of a batch,
// label / client_request_id, and the key read from IMFERENCE_API_KEY_FILE.
// A mock HTTP server stands in for the Imference API; the stdio tests drive
// the real server process.

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { ImferenceClient, parsePendingProgress } from "../dist/client.js";
import {
  batchNote,
  describeProgress,
  mediaSummary,
  pendingFields,
  pendingNote,
  progressReporter,
  readKeyFile,
  SubmitOnce,
  withHeartbeat,
} from "../dist/cloud-wait.js";
import { waitForStatus } from "../dist/tools.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const api = { requests: [], routes: {}, url: "" };
let dir;

before(async () => {
  api.server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const path = new URL(req.url, "http://x").pathname;
      const body = Buffer.concat(chunks).toString("utf8");
      api.requests.push({ method: req.method, path, url: req.url, headers: req.headers, body });
      const handler = api.routes[`${req.method} ${path}`];
      if (!handler) return res.writeHead(500, { "Content-Type": "application/json" }).end('{"error":"no route"}');
      handler(req, res, body);
    });
  });
  await new Promise((r) => api.server.listen(0, "127.0.0.1", r));
  api.url = `http://127.0.0.1:${api.server.address().port}`;
  dir = await mkdtemp(join(tmpdir(), "imf-wait-"));
});

after(async () => {
  await new Promise((r) => api.server.close(r));
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  api.requests.length = 0;
  api.routes = {};
});

const json = (res, status, body) =>
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));

const PENDING = {
  error: "media not found or not ready yet",
  status: "pending",
  request_id: "r1",
  elapsed_seconds: 12,
  state: "queued",
  queue_position: 3,
  eta_seconds: 40,
  retry_after_seconds: 20,
  model: "anima",
  label: "hero-v2",
};

// ---------------------------------------------------------------------------
// Pending results
// ---------------------------------------------------------------------------

test("parsePendingProgress: reads the 404 body of a recent API, ignores an old one", () => {
  assert.deepEqual(parsePendingProgress(PENDING), {
    state: "queued",
    queue_position: 3,
    eta_seconds: 40,
    retry_after_seconds: 20,
    elapsed_seconds: 12,
    model: "anima",
    label: "hero-v2",
  });
  assert.equal(parsePendingProgress({ error: "media not found or not ready yet" }), undefined);
  assert.equal(parsePendingProgress({ error: "request not found" }), undefined);
  assert.equal(parsePendingProgress(undefined), undefined);
  // Nonsense values are dropped, not passed on.
  assert.deepEqual(parsePendingProgress({ status: "pending", queue_position: -1, eta_seconds: "soon", state: "running" }), {
    state: "running",
  });
});

test("client.status: a pending request carries its progress", async () => {
  api.routes["GET /ondemand/status"] = (_q, res) => json(res, 404, PENDING);
  const client = new ImferenceClient({ baseUrl: api.url });
  const st = await client.status("r1");
  assert.equal(st.state, "pending");
  assert.equal(st.progress.queue_position, 3);

  api.routes["GET /ondemand/status"] = (_q, res) => json(res, 404, { error: "media not found or not ready yet" });
  assert.deepEqual(await client.status("r1"), { state: "pending" });
});

test("waitForStatus: reports each pending probe and returns the last progress", async () => {
  let n = 0;
  api.routes["GET /ondemand/status"] = (_q, res) => json(res, 404, { ...PENDING, queue_position: 3 - n++ });
  const client = new ImferenceClient({ baseUrl: api.url });
  const seen = [];
  const st = await waitForStatus(client, "r1", 120, { initialMs: 20, maxMs: 20, onPending: (_ms, p) => seen.push(p.queue_position) });
  assert.equal(st.state, "pending");
  assert.ok(seen.length >= 2, `probes: ${seen}`);
  assert.equal(st.progress.queue_position, seen[seen.length - 1]);
  assert.deepEqual(seen.slice(0, 2), [3, 2]);
});

test("pendingFields / pendingNote: position, estimate and the check_status call", () => {
  const p = parsePendingProgress(PENDING);
  assert.deepEqual(pendingFields("r1", p), {
    state: "queued",
    queue_position: 3,
    eta_seconds: 40,
    elapsed_seconds: 12,
    model: "anima",
    label: "hero-v2",
    retry_after_seconds: 20,
    next: { tool: "check_status", arguments: { request_id: "r1", wait_seconds: 50 } },
  });
  // An API that says nothing: still a poll interval and the call to make.
  assert.deepEqual(pendingFields("r1"), {
    retry_after_seconds: 5,
    next: { tool: "check_status", arguments: { request_id: "r1", wait_seconds: 50 } },
  });
  assert.equal(describeProgress(p), "queued, 3 ahead in the queue, about 40s left (estimate)");
  assert.equal(describeProgress({ state: "queued", queue_position: 0 }), "queued, next in the queue");
  const note = pendingNote("r1", 50, p);
  assert.match(note, /Still running after 50s \(queued, 3 ahead/);
  assert.match(note, /do NOT call the tool again/);
  assert.match(note, /"request_id": "r1", "wait_seconds": 50/);
  assert.match(note, /every 20s/);
  assert.match(pendingNote("r1", undefined), /^Still running\. /);
});

// ---------------------------------------------------------------------------
// Progress notifications
// ---------------------------------------------------------------------------

test("progressReporter: none without a token; increasing progress with one", async () => {
  assert.equal(progressReporter(undefined), undefined);
  assert.equal(progressReporter({ _meta: {}, sendNotification: async () => {} }), undefined);
  const sent = [];
  const report = progressReporter({ _meta: { progressToken: "tok" }, sendNotification: async (n) => void sent.push(n) });
  report(2.2, "queued", 42);
  report(2.3, "queued"); // same second: progress must still increase
  report(10, "running", 5); // a total behind the progress is dropped
  assert.deepEqual(sent.map((n) => n.params.progress), [2, 3, 10]);
  assert.deepEqual(sent[0], {
    method: "notifications/progress",
    params: { progressToken: "tok", progress: 2, total: 42, message: "queued" },
  });
  assert.equal("total" in sent[2].params, false);
  // A client that went away must not break the call.
  const broken = progressReporter({ _meta: { progressToken: 1 }, sendNotification: async () => { throw new Error("closed"); } });
  broken(1, "x");
  await new Promise((r) => setTimeout(r, 5));
});

test("withHeartbeat: ticks while the work runs, then stops", async () => {
  const ticks = [];
  const out = await withHeartbeat((s, m) => ticks.push(m), "local run", () => new Promise((r) => setTimeout(() => r("done"), 70)), 20);
  assert.equal(out, "done");
  const n = ticks.length;
  assert.ok(n >= 2, `ticks: ${n}`);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ticks.length, n);
  assert.equal(await withHeartbeat(undefined, "x", async () => 1), 1);
});

// ---------------------------------------------------------------------------
// Batches
// ---------------------------------------------------------------------------

const ROW = { RequestID: "r1", Kind: "image", URL: "https://b/1.webp", Format: "webp", Seed: 7, Timestamp: "t" };

test("mediaSummary: one image keeps its shape, plus urls", () => {
  const s = mediaSummary(ROW);
  assert.deepEqual(s, { request_id: "r1", kind: "image", url: "https://b/1.webp", urls: ["https://b/1.webp"], format: "webp", seed: 7, timestamp: "t" });
  assert.equal(batchNote(s), undefined);
});

test("mediaSummary: a batch lists every output", () => {
  const s = mediaSummary({
    ...ROW,
    Model: "anima",
    FormatCode: "square",
    Label: "hero-v2",
    Outputs: [
      { kind: "image", url: "https://b/1.webp", format: "webp", seed: 7 },
      { kind: "image", url: "https://b/2.webp", format: "webp", seed: 8 },
      { kind: "image", url: "https://b/3.webp", format: "webp", seed: 9 },
      null,
    ],
  });
  assert.equal(s.url, "https://b/1.webp");
  assert.deepEqual(s.urls, ["https://b/1.webp", "https://b/2.webp", "https://b/3.webp"]);
  assert.equal(s.count, 3);
  assert.deepEqual(s.outputs[1], { url: "https://b/2.webp", format: "webp", seed: 8 });
  assert.equal(s.model, "anima");
  assert.equal(s.format_code, "square");
  assert.equal(s.label, "hero-v2");
  assert.match(batchNote(s), /3 outputs/);
});

// ---------------------------------------------------------------------------
// Retries
// ---------------------------------------------------------------------------

test("SubmitOnce: the same id submits once; no id, or a failure, submits again", async () => {
  const once = new SubmitOnce();
  let n = 0;
  const submit = async () => ({ request_id: `r${++n}`, kind: "image" });
  const [a, b] = await Promise.all([once.run("k", submit), once.run("k", submit)]);
  assert.equal(n, 1);
  assert.deepEqual([a.request_id, a.reused, b.request_id, b.reused], ["r1", false, "r1", true]);
  assert.equal((await once.run("other", submit)).request_id, "r2");
  assert.equal((await once.run(undefined, submit)).reused, false);
  assert.equal((await once.run(undefined, submit)).request_id, "r4");

  // Nothing was charged by a failed submit: the id is free again.
  await assert.rejects(once.run("bad", async () => { throw new Error("402"); }));
  await new Promise((r) => setTimeout(r, 0));
  const again = await once.run("bad", submit);
  assert.deepEqual([again.request_id, again.reused], ["r5", false]);
});

test("client.generate: sends label / client_request_id, reads duplicate", async () => {
  api.routes["POST /generate"] = (_q, res) => json(res, 200, { request_id: "r1", kind: "image", status: "pending", duplicate: true });
  const client = new ImferenceClient({ baseUrl: api.url, apiKey: "k" });
  const res = await client.generate({ model: "anima", prompt: "p", label: "hero-v2", client_request_id: "run-1" });
  assert.deepEqual(res, { request_id: "r1", kind: "image", duplicate: true });
  const sent = JSON.parse(api.requests[0].body);
  assert.equal(sent.label, "hero-v2");
  assert.equal(sent.client_request_id, "run-1");
});

// ---------------------------------------------------------------------------
// IMFERENCE_API_KEY_FILE
// ---------------------------------------------------------------------------

test("readKeyFile: first non-empty line, trimmed; nothing for a missing or empty file", async () => {
  const f = join(dir, "key.txt");
  assert.equal(await readKeyFile(f), undefined);
  await writeFile(f, "\n  \n");
  assert.equal(await readKeyFile(f), undefined);
  await writeFile(f, "\n  sk-abc123 \r\nignored\n");
  assert.equal(await readKeyFile(f), "sk-abc123");
});

// ---------------------------------------------------------------------------
// The server over stdio
// ---------------------------------------------------------------------------

/** A running server: call(name, args, meta) resolves to the tool result. */
function startServer(env) {
  const child = spawn(process.execPath, [join(ROOT, "dist/index.js")], {
    env: {
      ...process.env,
      IMFERENCE_API_KEY: "",
      IMFERENCE_API_KEY_FILE: "",
      IMFERENCE_WALLET_PRIVATE_KEY: "",
      IMFERENCE_TOOLS_CATALOG: "bundled",
      IMFERENCE_BASE_URL: api.url,
      // No Imference Desktop: nothing listens there.
      IMFERENCE_DESKTOP_URL: "http://127.0.0.1:9",
      IMFERENCE_DESKTOP_TOKEN: "none",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const waiting = new Map();
  const notifications = [];
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && waiting.has(msg.id)) {
        waiting.get(msg.id)(msg);
        waiting.delete(msg.id);
      } else if (msg.method) notifications.push(msg);
    }
  });
  let id = 0;
  const send = (method, params) =>
    new Promise((resolve, reject) => {
      const myId = ++id;
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 20000);
      waiting.set(myId, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: myId, method, params }) + "\n");
    });
  const ready = send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } }).then(() =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"),
  );
  return {
    notifications,
    async call(name, args, meta) {
      await ready;
      const res = await send("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
      const text = res.result.content[0].text;
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
      return { isError: !!res.result.isError, text, data, content: res.result.content };
    },
    stop: () => child.kill(),
  };
}

test("stdio: a key written to IMFERENCE_API_KEY_FILE after startup works on the next call", async () => {
  const keyFile = join(dir, "late-key.txt");
  api.routes["GET /credits/balance"] = (req, res) =>
    req.headers.authorization === "Bearer late-key" ? json(res, 200, { credits: 42 }) : json(res, 401, { error: "unknown api key" });
  const srv = startServer({ IMFERENCE_API_KEY_FILE: keyFile });
  try {
    const before = await srv.call("get_balance", {});
    assert.equal(before.isError, true);
    assert.match(before.text, /No Imference key found/);
    assert.match(before.text, /IMFERENCE_API_KEY_FILE is set to '.*late-key\.txt' but that file is missing or empty/);
    assert.equal(api.requests.length, 0);

    await writeFile(keyFile, "late-key\n");
    const afterWrite = await srv.call("get_balance", {});
    assert.equal(afterWrite.isError, false, afterWrite.text);
    assert.equal(afterWrite.data.credits, 42);
    const cfg = await srv.call("payment_config", {});
    assert.match(cfg.data.credits_rail, /IMFERENCE_API_KEY_FILE/);
  } finally {
    srv.stop();
  }
});

test("stdio: without a key, the error says IMFERENCE_API_KEY is only read at startup", async () => {
  const srv = startServer({});
  try {
    const res = await srv.call("generate", { prompt: "p", model: "anima", run_on: "cloud" });
    assert.equal(res.isError, true);
    assert.match(res.text, /No payment method configured/);
    assert.match(res.text, /if you just set it, restart the MCP server/);
    assert.match(res.text, /IMFERENCE_API_KEY_FILE/);
  } finally {
    srv.stop();
  }
});

test("stdio: generate returns every URL of a batch", async () => {
  api.routes["POST /generate"] = (_q, res) => json(res, 200, { request_id: "r1", kind: "image" });
  api.routes["GET /ondemand/status"] = (_q, res) =>
    json(res, 200, {
      data: {
        ...ROW,
        Model: "anima",
        Label: "hero-v2",
        Outputs: [
          { kind: "image", url: "https://b/1.webp", format: "webp", seed: 7 },
          { kind: "image", url: "https://b/2.webp", format: "webp", seed: 8 },
        ],
      },
    });
  const srv = startServer({ IMFERENCE_API_KEY: "k" });
  try {
    const res = await srv.call("generate", {
      prompt: "p", model: "anima", run_on: "cloud", batch_nbr: 2, label: " hero-v2 ", include_image: false,
    });
    assert.equal(res.isError, false, res.text);
    assert.equal(res.data.status, "done");
    assert.deepEqual(res.data.urls, ["https://b/1.webp", "https://b/2.webp"]);
    assert.equal(res.data.url, "https://b/1.webp");
    assert.equal(res.data.label, "hero-v2");
    assert.match(res.data.note, /2 outputs/);
    assert.equal(JSON.parse(api.requests.find((r) => r.path === "/generate").body).label, "hero-v2");

    const again = await srv.call("check_status", { request_id: "r1", include_image: false });
    assert.deepEqual(again.data.urls, ["https://b/1.webp", "https://b/2.webp"]);
    assert.equal(again.data.url, "https://b/1.webp");
    assert.equal(again.data.label, "hero-v2");
  } finally {
    srv.stop();
  }
});

test("stdio: a pending generation says where it stands; a repeat with the same client_request_id pays nothing", async () => {
  let done = false;
  api.routes["POST /generate"] = (_q, res) => json(res, 200, { request_id: "r1", kind: "image" });
  api.routes["GET /ondemand/status"] = (_q, res) => (done ? json(res, 200, { data: ROW }) : json(res, 404, PENDING));
  const srv = startServer({ IMFERENCE_API_KEY: "k" });
  try {
    const args = { prompt: "p", model: "anima", run_on: "cloud", client_request_id: "run-1", wait_seconds: 3, include_image: false };
    const first = await srv.call("generate", args, { progressToken: "tok" });
    assert.equal(first.isError, false, first.text);
    assert.equal(first.data.status, "pending");
    assert.equal(first.data.queue_position, 3);
    assert.equal(first.data.eta_seconds, 40);
    assert.equal(first.data.retry_after_seconds, 20);
    assert.deepEqual(first.data.next, { tool: "check_status", arguments: { request_id: "r1", wait_seconds: 50 } });
    assert.match(first.data.note, /do NOT call the tool again/);

    // Progress went out while it waited.
    const progress = srv.notifications.filter((n) => n.method === "notifications/progress");
    assert.ok(progress.length >= 1, "no progress notification");
    assert.equal(progress[0].params.progressToken, "tok");
    assert.match(progress[0].params.message, /queued, 3 ahead in the queue/);
    assert.ok(progress[0].params.total > progress[0].params.progress);

    // check_status without waiting: the same picture.
    const check = await srv.call("check_status", { request_id: "r1" });
    assert.equal(check.data.status, "pending");
    assert.equal(check.data.state, "queued");
    assert.equal(check.data.retry_after_seconds, 20);

    // The agent's client timed out and it calls generate again with the same
    // id: no second POST /generate, and the finished result comes back.
    done = true;
    const second = await srv.call("generate", args);
    assert.equal(second.data.status, "done");
    assert.equal(second.data.duplicate, true);
    assert.equal(second.data.request_id, "r1");
    assert.match(second.data.note, /nothing new was charged/);
    assert.equal(api.requests.filter((r) => r.path === "/generate").length, 1);
    assert.equal(JSON.parse(api.requests.find((r) => r.path === "/generate").body).client_request_id, "run-1");
  } finally {
    srv.stop();
  }
});

test("stdio: check_status with wait_seconds waits for the result", async () => {
  let probes = 0;
  api.routes["GET /ondemand/status"] = (_q, res) => (++probes >= 2 ? json(res, 200, { data: ROW }) : json(res, 404, PENDING));
  const srv = startServer({ IMFERENCE_API_KEY: "k" });
  try {
    const res = await srv.call("check_status", { request_id: "r1", wait_seconds: 10, include_image: false });
    assert.equal(res.data.status, "done");
    assert.equal(res.data.url, ROW.URL);
    assert.equal(probes, 2);
  } finally {
    srv.stop();
  }
});

test("stdio: list_history passes model_code, format_code and label through", async () => {
  api.routes["GET /history"] = (_q, res) =>
    json(res, 200, {
      data: [{ request_id: "r1", created_at: "t", rail: "credits", kind: "image", model_code: "anima", format_code: "square", label: "hero-v2", status: "done", credits_charged: 4, outputs: [], available_until: null, expired: false }],
      retention_hours: 24,
    });
  const srv = startServer({ IMFERENCE_API_KEY: "k" });
  try {
    const res = await srv.call("list_history", {});
    assert.equal(res.data.data[0].model_code, "anima");
    assert.equal(res.data.data[0].label, "hero-v2");
  } finally {
    srv.stop();
  }
});
