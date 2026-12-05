/*
 * server.js - the tiny backend used when the app runs on Railway ("live mode").
 * No npm packages: only Node's built-in modules. Start with:  node server.js
 *
 * Environment variables (set them in Railway → your service → Variables):
 *   ANTHROPIC_API_KEY  your Anthropic API key (kept on the server, never sent to browsers)
 *   ADMIN_PASSWORD     password for the staff screens (candidates, CVs, AI). Strongly recommended.
 *   ANTHROPIC_MODEL    optional, defaults to claude-sonnet-5-5
 *   DATA_DIR           where applications and uploaded files are saved. On Railway, attach a
 *                      Volume mounted at /data and set DATA_DIR=/data, otherwise data is wiped on every deploy.
 *   PORT               set automatically by Railway
 *
 * On GitHub Pages this file is NOT used; the app falls back to "trial mode" (see app.js).
 */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const CvAutofill = require("./cv-autofill.js"); // fixed prompt + clean-up rules, shared with apply.js

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, "storage"));
const FILES_DIR = path.join(DATA_DIR, "files");
const DB_FILE = path.join(DATA_DIR, "candidates.json");
const API_KEY = process.env.ANTHROPIC_API_KEY || "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const API_BASE = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com"; // override only for testing
const MAX_BODY = 15 * 1024 * 1024; // 15 MB per request (CV + short recording)
// Public CV autofill limits (protect the Anthropic bill)
const AUTOFILL_PER_PERSON = 5; // tries per person...
const AUTOFILL_WINDOW_MS = 10 * 60 * 1000; // ...per 10 minutes
const AUTOFILL_PER_DAY = 200; // tries per day for everyone together

fs.mkdirSync(FILES_DIR, { recursive: true });

// ---------- tiny JSON "database" ----------
function loadSeed() {
  // Re-use the same fake candidates the browser uses (data/candidates.js)
  const code = fs.readFileSync(path.join(ROOT, "data", "candidates.js"), "utf8");
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox);
  return sandbox.window.SCHOOL_DATA.candidates;
}
function readDb() {
  if (!fs.existsSync(DB_FILE)) writeDb(loadSeed());
  return JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
}
function writeDb(list) {
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(list, null, 1));
  fs.renameSync(tmp, DB_FILE);
}

