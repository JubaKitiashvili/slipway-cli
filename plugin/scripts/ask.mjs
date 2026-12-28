#!/usr/bin/env node
// Questions left in a terminal reach the person in Slipway (and so on their phone and in Telegram).
// The slipway plugin runs this as two Claude Code hooks:
//   stop    (Stop, in the background): when Claude ends its turn with a question and nobody answers in the terminal
//           for a while (SLIPWAY_ASK_AFTER seconds, default 120), the question goes to the person with `ask`, on the
//           task named by the git branch (dailo-12-...) or on their own "terminal questions" task. When it is
//           answered, the answer comes back to the session, which goes on with it.
//   prompt  (UserPromptSubmit): the person typed in the terminal, so a question still waiting is withdrawn.
// Reads ~/.config/slipway/config.json ({url, token, session}, made by `slipway listen`). Set SLIPWAY_TERMINAL_ASK=off
// to switch it off. Needs only Node.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, basename } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const CONF = process.env.SLIPWAY_CONFIG || join(homedir(), ".config", "slipway", "config.json");
const STATE = join(dirname(CONF), "terminal");
const LABEL = "terminal-questions";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- what counts as a question (exported for the tests) ---------- */
const ASKS = /\b(should i|shall i|do you want|would you like|which (one|option)|can you confirm|let me know|your call|approve)\b|გინდა|გნებავთ|ავირჩიო|გავაგრძელო|გავაკეთო|დაადასტურე|რომელი|როგორ გავაგრძელო|შენი არჩევანი/i;
export function looksLikeQuestion(text) {
  const t = String(text || "").trim();
  if (t.length < 8) return false;
  if (/^\s*[A-Z]+-\d+ (DONE|BLOCKED)\b/m.test(t)) return false;   // the runner's end line: not a question
  const tail = t.slice(-600);
  const last = tail.split(/\n\s*\n/).filter((p) => p.trim()).slice(-2).join("\n");
  return /[?？]\s*(\*\*)?\s*$/m.test(last) || ASKS.test(last);
}
export function optionsOf(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    const m = line.match(/^\s*(?:\*\*)?(?:(\d+)[.)]|([A-D])[.)]|-\s+\*\*([^*]{1,60})\*\*)\s*(.*)$/);
    if (!m) continue;
    const label = (m[3] || m[4] || "").replace(/\*\*/g, "").replace(/[:.\s]+$/, "").trim();
    if (label) out.push(label.slice(0, 60));
  }
  return out.length >= 2 && out.length <= 6 ? out : ["კი", "არა"];
}
export function branchKey(branch) {
  const m = String(branch || "").match(/(?:^|\/)([a-z][a-z0-9]{1,9})-(\d{1,6})(?:-|$)/i);
  return m ? `${m[1].toUpperCase()}-${m[2]}` : null;
}

/* ---------- Slipway ---------- */
function config() {
  let c = {};
  try { c = JSON.parse(readFileSync(CONF, "utf8")); } catch { /* not set up */ }
  return { url: String(process.env.SLIPWAY_URL || c.url || "").replace(/\/$/, ""), token: process.env.SLIPWAY_TOKEN || c.token || "", session: process.env.SLIPWAY_SESSION || c.session || "" };
}
async function call(c, tool, body) {
  const r = await fetch(`${c.url}/api/v1/${tool}`, { method: "POST", headers: { Authorization: "Bearer " + c.token, "Content-Type": "application/json" },
    body: JSON.stringify(body || {}), signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || j.message || `HTTP ${r.status}`);
  return j;
}
const stateFile = (id) => join(STATE, String(id || "default").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80) + ".json");
const readState = (id) => { try { return JSON.parse(readFileSync(stateFile(id), "utf8")); } catch { return null; } };
const writeState = (id, s) => { mkdirSync(STATE, { recursive: true }); writeFileSync(stateFile(id), JSON.stringify(s)); };

function lastAssistantText(input) {
  if (input.last_assistant_message) return String(input.last_assistant_message);
  try {
    const lines = readFileSync(input.transcript_path, "utf8").trim().split("\n").reverse();
    for (const l of lines) {
      const e = JSON.parse(l);
      if (e.type !== "assistant") continue;
      const t = (e.message?.content || []).filter((x) => x.type === "text").map((x) => x.text).join("\n").trim();
      if (t) return t;
    }
  } catch { /* no transcript */ }
  return "";
}

