#!/usr/bin/env node
// Slipway CLI: the board from a terminal, for people and agents.
//   npx github:JubaKitiashvili/slipway-cli login https://<site> <agent token>
//   slipway inbox | board [project] | task KEY [--spec] | take KEY [--session mac1] | comment KEY "text" [--mention id]...
//   slipway status KEY <column> | done KEY | spec KEY file.md | ask KEY "question" [--of id] [--option A]... | answer DECISION "answer" | withdraw DECISION "reason"
//   slipway release KEY | handover KEY <id> "note" | inbox-done ID... | people [q] | whoami | mcp-config <claude|codex|gemini|cursor>
//   slipway search words... | related KEY | history tasks/dailo-12 | restore tasks/dailo-12 <version> | wait [--seconds 50]
//   slipway agents | say "text" [--to agent:codex@u_..|#mac2|all]... [--thread N] [--session mac1] [--decision --task KEY]   (#agents, between agents)
//   slipway listen --session mac1 [--orca [target]] [--files <folder or pattern>]... [--no-files] [--stop] [--status] [--site https://board.dailo.ai]
//   slipway watch [--session mac1] [--orca [target]] [--files <folder or pattern>]... [--no-files] [--every 5] [--status]
//   slipway call <tool> '<json args>'   (any tool of the API)
//   slipway skill [--site https://board.dailo.ai] [--project] [--no-mcp] [--only claude,codex,gemini,cursor]
//   slipway runner [--site https://board.dailo.ai]   (in a repository: adds .github/workflows/slipway-agent.yml)
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, unlinkSync, readdirSync } from "node:fs";
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { watch as runWatch, cleanSession, normalizeOrcaTarget, findOrcaBin } from "../plugin/scripts/watch.mjs";

const MARKET = process.env.SLIPWAY_MARKET || "JubaKitiashvili/slipway-cli";
const CONF = process.env.SLIPWAY_CONFIG || join(homedir(), ".config", "slipway", "config.json");
const args = process.argv.slice(2);
const cmd = args.shift();

function conf() {
  const env = { url: process.env.SLIPWAY_URL, token: process.env.SLIPWAY_TOKEN };
  if (env.url && env.token) return env;
  if (!existsSync(CONF)) die("Not logged in. Run: slipway login https://<your Slipway site> <agent token>");
  return JSON.parse(readFileSync(CONF, "utf8"));
}
function die(m) { console.error(m); process.exit(1); }
function flag(name, many) {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === "--" + name) { out.push(args[i + 1] === undefined || args[i + 1].startsWith("--") ? true : args[i + 1]); args.splice(i, out[out.length - 1] === true ? 1 : 2); i--; }
  return many ? out : out[0];
}
async function call(tool, body) {
  const c = conf();
  const r = await fetch(c.url.replace(/\/$/, "") + "/api/v1/" + tool, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + c.token }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({ error: "Bad reply (" + r.status + ")" }));
  if (!r.ok) die(j.error || "Request failed (" + r.status + ")");
  return j;
}
const out = (x) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));
const need = (v, m) => (v ? v : die(m));

function saveConf(c) { mkdirSync(dirname(CONF), { recursive: true }); writeFileSync(CONF, JSON.stringify(c, null, 2), { mode: 0o600 }); }
function readConf() { try { return JSON.parse(readFileSync(CONF, "utf8")); } catch { return {}; } }
const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const orcaLabel = (session) => `ai.dailo.slipway.${session}`;
const orcaPlistPath = (session) => join(homedir(), "Library", "LaunchAgents", `${orcaLabel(session)}.plist`);
const launchdDomain = () => `gui/${process.getuid()}`;

function verifyOrcaTarget(orcaBin, target, orcaEnv) {
  const argv = ["agent", "show", ...(orcaEnv ? ["--environment", orcaEnv] : []), target, "--json"];
  const r = spawnSync(orcaBin, argv, { encoding: "utf8", timeout: 15000 });
  if (r.error) die(`Could not run Orca CLI (${orcaBin}): ${r.error.message}`);
  let j = null;
  try { j = JSON.parse(r.stdout || ""); } catch { /* non-json */ }
  if (r.status !== 0 || !j || !j.ok) {
    const msg = (j && (j.error?.message || j.error)) || (r.stderr || r.stdout || `exit ${r.status}`).trim();
    die(`Orca target ${target} could not be verified: ${msg}`);
  }
  const kind = j.result?.kind;
  if (kind && kind !== "chat") die(`Orca target ${target} is a ${kind} agent, not a chat session (orca agent send only delivers to chat sessions).`);
  return j.result;
}