// ---------- helpers ----------
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".pdf": "application/pdf", ".ico": "image/x-icon", ".md": "text/plain; charset=utf-8",
};
function send(res, status, body, headers = {}) {
  const isObj = typeof body === "object" && !Buffer.isBuffer(body);
  res.writeHead(status, { "Content-Type": isObj ? "application/json" : "text/plain; charset=utf-8", ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
}
function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > max) { reject(Object.assign(new Error(`Upload too large (max ${Math.round(max / 1048576)} MB)`), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
      catch { reject(Object.assign(new Error("Invalid JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}
function isAdmin(req, url) {
  if (!ADMIN_PASSWORD) return true; // no password set: open (fine for local testing only)
  const given = req.headers["x-admin-password"] || url.searchParams.get("pw") || "";
  const a = Buffer.from(String(given)), b = Buffer.from(ADMIN_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function saveFile(file, allowed) {
  if (!file || !file.data) return null;
  const type = String(file.type || "").split(";")[0];
  if (!allowed.some((t) => type.startsWith(t))) throw Object.assign(new Error("File type not allowed: " + type), { status: 400 });
  const id = crypto.randomUUID();
  fs.writeFileSync(path.join(FILES_DIR, id), Buffer.from(file.data, "base64"));
  fs.writeFileSync(path.join(FILES_DIR, id + ".meta.json"), JSON.stringify({ type: file.type, name: file.name || id }));
  return id;
}
// ---------- usage limits for the public CV autofill ----------
const autofillTries = new Map(); // person -> list of recent try times
let autofillDay = { date: "", count: 0 };
function clientId(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",").map((x) => x.trim()).filter(Boolean);
  return String(req.headers["x-real-ip"] || fwd[fwd.length - 1] || req.socket.remoteAddress || "unknown");
}
/** Returns an error message if this try is over a limit, else records it and returns "". */
function autofillLimit(req) {
  const now = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  if (autofillDay.date !== today) autofillDay = { date: today, count: 0 };
  if (autofillDay.count >= AUTOFILL_PER_DAY) return "CV reading is busy today.";
  if (autofillTries.size > 5000) for (const [k, v] of autofillTries) if (v.every((t) => now - t > AUTOFILL_WINDOW_MS)) autofillTries.delete(k);
  const id = clientId(req);
  const recent = (autofillTries.get(id) || []).filter((t) => now - t < AUTOFILL_WINDOW_MS);
  if (recent.length >= AUTOFILL_PER_PERSON) return "Too many tries.";
  recent.push(now);
  autofillTries.set(id, recent);
  autofillDay.count++;
  return "";
}

const clean = (v, max = 500) => (v === undefined || v === null ? "" : String(v).slice(0, max).trim());

// ---------- API ----------
async function api(req, res, url) {
  const p = url.pathname;

  if (p === "/api/health") {
    return send(res, 200, { mode: "live", ai: Boolean(API_KEY), model: MODEL, adminPassword: Boolean(ADMIN_PASSWORD) });
  }

  // Public: candidates apply through apply.html
  if (p === "/api/apply" && req.method === "POST") {
    const b = await readBody(req);
    if (!clean(b.name) || !clean(b.email) || !clean(b.openingId)) return send(res, 400, { error: "Name, email and opening are required." });
    const cvId = saveFile(b.cv, ["application/pdf"]);
    const recId = saveFile(b.recording, ["audio/", "video/"]);
    const c = {
      id: "C" + Date.now().toString(36).toUpperCase(),
      openingId: clean(b.openingId, 20), name: clean(b.name, 120), email: clean(b.email, 200), phone: clean(b.phone, 30),
      experienceYears: Number(b.experienceYears) || 0, currentSchool: clean(b.currentSchool, 200),
      qualification: clean(b.qualification, 300), bEd: Boolean(b.bEd),
      aboutMe: clean(b.aboutMe, 2000), transcript: clean(b.transcript, 4000),
      stage: "Applied", appliedOn: new Date().toISOString().slice(0, 10), source: clean(b.source, 50) || "Website",
      cv: cvId ? { name: clean(b.cv.name, 200) || "cv.pdf", kind: "server", id: cvId } : null,
      recording: recId ? { kind: "server", id: recId, type: b.recording.type, seconds: Number(b.recording.seconds) || 0 } : null,
      notes: [], ai: {},
    };
    const list = readDb();
    list.push(c);
    writeDb(list);
    return send(res, 201, { ok: true, id: c.id });
  }

  // Public: read an uploaded CV to fill in the apply form. Narrow on purpose: it accepts one PDF,
  // uses a fixed prompt, returns only the cleaned form fields, saves nothing, and has usage limits.
  // The staff AI route (/api/ai) below stays password-protected.
  if (p === "/api/cv-autofill" && req.method === "POST") {
    if (!API_KEY) return send(res, 503, { error: "CV reading is not available." });
    const b = await readBody(req, Math.ceil(CvAutofill.MAX_BYTES * 1.4) + 1024); // base64 is ~4/3 the size
    const pdf = typeof b.cv === "string" ? Buffer.from(b.cv, "base64") : null;
    if (!pdf || !pdf.length) return send(res, 400, { error: "Please choose a PDF." });
    if (pdf.length > CvAutofill.MAX_BYTES) return send(res, 413, { error: "Your CV is larger than 5 MB." });
    if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") return send(res, 400, { error: "That file isn't a PDF." });
    const limited = autofillLimit(req);
    if (limited) return send(res, 429, { error: limited });

    const r = await fetch(API_BASE + "/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: MODEL, max_tokens: 800, system: CvAutofill.SYSTEM,
        messages: [{ role: "user", content: [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") } },
          { type: "text", text: CvAutofill.PROMPT },
        ] }],
      }),
      signal: AbortSignal.timeout(60000),
    }).catch(() => null);
    const j = r ? await r.json().catch(() => null) : null;
    if (!r || !r.ok || !j) {
      console.error("cv-autofill: Anthropic request failed", r && r.status);
      return send(res, 502, { error: "Could not read the CV." });
    }
    const answer = (j.content || []).filter((x) => x.type === "text").map((x) => x.text).join("");
    return send(res, 200, { fields: CvAutofill.clean(CvAutofill.parse(answer)) });
  }

  // Everything below is for staff only
  if (!isAdmin(req, url)) return send(res, 401, { error: "Admin password required. Enter it in Settings." });

  if (p === "/api/candidates" && req.method === "GET") return send(res, 200, readDb());

  const m = p.match(/^\/api\/candidates\/([\w-]+)$/);
  if (m && req.method === "PATCH") {
    const b = await readBody(req);
    const list = readDb();
    const c = list.find((x) => x.id === m[1]);
    if (!c) return send(res, 404, { error: "Candidate not found" });
    for (const k of Object.keys(b)) if (!["id", "cv", "recording"].includes(k)) c[k] = b[k];
    writeDb(list);
    return send(res, 200, c);
  }

  const f = p.match(/^\/api\/files\/([\w-]+)$/);
  if (f && req.method === "GET") {
    const file = path.join(FILES_DIR, f[1]);
    if (!fs.existsSync(file)) return send(res, 404, "Not found");
    const meta = JSON.parse(fs.readFileSync(file + ".meta.json", "utf8"));
    return send(res, 200, fs.readFileSync(file), { "Content-Type": meta.type || "application/octet-stream", "Cache-Control": "private, max-age=3600" });
  }

  // AI proxy: the browser sends { system, messages, max_tokens }; the key stays here.
  if (p === "/api/ai" && req.method === "POST") {
    if (!API_KEY) return send(res, 503, { error: "ANTHROPIC_API_KEY is not set on the server (Railway → Variables)." });
    const b = await readBody(req);
    const r = await fetch(API_BASE + "/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: b.model || MODEL, max_tokens: Math.min(Number(b.max_tokens) || 1500, 4000), system: b.system, messages: b.messages }),
    });
    const text = await r.text();
    res.writeHead(r.status, { "Content-Type": "application/json" });
    return res.end(text);
  }

  return send(res, 404, { error: "Unknown API route" });
}

// ---------- static files ----------
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/" || rel === "") rel = "/index.html";
  if (rel === "/apply") rel = "/apply.html";
  const file = path.normalize(path.join(ROOT, rel));
  const blocked = ["/storage", "/.git", "/server.js", "/scripts", "/node_modules"];
  if (!file.startsWith(ROOT) || blocked.some((b) => rel.startsWith(b)) || rel.includes("..")) return send(res, 403, "Forbidden");
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, "Not found");
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (url.pathname.startsWith("/api/")) await api(req, res, url);
      else serveStatic(req, res, url);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) send(res, err.status || 500, { error: err.message || "Server error" });
    }
  })
  .listen(PORT, () => {
    console.log(`School Starter running on port ${PORT}`);
    console.log(`  data: ${DATA_DIR}  |  AI: ${API_KEY ? "on (" + MODEL + ")" : "OFF - set ANTHROPIC_API_KEY"}  |  admin password: ${ADMIN_PASSWORD ? "set" : "NOT SET (open access)"}`);
  });