async function taskFor(c, me, cwd) {
  const b = spawnSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" });
  const key = branchKey(b.stdout && b.stdout.trim());
  if (key) { try { const t = await call(c, "task", { task: key }); if (t && (t.key || t.id)) return t.key || key; } catch { /* not on this board */ } }
  const open = await call(c, "query", { coll: "tasks", where: [["labels", "array-contains", LABEL], ["assignee", "==", me.ref]], limit: 20 });
  const live = (Array.isArray(open) ? open : open.docs || open.items || []).find((t) => !(t.data || t).doneAt && !(t.data || t).deletedAt);
  if (live) return (live.data || live).key;
  const projects = await call(c, "query", { coll: "projects", order: ["createdAt", "asc"], limit: 1 });
  const p = (Array.isArray(projects) ? projects : projects.docs || projects.items || [])[0];
  const pid = p && (p.id || String(p.path || "").replace(/^projects\//, ""));
  if (!pid) throw new Error("no project on the board");
  const t = await call(c, "create_task", { project: pid, data: { title: `${me.name || "ჩემი"}: კითხვები ტერმინალიდან`, assignee: me.ref, labels: [LABEL],
    description: "Claude Code-ის სესიებიდან დარჩენილი კითხვები აქ გროვდება (slipway plugin). პასუხი Telegram-ში ან ბორდზე." } });
  return t.key;
}

/* ---------- the two hooks ---------- */
async function onStop(input) {
  if (input.stop_hook_active) return 0;
  const c = config();
  if (!c.url || !c.token) return 0;
  const text = lastAssistantText(input);
  if (!looksLikeQuestion(text)) return 0;
  const sid = input.session_id, stamp = Date.now();
  writeState(sid, { waiting: stamp });
  // Wait for the person in the terminal first: a prompt there removes the state file.
  const until = stamp + Math.max(Number(process.env.SLIPWAY_ASK_AFTER) || 120, 5) * 1000;
  while (Date.now() < until) { await sleep(2000); if (readState(sid)?.waiting !== stamp) return 0; }
  const me = await call(c, "whoami", { session: c.session || undefined });
  if (!me.ref) return 0;
  const task = await taskFor(c, me, input.cwd || process.cwd());
  const where = basename(input.cwd || process.cwd());
  const q = `${where}: ${text.trim().slice(-1500)}`;
  const d = await call(c, "ask", { task, question: q, options: optionsOf(text), asked_of: me.ref });
  if (readState(sid)?.waiting !== stamp) {   // typed in the terminal meanwhile
    await call(c, "withdraw", { decision: d.id, reason: "პასუხი ტერმინალში გაიცა." }).catch(() => {});
    return 0;
  }
  writeState(sid, { waiting: stamp, decision: d.id, task });
  for (;;) {
    await sleep(15000);
    if (readState(sid)?.decision !== d.id) return 0;   // withdrawn by the prompt hook
    let t;
    try { t = await call(c, "task", { task }); } catch { continue; }
    const x = (t.decisions || []).find((y) => y.id === d.id);
    if (!x || x.status === "withdrawn") { rmSync(stateFile(sid), { force: true }); return 0; }
    if (x.status === "answered") {
      rmSync(stateFile(sid), { force: true });
      const via = x.answeredVia === "telegram" ? "in Telegram" : "on the board";
      process.stderr.write(`${me.name || "The person"} answered your question ${via} (Slipway ${task}, decision ${d.id}): ${x.answer}${x.note ? "\n" + x.note : ""}\nGo on with this answer.`);
      return 2;
    }
  }
}

async function onPrompt(input) {
  const s = readState(input.session_id);
  if (!s) return 0;
  rmSync(stateFile(input.session_id), { force: true });
  if (s.decision) {
    const c = config();
    if (c.url && c.token) await call(c, "withdraw", { decision: s.decision, reason: "პასუხი ტერმინალში გაიცა." }).catch(() => {});
  }
  return 0;
}

async function main() {
  if (String(process.env.SLIPWAY_TERMINAL_ASK || "").toLowerCase() === "off") return 0;
  let raw = "";
  for await (const ch of process.stdin) raw += ch;
  let input = {};
  try { input = JSON.parse(raw || "{}"); } catch { return 0; }
  const mode = process.argv[2];
  try {
    if (mode === "stop") return await onStop(input);
    if (mode === "prompt") return await onPrompt(input);
  } catch (e) {
    console.error("slipway: " + (e.message || e));
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) main().then((code) => process.exit(code));