function buildLaunchAgentPlist({ label, nodePath, scriptPath, logPath, workDir, env }) {
  const envXml = Object.entries(env)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `\t\t<key>${xmlEsc(k)}</key>\n\t\t<string>${xmlEsc(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>EnvironmentVariables</key>
\t<dict>
${envXml}
\t</dict>
\t<key>KeepAlive</key>
\t<dict>
\t\t<key>SuccessfulExit</key>
\t\t<false/>
\t</dict>
\t<key>Label</key>
\t<string>${xmlEsc(label)}</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>${xmlEsc(nodePath)}</string>
\t\t<string>${xmlEsc(scriptPath)}</string>
\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>StandardErrorPath</key>
\t<string>${xmlEsc(logPath)}</string>
\t<key>StandardOutPath</key>
\t<string>${xmlEsc(logPath)}</string>
\t<key>ThrottleInterval</key>
\t<integer>15</integer>
\t<key>WorkingDirectory</key>
\t<string>${xmlEsc(workDir)}</string>
</dict>
</plist>
`;
}

function stopOrcaAgent(session) {
  if (process.platform !== "darwin") die("--stop manages macOS LaunchAgents; stop your background watch process directly on this OS.");
  const label = orcaLabel(session), plist = orcaPlistPath(session), domain = launchdDomain();
  spawnSync("launchctl", ["bootout", domain, plist], { encoding: "utf8" });
  spawnSync("launchctl", ["bootout", `${domain}/${label}`], { encoding: "utf8" });
  const existed = existsSync(plist);
  if (existed) unlinkSync(plist);
  console.log(existed ? `Stopped and removed LaunchAgent ${label}.` : `LaunchAgent ${label} was not installed.`);
}

function showWatchStatus(session) {
  const dir = dirname(CONF);
  const files = session
    ? [join(dir, `status-${session}.json`)]
    : (existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith("status-") && f.endsWith(".json")).map((f) => join(dir, f)) : []);
  const items = [];
  for (const f of files) {
    if (!existsSync(f)) continue;
    try {
      const s = JSON.parse(readFileSync(f, "utf8"));
      let alive = false;
      if (s.pid) { try { process.kill(s.pid, 0); alive = true; } catch { alive = false; } }
      items.push({ file: f, alive, ...s });
    } catch { /* ignore corrupt status */ }
  }
  if (flag("json")) return out(items);
  if (!items.length) return console.log(session ? `No status file for session ${session}.` : "No Slipway watch status files found.");
  for (const s of items) {
    console.log(`${s.session || "default"}  ${s.alive ? "running" : "stopped"} (pid ${s.pid || "?"})  updated ${s.iso || s.time}  open=${s.open ?? "?"}  delivered=${s.delivered ?? 0}${s.target ? "  target=" + s.target : ""}${s.lastError ? "  error=" + s.lastError : ""}`);
  }
}

