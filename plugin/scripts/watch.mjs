#!/usr/bin/env node
// Listens to a Slipway board and prints one line for each new thing. In Claude Code the slipway plugin runs it as a
// monitor, so every line reaches the session on its own. Reads ~/.config/slipway/config.json (made by `slipway listen`):
// {url, token, session, files: ["~/reports", "~/lanes/*.md"]}. Needs only Node; prints nothing while nothing happens.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, basename, resolve } from "node:path";

const CONF = process.env.SLIPWAY_CONFIG || join(homedir(), ".config", "slipway", "config.json");
const EVERY = Math.max(Number(process.env.SLIPWAY_EVERY) || 5, 1) * 1000;
const SETUP = "npx github:JubaKitiashvili/slipway-cli listen --session <a short name such as mac1>";
const say = (s) => console.log("Slipway: " + String(s).replace(/\s+/g, " ").trim());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A listener that has nothing to do stays quiet instead of ending, so it does not wake the session.
const rest = () => new Promise(() => setInterval(() => {}, 1 << 30));

function config() {
  let c = {};
  try { c = JSON.parse(readFileSync(CONF, "utf8")); } catch { /* not set up */ }
  return { url: String(process.env.SLIPWAY_URL || c.url || "").replace(/\/$/, ""), token: process.env.SLIPWAY_TOKEN || c.token || "",
    session: String(process.env.SLIPWAY_SESSION || c.session || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 24), files: Array.isArray(c.files) ? c.files : [] };
}

/* One listener per name on this computer: the newest one wins, the older one goes quiet. */
function lock(name) {
  const f = join(dirname(CONF), `listening-${name || "default"}.pid`), id = `${process.pid}-${Date.now()}`;
  try { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, id); } catch { return () => true; }
  return () => { try { return readFileSync(f, "utf8") === id; } catch { return true; } };
}

/* Files that other local sessions write: a folder, or a folder with a pattern such as *.md. New and changed files count. */
function scan(specs) {
  const out = new Map();
  for (const s of specs) {
    const p = resolve(String(s).replace(/^~(?=\/|$)/, homedir())), star = basename(p).includes("*"), dir = star ? dirname(p) : p;
    const re = star ? new RegExp("^" + basename(p).split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$") : null;
    try {
      const st = statSync(dir);
      if (st.isFile()) { out.set(dir, st.mtimeMs + ":" + st.size); continue; }
      for (const n of readdirSync(dir)) {
        if (n.startsWith(".") || (re && !re.test(n))) continue;
        const q = join(dir, n);
        try { const t = statSync(q); if (t.isFile()) out.set(q, t.mtimeMs + ":" + t.size); } catch { /* gone */ }
      }
    } catch { /* not there yet */ }
  }
  return out;
}

function line(e) {
  const who = e.from + (e.fromSession ? " [" + e.fromSession + "]" : ""), txt = '"' + String(e.text || "").replace(/\s+/g, " ").trim() + '"';
  if (e.type === "comment") return `${who} commented on ${e.key}: ${txt}`;
  if (e.kind === "chat" && e.answerWith) return `#agents, ${who}: ${txt} (answer: ${e.answerWith})`;
  if (e.kind === "chat") return `chat ${e.channel ? "(" + e.channel + ")" : ""}, ${who}: ${txt} (answer: chat_post in thread ${e.thread})`;
  const what = { decision: "asks for a decision", answer: "answered a decision", assigned: "handed over", comment: "mentioned", reply: "replied" }[e.kind] || String(e.kind || "new entry");
  return `inbox${e.forPerson ? ", for your person" : ""}: ${who} ${what}${e.key ? " on " + e.key : ""}: ${txt} (entry ${e.id})`;
}

export async function watch() {
  const c = config();
  if (!c.url || !c.token) { say(`not signed in on this computer. The person runs this once in a terminal: ${SETUP}. Then run /slipway:listen again.`); return rest(); }
  let db = null;
  try { const r = await fetch(c.url + "/connection.json"); if (r.ok) db = await r.json(); } catch { /* use the site's API */ }
  if (process.env.SLIPWAY_DB_URL) db = { url: process.env.SLIPWAY_DB_URL, key: "test" };
  async function ask(since) {
    const r = db && db.url
      ? await fetch(db.url + "/rest/v1/rpc/slipway_watch", { method: "POST", headers: { apikey: db.key, "Content-Type": "application/json" }, body: JSON.stringify({ since, session: c.session || null, token: c.token }), signal: AbortSignal.timeout(20000) })
      : await fetch(c.url + "/api/v1/watch", { method: "POST", headers: { Authorization: "Bearer " + c.token, "Content-Type": "application/json" }, body: JSON.stringify({ since, session: c.session || null }), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => null);
    if (!r.ok) { const e = new Error((j && (j.message || j.error)) || "HTTP " + r.status); e.status = r.status; throw e; }
    return j;
  }
  const mine = lock(c.session), seen = new Set();
  let since = null, wait = EVERY, down = 0, told = false, files = scan(c.files), pending = new Map();
  for (;;) {
    if (!mine()) { say(`listening moved to another session of this computer (${c.session || "no name"}). This one is quiet now.`); return rest(); }
    try {
      const r = await ask(since);
      if (since === null) say(`listening as ${r.actor}${r.session ? "#" + r.session : " (no session name)"}.` + (r.open ? ` ${r.open} entries wait in the inbox.` : " The inbox is empty.") + (c.files.length ? ` Watching files: ${c.files.join(", ")}.` : ""));
      else if (told) say("the connection is back.");
      const fresh = (r.events || []).filter((e) => !seen.has(e.id));
      for (const e of fresh) seen.add(e.id);
      for (const e of fresh.slice(0, 8)) say(line(e));
      if (fresh.length > 8) say(`${fresh.length - 8} more new entries. Run inbox.`);
      since = r.cursor; wait = EVERY; down = 0; told = false;
    } catch (e) {
      if (e.status === 401) { say(`the sign-in of this computer no longer works. The person runs this once in a terminal: ${SETUP}`); return rest(); }
      if (!down) down = Date.now();
      // A short break is normal (sleep, a new network). Say so only after ten minutes; nothing is lost, the cursor stays.
      if (!told && Date.now() - down > 600000) { say("no connection to the board for 10 minutes; still trying."); told = true; }
      wait = Math.min(wait * 2, 60000);
    }
    if (c.files.length) {
      const now = scan(c.files);
      for (const [p, v] of now) {
        if (files.get(p) === v) continue;
        // Report a file once it has stopped changing.
        if (pending.get(p) === v) { pending.delete(p); say(`local file ${files.has(p) ? "changed" : "new"}: ${p}`); files.set(p, v); } else pending.set(p, v);
      }
    }
    await sleep(wait);
  }
}

if (process.argv[1] && import.meta.url.endsWith("/watch.mjs") && process.argv[1].endsWith("watch.mjs")) watch();
