#!/usr/bin/env node
/**
 * Altare-side queue agent for the "Julie direct-command free agent" prototype.
 *
 * Runs inside the existing Altare app slot (mausbot-trial), next to OpenMausBot.
 * Zero dependencies; requires Node >= 18 (global fetch). Altare slot node is v20.
 *
 * Transport: GitHub queue repository (public, public-information only).
 *   - Polls  GET /repos/{repo}/contents/tasks            -> task JSON files
 *   - Writes PUT /repos/{repo}/contents/results/<id>.md  -> result markdown
 * Brain: BlockRun keyless free models (OpenAI-compatible API).
 *   The model is chosen at run time from the live catalog, restricted to
 *   billing_mode=free AND available=true, mirroring custom.blockrun's helper.
 * Tools: plain keyless fetch of the URLs listed in the task (no search API,
 *   no credentials, public pages only).
 *
 * Required environment:
 *   ALTARE_QUEUE_TOKEN  fine-grained PAT scoped to the queue repo only
 *                       (Contents: Read and write). Never logged.
 * Optional environment:
 *   ALTARE_QUEUE_REPO   default "juri1031-muse/altare-queue"
 *   ALTARE_QUEUE_BRANCH default "main"
 *   ALTARE_POLL_MS      default 60000
 *
 * The token value must never be printed. This script never logs headers.
 */

const REPO = process.env.ALTARE_QUEUE_REPO || "juri1031-muse/altare-queue";
const BRANCH = process.env.ALTARE_QUEUE_BRANCH || "main";
const POLL_MS = Number(process.env.ALTARE_POLL_MS || 60000);
const TOKEN = process.env.ALTARE_QUEUE_TOKEN || "";
const GH = "https://api.github.com";
const BLOCKRUN = "https://blockrun.ai/api/v1";
const UA = "altare-queue-agent/0.1 (public-info prototype)";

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

async function gh(path, options = {}) {
  const res = await fetch(GH + path, {
    ...options,
    headers: {
      "User-Agent": UA,
      Accept: "application/vnd.github+json",
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GitHub ${options.method || "GET"} ${path} -> ${res.status} ${body.slice(0, 200)}`);
  }
  return res.json();
}

async function listDir(dir) {
  try {
    const items = await gh(`/repos/${REPO}/contents/${dir}?ref=${BRANCH}`);
    return Array.isArray(items) ? items : [];
  } catch (e) {
    if (String(e.message).includes("404")) return [];
    throw e;
  }
}

async function readJsonFile(path) {
  const data = await gh(`/repos/${REPO}/contents/${path}?ref=${BRANCH}`);
  const text = Buffer.from(data.content || "", "base64").toString("utf-8");
  return JSON.parse(text);
}

async function writeFile(path, text, message) {
  const body = {
    message,
    content: Buffer.from(text, "utf-8").toString("base64"),
    branch: BRANCH,
  };
  // If the file already exists, GitHub requires its sha for update.
  try {
    const existing = await gh(`/repos/${REPO}/contents/${path}?ref=${BRANCH}`);
    if (existing && existing.sha) body.sha = existing.sha;
  } catch (_) {
    /* new file */
  }
  return gh(`/repos/${REPO}/contents/${path}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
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

async function processTask(taskFile, doneIds) {
  const id = taskFile.name.replace(/\.json$/, "");
  if (doneIds.has(id)) return;
  log("task start", id);
  let header = { task_id: id, status: "error" };
  let body = "";
  try {
    const task = await readJsonFile(`tasks/${taskFile.name}`);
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
  await writeFile(`results/${id}.md`, md, `result ${id} (${header.status})`);
  doneIds.add(id);
  log("task done", id, header.status);
}

async function tick(doneIds) {
  const [tasks, results] = await Promise.all([listDir("tasks"), listDir("results")]);
  for (const r of results) doneIds.add(r.name.replace(/\.md$/, ""));
  for (const t of tasks) {
    if (t.name.endsWith(".json")) {
      try {
        await processTask(t, doneIds);
      } catch (e) {
        log("task failed to write result", t.name, String(e.message || e).slice(0, 200));
      }
    }
  }
}

async function main() {
  if (!TOKEN) {
    log("ALTARE_QUEUE_TOKEN is not set; polling read-only is disabled in this prototype. Exiting.");
    process.exit(1);
  }
  log("altare queue agent started", { repo: REPO, branch: BRANCH, poll_ms: POLL_MS });
  const doneIds = new Set();
  // First pass immediately, then on interval. Errors in a pass are logged
  // and retried on the next pass; a single bad task never kills the loop.
  const run = async () => {
    try {
      await tick(doneIds);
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
