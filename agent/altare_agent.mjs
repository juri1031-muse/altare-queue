#!/usr/bin/env node
/**
 * Altare-side worker agent for the "Julie direct-command free agent"
 * prototype — board v2 transport (Cloudflare Worker "julie-board").
 *
 * Runs inside the existing Altare app slot (mausbot-trial), next to
 * OpenMausBot. Zero dependencies; requires Node >= 18 (global fetch).
 *
 * Transport (replaces the GitHub queue repo of v1):
 *   - Polls  GET  {ALTARE_BOARD_URL}/tasks          -> pending task list
 *   - Reads  GET  {ALTARE_BOARD_URL}/tasks/<id>     -> task content (public)
 *   - Writes POST {ALTARE_BOARD_URL}/tasks/<id>/result
 *     with the task's one-time write key in the X-Write-Key header.
 *     The board invalidates the key after one successful post.
 *
 * Write keys: this agent holds NO standing credential. For each task,
 * Julie issues a one-time write key when she creates the task; the key
 * reaches this agent through the delivery route decided in the next
 * stage and is read from a local JSON file mapping task_id -> write_key
 * (re-read on every poll, so keys can be added without a restart).
 * Tasks without a key are skipped and logged.
 *
 * Brain: BlockRun keyless free models (OpenAI-compatible API), chosen at
 * run time from the live catalog, restricted to billing_mode=free AND
 * available=true, mirroring custom.blockrun's helper.
 * Tools: plain keyless fetch of the URLs listed in the task (no search
 * API, no credentials, public pages only).
 *
 * Required environment:
 *   ALTARE_BOARD_URL        e.g. https://julie-board.<subdomain>.workers.dev
 * Optional environment:
 *   ALTARE_BOARD_KEYS_FILE  default "./board-keys.json" (next to this file)
 *   ALTARE_POLL_MS          default 60000
 *
 * Key values must never be printed. This script never logs key material.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BOARD = (process.env.ALTARE_BOARD_URL || "").replace(/\/+$/, "");
const KEYS_FILE =
  process.env.ALTARE_BOARD_KEYS_FILE ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), "board-keys.json");
const POLL_MS = Number(process.env.ALTARE_POLL_MS || 60000);
const BLOCKRUN = "https://blockrun.ai/api/v1";
const UA = "altare-board-agent/0.2 (public-info prototype)";

const MODEL_PREFERENCE = [
  "poolside/laguna-xs-2.1",
  "nvidia/nemotron-3-super-120b",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
];

const MAX_URL_BYTES = 300_000;
const MAX_URL_CHARS = 12_000;
const MAX_PROMPT_CHARS = 24_000;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

async function loadKeys() {
  try {
    const text = await readFile(KEYS_FILE, "utf-8");
    const data = JSON.parse(text);
    return data && typeof data === "object" ? data : {};
  } catch (_) {
    return {};
  }
}

async function board(pathname, options = {}) {
  const res = await fetch(BOARD + pathname, {
    ...options,
    headers: { "User-Agent": UA, ...(options.headers || {}) },
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_) {
    /* leave null */
  }
  return { status: res.status, ok: res.ok, data, text };
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchUrlText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": UA },
      redirect: "follow",
    });
    if (!res.ok) return { url, error: `HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.subarray(0, MAX_URL_BYTES).toString("utf-8");
    const type = res.headers.get("content-type") || "";
    const plain = type.includes("html") ? htmlToText(text) : text;
    return { url, text: plain.slice(0, MAX_URL_CHARS) };
  } catch (e) {
    return { url, error: String(e.message || e).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

async function pickFreeModel() {
  const res = await fetch(`${BLOCKRUN}/models`, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`BlockRun /models -> ${res.status}`);
  const data = await res.json();
  const models = Array.isArray(data) ? data : data.data || [];
  const free = models.filter((m) => m.billing_mode === "free" && m.available === true);
  if (free.length === 0) throw new Error("no free+available BlockRun model right now");
  for (const want of MODEL_PREFERENCE) {
    const hit = free.find((m) => m.id === want);
    if (hit) return hit.id;
  }
  return free[0].id;
}

async function runBrain(model, system, user) {
  const res = await fetch(`${BLOCKRUN}/chat/completions`, {
    method: "POST",
    headers: { "User-Agent": UA, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`BlockRun chat -> ${res.status} ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content || "";
  return { content, responseModel: data?.model || null };
}