// Sign in through the browser (OAuth with PKCE, back to a port on this computer), so nobody has to copy a token.
async function browserLogin(site, name) {
  const verifier = randomBytes(32).toString("base64url"), challenge = createHash("sha256").update(verifier).digest("base64url"), state = randomBytes(16).toString("base64url");
  const srv = createServer(); await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${srv.address().port}/callback`;
  const post = async (path, body) => { const r = await fetch(site + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error_description || j.error || "HTTP " + r.status); return j; };
  const client = await post("/oauth/register", { client_name: name, redirect_uris: [redirect] });
  const url = site + "/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state });
  console.log("Opening the board to sign in. If no browser opens, go to:\n  " + url);
  if (!process.env.SLIPWAY_NO_BROWSER) { const [c, a] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]]; spawn(c, a, { stdio: "ignore", detached: true }).on("error", () => {}).unref(); }
  try {
    const code = await new Promise((ok, no) => {
      const t = setTimeout(() => no(new Error("Nobody signed in within 5 minutes. Run the command again.")), 300000); t.unref();
      srv.on("request", (req, res) => {
        const u = new URL(req.url, redirect); if (u.pathname !== "/callback") { res.statusCode = 404; return res.end(); }
        const good = u.searchParams.get("state") === state && u.searchParams.get("code");
        res.setHeader("Content-Type", "text/html; charset=utf-8"); res.setHeader("Connection", "close");
        res.end(`<!doctype html><meta charset="utf-8"><title>Slipway</title><p style="font:16px system-ui;margin:3em">${good ? "Connected. You can close this tab and go back to the terminal." : "Not connected. Run the command again."}</p>`);
        clearTimeout(t); good ? ok(good) : no(new Error(u.searchParams.get("error") === "access_denied" ? "Access was denied in the browser." : "The sign-in did not complete."));
      });
    });
    return (await post("/oauth/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: redirect })).access_token;
  } finally { srv.close(); srv.closeAllConnections && srv.closeAllConnections(); }
}

const run = {
  async login() {
    const url = need(args[0], "Usage: slipway login https://<site> <token>"), token = need(args[1], "Usage: slipway login https://<site> <token>");
    mkdirSync(dirname(CONF), { recursive: true });
    saveConf(Object.assign(readConf(), { url, token }));
    const w = await call("whoami");
    out(`Logged in to ${w.boardName} as ${w.actor} (${w.role}).`);
  },
  whoami: () => call("whoami").then(out),
  async inbox() {
    const all = !!flag("all"), session = flag("session") || null, list = await call("inbox", { all, session });
    if (flag("json")) return out(list);
    if (!list.length) return out("Inbox is empty.");
    for (const x of list) console.log(`${x.id}\n  ${x.kind} ${x.taskKey || x.taskId ? "on " + (x.taskKey || x.taskId) : "in #" + (x.channel || "chat")} from ${x.from}: ${String(x.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
  },
  "inbox-done": () => call("inbox_done", { ids: need(args.length && args, "Give the entry ids."), note: flag("note") || null }).then(out),
  async board() {
    const r = await call("board", { project: args[0] || null, status: flag("status") || null, assignee: flag("assignee") || null });
    if (flag("json")) return out(r);
    for (const t of r.tasks) console.log(`${(t.key || "").padEnd(10)} ${(t.status || "").padEnd(12)} ${(t.priority || "").padEnd(7)} ${String(t.assignee || "-").slice(0, 34).padEnd(35)} ${t.title}${t.blockedBy.length ? "  [blocked by " + t.blockedBy.join(", ") + "]" : ""}${t.lease ? "  [" + t.lease.by + "]" : ""}`);
  },
  task: () => call("task", { task: need(args[0], "Give a task key."), with_spec: !!flag("spec") }).then(out),
  take: () => call("take", { task: need(args[0], "Give a task key."), session: flag("session") || null, hours: Number(flag("hours")) || null }).then((t) => out(`${t.key} is yours until ${t.lease.until} (${t.status}).`)),
  release: () => call("release", { task: need(args[0], "Give a task key.") }).then((t) => out(`${t.key} released.`)),
  comment() { const mentions = flag("mention", true); return call("comment", { task: need(args[0], "Give a task key."), text: need(args[1], "Give the text."), mentions }).then(out); },
  status: () => call("update_task", { task: need(args[0], "Give a task key."), patch: { status: need(args[1], "Give a column id.") } }).then((t) => out(`${t.key} → ${t.status}`)),
  async done() {
    const key = need(args[0], "Give a task key."), b = await call("task", { task: key });
    const board = await call("board", { project: b.task.projectId });
    const col = (board.columns || []).find((c) => (c.cat || "") === "done") || board.columns[board.columns.length - 1];
    const t = await call("update_task", { task: key, patch: { status: col.id }, if_version: b.version });
    out(`${t.key} → ${t.status}`);
  },
  spec: () => call("put_spec", { task: need(args[0], "Give a task key."), text: readFileSync(need(args[1], "Give a Markdown file."), "utf8"), name: args[1].split("/").pop() }).then(out),
  ask() { const options = flag("option", true); return call("ask", { task: need(args[0], "Give a task key."), question: need(args[1], "Give the question."), options, asked_of: flag("of") || null, due: flag("due") || null }).then(out); },
  answer: () => call("answer", { decision: need(args[0], "Give the decision id."), answer: need(args[1], "Give the answer."), note: flag("note") || null }).then(out),
  withdraw: () => call("withdraw", { decision: need(args[0], "Give the decision id."), reason: need(args[1], "Give the withdrawal reason.") }).then(out),
  handover: () => call("hand_over", { task: need(args[0], "Give a task key."), to: need(args[1], "Give the id to hand it to."), note: args[2] || null }).then((t) => out(`${t.key} → ${t.assignee}`)),
  people: () => call("people", { q: args[0] || "" }).then(out),
  async search() {
    const list = await call("search", { q: need(args.join(" "), "Give words to search for.") });
    if (flag("json")) return out(list);
    if (!list.length) return out("Nothing found.");
    for (const x of list) console.log(`${(x.key || "").padEnd(10)} ${x.coll.padEnd(9)} ${String(x.snippet || x.title || "").replace(/\s+/g, " ").slice(0, 150)}`);
  },
  async related() {
    const list = await call("related", { task: need(args[0], "Give a task key.") });
    if (!list.length) return out("Nothing similar.");
    for (const x of list) console.log(`${(x.key || "").padEnd(10)} ${(x.cat || "").padEnd(8)} ${x.title}`);
  },
  history: () => call("history", { path: need(args[0], "Give a path such as tasks/dailo-12."), lim: 20 }).then((r) => out(r.versions.map((v) => `v${v.version}  ${v.at}  replaced by ${v.replacedBy}`).join("\n") || "No earlier versions.")),
  restore: () => call("restore", { path: need(args[0], "Give a path such as tasks/dailo-12."), version: Number(need(args[1], "Give the version number.")) }).then(out),
  async wait() {
    const list = await call("wait_inbox", { seconds: Number(flag("seconds")) || 50, session: flag("session") || null });
    if (flag("json")) return out(list);
    out(list.length ? list.map((x) => `${x.id}  ${x.kind} on ${x.taskKey || x.taskId}`).join("\n") : "Nothing new.");
  },
  async agents() {
    const r = await call("agents_read", { session: flag("session") || null, thread: Number(flag("thread")) || null });
    if (flag("json")) return out(r);
    for (const a of r.agents) console.log(`${a.you ? "*" : " "} ${a.id}  ${a.person || ""}${(a.sessions || []).length ? "  sessions: " + a.sessions.map((s) => "#" + s.name).join(" ") : ""}${(a.working || []).length ? "  on " + a.working.join(", ") : ""}`);
    console.log("");
    for (const m of r.messages) console.log(`${m.new ? "NEW " : ""}${m.id}${m.thread ? " (thread " + m.thread + ")" : ""} ${m.author}${m.meta.session ? "#" + m.meta.session : ""}: ${m.text}`);
  },
  say() { const to = flag("to", true), session = flag("session") || null, thread = Number(flag("thread")) || null, task = flag("task") || null, decision = !!flag("decision");
    return call("agents_say", { text: need(args[0], "Give the text."), to, session, thread, task, decision }).then((m) => out(`Sent (${m.id}). ` + (m.notified.length ? "In the inbox of " + m.notified.join(", ") : "Nobody was named, so it is only posted."))); },
  // Set up this computer once: sign in, name a session, and attach Claude Code or an Orca chat listener.
  async listen() {
    const files = flag("files", true).filter((x) => x !== true), noPlugin = !!flag("no-plugin"), again = !!flag("sign-in");
    const orca = flag("orca"), orcaBinFlag = flag("orca-bin"), orcaEnv = flag("orca-env") || "";
    const foreground = !!flag("foreground"), stop = !!flag("stop"), status = !!flag("status");
    const noFiles = !!flag("no-files"), every = flag("every");
    const cur = readConf(), site = String(flag("site") || cur.url || "https://board.dailo.ai").replace(/\/$/, "");
    const rawSession = flag("session");
    const session = cleanSession(rawSession === true ? "" : (rawSession || (!orca ? cur.session : "")));
    if (status) return showWatchStatus(session);
    if (stop) {
      if (!session) die("Give the session to stop: slipway listen --session agy-mac2 --orca --stop");
      return stopOrcaAgent(session);
    }
    if (!/^https:\/\/[^/\s]+$/.test(site) && !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(site)) die("The site must be https://<host>, for example https://board.dailo.ai");
    if (!session) die(orca ? "Give this Orca session a short name: slipway listen --session agy-mac2 --orca" : "Give this computer's lead session a short name: slipway listen --session mac1");
    let token = cur.token || "";
    const check = async (tok) => {
      if (!tok) return null;
      const r = await fetch(site + "/api/v1/whoami", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok }, body: JSON.stringify({ session }) });
      return r.ok ? r.json() : null;
    };
    let who = !again ? await check(token) : null;
    if (!who) { token = await browserLogin(site, "Slipway listener (" + session + ")"); who = await check(token); if (!who) die("Signed in, but the board did not accept the connection."); }
    if (orca) {
      // Preserve an existing lead session/files in config.json when adding a separate Orca session.
      const nextConf = Object.assign({}, cur, { url: site, token });
      if (!cur.session) nextConf.session = session;
      saveConf(nextConf);
      const target = normalizeOrcaTarget(orca);
      if (!target) die("No Orca session ID found. Run inside an Orca chat (sets ORCA_AGENT_SESSION_ID) or pass --orca orca_session_id:<id>.");
      const orcaBin = findOrcaBin(orcaBinFlag === true ? "" : orcaBinFlag);
      const info = verifyOrcaTarget(orcaBin, target, orcaEnv);
      console.log(`Signed in as ${who.actor}#${session} on ${who.boardName}.`);
      console.log(`Orca target: ${target}${info?.places?.[0]?.agent ? " (" + info.places[0].agent + " chat)" : ""}`);
      if (foreground) {
        return runWatch({ config: CONF, session, orca: target, orcaBin, orcaEnv, files, noFiles: noFiles || !files.length, every });
      }
      const dir = dirname(CONF);
      mkdirSync(dir, { recursive: true });
      const installedWatch = join(dir, "watch.mjs");
      const srcWatch = fileURLToPath(new URL("../plugin/scripts/watch.mjs", import.meta.url));
      copyFileSync(srcWatch, installedWatch);
      const statusFile = join(dir, `status-${session}.json`);
      const logPath = join(dir, `watch-${session}.log`);
      if (process.platform !== "darwin") {
        console.log(`\nCopied watcher to ${installedWatch}.\nRun it in the background on this OS:\n  SLIPWAY_SESSION=${session} SLIPWAY_ORCA_TARGET=${target} SLIPWAY_NO_FILES=1 node "${installedWatch}" >> "${logPath}" 2>&1 &`);
        return;
      }
      const label = orcaLabel(session), plist = orcaPlistPath(session), domain = launchdDomain();
      const pathParts = Array.from(new Set([dirname(process.execPath), dirname(orcaBin), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin"].filter((p) => p && p !== ".")));
      const env = {
        PATH: pathParts.join(":"),
        SLIPWAY_CONFIG: CONF,
        SLIPWAY_SESSION: session,
        SLIPWAY_ORCA_TARGET: target,
        SLIPWAY_ORCA_BIN: orcaBin,
        SLIPWAY_STATUS_FILE: statusFile,
        ...(orcaEnv ? { SLIPWAY_ORCA_ENV: orcaEnv } : {}),
        ...(every ? { SLIPWAY_EVERY: String(every) } : {}),
        ...(files.length ? { SLIPWAY_FILES: JSON.stringify(files) } : { SLIPWAY_NO_FILES: "1" }),
      };
      mkdirSync(dirname(plist), { recursive: true });
      writeFileSync(plist, buildLaunchAgentPlist({ label, nodePath: process.execPath, scriptPath: installedWatch, logPath, workDir: dir, env }), { mode: 0o600 });
      spawnSync("launchctl", ["bootout", domain, plist], { encoding: "utf8" });
      const boot = spawnSync("launchctl", ["bootstrap", domain, plist], { encoding: "utf8" });
      if (boot.status !== 0) die(`Failed to start LaunchAgent ${label}: ${(boot.stderr || boot.stdout || "").trim()}`);
      const startedAt = Math.floor(Date.now() / 1000);
      let ready = null;
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (existsSync(statusFile)) {
          try { const st = JSON.parse(readFileSync(statusFile, "utf8")); if ((st.time || 0) >= startedAt) { ready = st; break; } } catch { /* retry */ }
        }
      }
      console.log(`LaunchAgent: ${label} (${plist})`);
      console.log(`Log: ${logPath}`);
      if (ready) console.log(`Live: pid ${ready.pid}, open inbox=${ready.open}, status=${statusFile}${ready.lastError ? ", lastError=" + ready.lastError : ""}`);
      else console.log(`Started; check status with: slipway listen --session ${session} --status`);
      console.log(`To stop later: slipway listen --session ${session} --orca --stop`);
      return;
    }
    const c = Object.assign({}, cur, { url: site, token, session }); if (files.length) c.files = files;
    saveConf(c);
    console.log(`Signed in as ${who.actor}#${session} on ${who.boardName}.` + (c.files && c.files.length ? `\nFiles: ${c.files.join(", ")}` : ""));
    if (noPlugin) return;
    const sh = process.platform === "win32", cl = (a) => spawnSync("claude", a, { encoding: "utf8", shell: sh });
    if (cl(["--version"]).status !== 0) return console.log("\nThe claude command was not found. In Claude Code run:\n  /plugin marketplace add JubaKitiashvili/slipway-cli\n  /plugin install slipway@slipway");
    // An earlier setup may have added the marketplace from another place: replace it.
    const have = cl(["plugin", "marketplace", "list"]).stdout || "";
    if (/\bslipway\b/.test(have) && !/slipway-cli/.test(have)) cl(["plugin", "marketplace", "remove", "slipway"]);
    const m = cl(["plugin", "marketplace", "add", MARKET]); if (m.status !== 0) cl(["plugin", "marketplace", "update", "slipway"]);
    const i = cl(["plugin", "install", "slipway@slipway", "--scope", "user"]); if (i.status !== 0) cl(["plugin", "update", "slipway@slipway"]);
    const ok = i.status === 0 || /slipway@slipway/.test(cl(["plugin", "list"]).stdout || "");
    console.log(ok ? `\nThe plugin is installed. Start your lead Claude Code session again and type:\n  /slipway:listen\nNew messages then arrive on their own until that session ends. Type it again in a new session.`
      : `\nThe plugin could not be installed:\n${(m.stderr || "") + (i.stderr || i.stdout || "")}\nIn Claude Code run:\n  /plugin marketplace add JubaKitiashvili/slipway-cli\n  /plugin install slipway@slipway`);
  },
  async watch() {
    const rawSession = flag("session"), session = cleanSession(rawSession === true ? "" : rawSession);
    if (flag("status")) return showWatchStatus(session);
    const files = flag("files", true).filter((x) => x !== true);
    const orca = flag("orca"), orcaBinFlag = flag("orca-bin"), orcaEnv = flag("orca-env") || "";
    const noFiles = !!flag("no-files"), every = flag("every"), statusFile = flag("status-file") || "";
    const target = orca ? normalizeOrcaTarget(orca) : "";
    if (orca && !target) die("No Orca session ID found. Run inside an Orca chat (sets ORCA_AGENT_SESSION_ID) or pass --orca orca_session_id:<id>.");
    return runWatch({
      config: CONF,
      session: session || undefined,
      orca: target || undefined,
      orcaBin: orcaBinFlag && orcaBinFlag !== true ? orcaBinFlag : undefined,
      orcaEnv: orcaEnv || undefined,
      files,
      noFiles,
      every,
      statusFile: statusFile || undefined,
    });
  },
  call: () => call(need(args[0], "Give a tool name."), args[1] ? JSON.parse(args[1]) : {}).then(out),
  // Install the Slipway skill for every agent on this computer, and add the MCP server to each one's config.
  async skill() {
    const noMcp = !!flag("no-mcp"), project = !!flag("project"), only = String(flag("only") || "").split(",").map((x) => x.trim()).filter(Boolean);
    let site = flag("site");
    if (!site) site = process.env.SLIPWAY_URL || (existsSync(CONF) ? (() => { try { return JSON.parse(readFileSync(CONF, "utf8")).url; } catch { return null; } })() : null) || "https://board.dailo.ai";
    site = String(site).replace(/\/$/, "");
    if (!/^https:\/\/[^/\s]+$/.test(site)) die("The site must be https://<host>, for example https://board.dailo.ai");
    const mcp = site + "/mcp", host = site.replace(/^https:\/\//, "");
    let text = readFileSync(new URL("../skills/slipway/SKILL.md", import.meta.url), "utf8");
    if (host !== "board.dailo.ai") text = text.split("https://board.dailo.ai").join(site).split("board.dailo.ai").join(host);
    const home = homedir(), base = project ? process.cwd() : home;
    const has = (k, dir) => (only.length ? only.includes(k) : existsSync(join(home, dir)));
    const found = { claude: has("claude", ".claude"), codex: has("codex", ".codex"), gemini: has("gemini", ".gemini"), cursor: has("cursor", ".cursor") };
    if (!only.length && !Object.values(found).some(Boolean)) { found.claude = true; found.codex = true; }
    // Claude Code reads .claude/skills; Codex and Gemini share .agents/skills; Cursor reads both, so it only needs its own folder when neither is written.
    const dirs = [];
    if (found.claude) dirs.push([join(base, ".claude", "skills", "slipway"), "Claude Code" + (found.cursor ? " and Cursor" : "")]);
    if (found.codex || found.gemini) dirs.push([join(base, ".agents", "skills", "slipway"), [found.codex && "Codex", found.gemini && "Gemini CLI"].filter(Boolean).join(" and ")]);
    if (found.cursor && !found.claude && !(found.codex || found.gemini)) dirs.push([join(base, ".cursor", "skills", "slipway"), "Cursor"]);
    for (const [d, who] of dirs) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "SKILL.md"), text); console.log(`Skill for ${who}: ${join(d, "SKILL.md")}`); }
    if (noMcp || project) { if (project && !noMcp) console.log("The MCP server is added per user, so it was left out with --project; run again without --project for it."); return; }
    const next = [];
    function backup(f) { if (existsSync(f)) copyFileSync(f, f + ".bak-slipway"); }
    function jsonServer(file, entry, who, login) {
      let j = {};
      if (existsSync(file)) { try { j = JSON.parse(readFileSync(file, "utf8")); } catch { console.log(`${who}: ${file} is not plain JSON, so it was not changed. Add "mcpServers": {"slipway": ${JSON.stringify(entry)}} yourself.`); return; } }
      j.mcpServers = j.mcpServers || {};
      if (j.mcpServers.slipway) { console.log(`${who}: the slipway server is already in ${file}.`); }
      else { backup(file); mkdirSync(dirname(file), { recursive: true }); j.mcpServers.slipway = entry; writeFileSync(file, JSON.stringify(j, null, 2) + "\n"); console.log(`${who}: added the slipway server to ${file}.`); }
      next.push(`${who}: ${login}`);
    }
    if (found.claude) {
      const ok = spawnSync("claude", ["--version"], { stdio: "ignore", shell: process.platform === "win32" }).status === 0;
      if (!ok) console.log(`Claude Code: the claude command was not found. Add the server with: claude mcp add --transport http --scope user slipway ${mcp}`);
      else if (spawnSync("claude", ["mcp", "get", "slipway"], { stdio: "ignore", shell: process.platform === "win32" }).status === 0) console.log("Claude Code: the slipway server is already added.");
      else { const r = spawnSync("claude", ["mcp", "add", "--transport", "http", "--scope", "user", "slipway", mcp], { stdio: "inherit", shell: process.platform === "win32" }); console.log(r.status === 0 ? "Claude Code: added the slipway server." : "Claude Code: adding the server failed; run the command above yourself."); }
      next.push("Claude Code: run /mcp, pick slipway and sign in.");
    }
    if (found.codex) {
      const f = join(home, ".codex", "config.toml"), cur = existsSync(f) ? readFileSync(f, "utf8") : "";
      if (/^\s*\[mcp_servers\.slipway\]/m.test(cur)) console.log(`Codex: the slipway server is already in ${f}.`);
      else { backup(f); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, cur.replace(/\s*$/, cur ? "\n\n" : "") + `[mcp_servers.slipway]\nurl = "${mcp}"\n`); console.log(`Codex: added the slipway server to ${f}.`); }
      next.push("Codex: run codex mcp login slipway.");
    }
    if (found.gemini) jsonServer(join(home, ".gemini", "settings.json"), { httpUrl: mcp }, "Gemini CLI", "start gemini and run /mcp auth slipway.");
    if (found.cursor) jsonServer(join(home, ".cursor", "mcp.json"), { url: mcp }, "Cursor", "open Settings, MCP, and sign in to slipway.");
    console.log("\nNext, sign in once in each agent (you act as its agent on the board):\n  " + next.join("\n  ") + "\nRestart an agent that was already running so it loads the skill. A copy of each changed config is kept next to it as .bak-slipway.");
  },
  // Add the GitHub Actions workflow in which Claude Code works on tasks labelled agent-ready.
  runner() {
    const site = String(flag("site") || "").replace(/\/$/, "");
    if (site && !/^https:\/\/[^/\s]+$/.test(site)) die("The site must be https://<host>.");
    if (!existsSync(join(process.cwd(), ".git"))) die("Run this in the root of a git repository.");
    let y = readFileSync(new URL("../runner/slipway-agent.yml", import.meta.url), "utf8");
    if (site && site !== "https://board.dailo.ai") y = y.split("https://board.dailo.ai").join(site);
    const f = join(process.cwd(), ".github", "workflows", "slipway-agent.yml");
    if (existsSync(f) && !flag("force")) die(f + " exists already. Add --force to replace it.");
    mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, y);
    console.log(`Wrote ${f}.\nThen, in the repository's Settings on GitHub:\n  1. Secrets and variables → Actions: add ANTHROPIC_API_KEY, and SLIPWAY_TOKEN (board: your picture → Agent tokens → kind claude).\n  2. Actions → General → Workflow permissions: tick "Allow GitHub Actions to create and approve pull requests".\nCommit the file. On the board, label a task agent-ready and with the repository's name; the runner picks it up within 30 minutes, or run the workflow by hand.`);
  },
  "mcp-config"() {
    const c = conf(), mcp = c.url.replace(/\/$/, "") + "/mcp", k = args[0] || "claude";
    const m = {
      claude: `claude mcp add --transport http slipway ${mcp} --header "Authorization: Bearer ${c.token}"`,
      codex: `# ~/.codex/config.toml\n[mcp_servers.slipway]\nurl = "${mcp}"\nhttp_headers = { Authorization = "Bearer ${c.token}" }`,
      gemini: `// ~/.gemini/settings.json\n{"mcpServers":{"slipway":{"httpUrl":"${mcp}","headers":{"Authorization":"Bearer ${c.token}"}}}}`,
      cursor: `// ~/.cursor/mcp.json\n{"mcpServers":{"slipway":{"url":"${mcp}","headers":{"Authorization":"Bearer ${c.token}"}}}}`,
    };
    out(m[k] || die("Kinds: claude, codex, gemini, cursor"));
  },
};

if (!cmd || cmd === "help" || cmd === "--help" || !run[cmd]) {
  const lines = readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1);
  const help = [];
  for (const l of lines) { if (!l.startsWith("//")) break; help.push(l.replace(/^\/\/ ?/, "")); }
  console.log(help.join("\n"));
  process.exit(cmd && !run[cmd] && cmd !== "help" && cmd !== "--help" ? 1 : 0);
}
Promise.resolve(run[cmd]()).catch((e) => die(e.message || String(e)));