const SYSTEM_PROMPT = [
  "You are a small research worker running on a free tier.",
  "You only handle public, non-sensitive information.",
  "Answer in Japanese unless the task says otherwise.",
  "Base every factual claim on the provided source texts; cite the source URL",
  "for each claim. If the sources are insufficient, say so explicitly.",
  "Never invent facts that are not in the sources.",
].join(" ");

async function processTask(id, writeKey, doneIds) {
  log("task start", id);
  let header = { task_id: id, status: "error" };
  let body = "";
  try {
    const got = await board(`/tasks/${id}`);
    if (!got.ok || !got.data) throw new Error(`board get task -> ${got.status}`);
    const task = got.data;
    const urls = Array.isArray(task.urls) ? task.urls.slice(0, 5) : [];
    const fetched = [];
    for (const u of urls) fetched.push(await fetchUrlText(u));

    let user = String(task.prompt || "").slice(0, MAX_PROMPT_CHARS);
    if (fetched.length) {
      user += "\n\n--- sources ---\n";
      for (const f of fetched) {
        user += f.error
          ? `\n[fetch failed: ${f.url} (${f.error})]\n`
          : `\n[source: ${f.url}]\n${f.text}\n`;
      }
    }

    const model = await pickFreeModel();
    const { content, responseModel } = await runBrain(model, SYSTEM_PROMPT, user);
    header = {
      task_id: id,
      status: "ok",
      requested_model: model,
      response_model: responseModel,
      model_match: responseModel === model,
      sources: urls,
    };
    body = content || "(empty response)";
  } catch (e) {
    body = `処理に失敗しました: ${String(e.message || e).slice(0, 500)}`;
    header.error = body;
  }
  const md =
    `---\n${JSON.stringify(header, null, 2)}\n---\n\n` +
    `finished_at: ${new Date().toISOString()}\n\n${body}\n`;
  const posted = await board(`/tasks/${id}/result`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Write-Key": writeKey },
    body: JSON.stringify({
      result: md,
      meta: {
        status: header.status,
        requested_model: header.requested_model || null,
        response_model: header.response_model || null,
        model_match: header.model_match ?? null,
      },
    }),
  });
  if (!posted.ok) {
    throw new Error(
      `board post result -> ${posted.status} ${posted.text.slice(0, 200)}`
    );
  }
  doneIds.add(id);
  log("task done", id, header.status);
}

async function tick(doneIds, noKeyLogged) {
  const listed = await board("/tasks");
  if (!listed.ok || !listed.data || !Array.isArray(listed.data.tasks)) {
    throw new Error(`board list tasks -> ${listed.status}`);
  }
  const keys = await loadKeys();
  for (const t of listed.data.tasks) {
    if (doneIds.has(t.id)) continue;
    const writeKey = keys[t.id];
    if (!writeKey) {
      if (!noKeyLogged.has(t.id)) {
        log("task skipped (no write key delivered yet)", t.id);
        noKeyLogged.add(t.id);
      }
      continue;
    }
    try {
      await processTask(t.id, writeKey, doneIds);
    } catch (e) {
      log("task failed", t.id, String(e.message || e).slice(0, 200));
    }
  }
}

async function main() {
  if (!BOARD) {
    log("ALTARE_BOARD_URL is not set. Exiting.");
    process.exit(1);
  }
  log("altare board agent started", { board: BOARD, poll_ms: POLL_MS });
  const doneIds = new Set();
  const noKeyLogged = new Set();
  const run = async () => {
    try {
      await tick(doneIds, noKeyLogged);
    } catch (e) {
      log("poll error", String(e.message || e).slice(0, 300));
    }
  };
  await run();
  setInterval(run, POLL_MS);
}

main().catch((e) => {
  log("fatal", String(e.message || e).slice(0, 300));
  process.exit(1);
});
