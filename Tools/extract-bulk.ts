#!/usr/bin/env bun
/**
 * extract-bulk.ts — bulk YouTube transcript extractor.
 *
 * Reads manifest.json and for every video pulls a transcript using the
 * cheapest available tier. Writes per-video JSON cache. Idempotent + resumable.
 *
 * Tier 1 — captions (free, ~1s):    yt-dlp --write-auto-subs + parse VTT
 * Tier 2 — GPU Whisper (large-v3):  POST audio to a faster-whisper server (set WHISPER_GPU_URL)
 * Tier 3 — local CPU Whisper:       openai-whisper CLI (only if GPU offline)
 *
 * Usage:
 *   bun extract-bulk.ts <manifest.json>           [--concurrency N] [--limit N] [--force]
 *
 * Defaults: concurrency=3, no limit, skip already-completed.
 *
 * Manifest schema (mutated in place):
 *   { id, title, duration, upload_date, url, extraction_state: pending|completed|error,
 *     source?: captions|whisper-gpu|whisper-local, model?, word_count?, error?, attempted_at? }
 *
 * Cache:
 *   <manifest-dir>/.cache/<id>.json    full transcript per video
 *
 * SECURITY NOTE: All subprocess calls use spawn() with argv arrays — never shell, never exec.
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

type Tier = "captions" | "whisper-gpu" | "whisper-local" | "gemini";
type State = "pending" | "completed" | "error";

interface VideoEntry {
  id: string;
  title: string;
  duration: number | null;
  upload_date: string | null;
  url: string;
  is_live?: boolean | null;
  live_status?: string | null;
  was_live?: boolean | null;
  extraction_state: State | "skipped_live" | "skipped_too_long";
  source?: Tier;
  model?: string;
  word_count?: number;
  error?: string;
  error_class?: "transient" | "permanent" | "rate_limit" | "bot_check" | "unknown";
  attempt_count?: number;
  attempted_at?: string;
}

// --- bot-check / quality detection ---
// YouTube serves "Sign in to confirm you're not a bot" interstitial audio (~30s) to flagged IPs.
// Whisper happily transcribes it. Detect and reject before stamping completed.
const BOT_CHECK_PHRASES = [
  /\bsign in to confirm\b/i,
  /\bnot a bot\b/i,
  /\bverify (?:that )?you('?re| are)?\s*human\b/i,
  /\bunusual traffic\b/i,
];

function looksLikeBotCheck(text: string, durationSec: number | null): { suspect: boolean; reason?: string } {
  // Phrase-based check is the high-signal signal — bot-check audio always contains these strings.
  for (const re of BOT_CHECK_PHRASES) {
    if (re.test(text)) return { suspect: true, reason: `bot_check_phrase: ${re.source}` };
  }
  // Density check is intentionally CONSERVATIVE: short product demos and music videos legitimately
  // have low density (0.03-0.05 words/sec). Only flag if a LONG video has near-zero speech, which
  // would indicate the audio download returned a short stub.
  // Validated against Anthropic channel: 4 false positives (60-95s product demos) → relaxed threshold.
  if (durationSec && durationSec > 300) {
    const wps = text.split(/\s+/).filter(Boolean).length / durationSec;
    if (wps < 0.01) return { suspect: true, reason: `density_extremely_low: ${wps.toFixed(4)} words/sec over ${durationSec}s` };
  }
  return { suspect: false };
}

function classifyError(msg: string): VideoEntry["error_class"] {
  const m = msg.toLowerCase();
  if (/429|rate.?limit|too many requests/.test(m)) return "rate_limit";
  if (/sign in to confirm|bot|captcha/.test(m)) return "bot_check";
  if (/private|members.?only|403|404|not available|removed|deleted|copyright/.test(m)) return "permanent";
  if (/timeout|connection|network|503|502|temporary|reset/.test(m)) return "transient";
  return "unknown";
}

// Auto-load config from a repo-local .env if not already in process.env.
// The tool is invoked from many contexts (cron, ssh, agent shells) — don't rely on the
// parent shell sourcing .env. Override the location with DOTENV_PATH if needed.
function loadDotenvFallback(): void {
  const envPath = process.env.DOTENV_PATH || join(process.cwd(), ".env");
  if (!existsSync(envPath)) return;
  try {
    const raw = readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (!m) continue;
      const [, k, vRaw] = m;
      if (process.env[k]) continue; // never overwrite an explicit shell value
      process.env[k] = vRaw.replace(/^["']|["']$/g, "");
    }
  } catch { /* tolerate missing/unreadable .env */ }
}
loadDotenvFallback();

const WHISPER_URL = process.env.WHISPER_GPU_URL || "http://localhost:27182";
const WHISPER_MODEL = process.env.WHISPER_MODEL || "Systran/faster-whisper-large-v3";
const WHISPER_TIMEOUT_FLOOR_S = Number(process.env.WHISPER_TIMEOUT || 180);  // floor for short audio
const SLEEP_MIN_MS = Number(process.env.YT_SLEEP_MIN_MS || 800);   // anti-rate-limit jitter
const SLEEP_MAX_MS = Number(process.env.YT_SLEEP_MAX_MS || 2400);
const MAX_DURATION_S = Number(process.env.MAX_DURATION_S || 14400); // 4hr default — skip longer
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS || 3);
const YT_PROXY = process.env.YT_PROXY || "";  // e.g. "http://user:pass@proxy-host:port/" (residential proxy)
const YT_COOKIES = process.env.YT_COOKIES || ""; // path to cookies.txt

// dynamic timeout = max(floor, duration_s * 2.5x to allow Whisper at ~0.5x realtime + buffer)
function whisperTimeoutSecs(durationSec: number | null): number {
  if (!durationSec) return WHISPER_TIMEOUT_FLOOR_S;
  return Math.max(WHISPER_TIMEOUT_FLOOR_S, Math.ceil(durationSec * 2.5));
}

function jitterSleep(): Promise<void> {
  const ms = SLEEP_MIN_MS + Math.random() * (SLEEP_MAX_MS - SLEEP_MIN_MS);
  return new Promise(r => setTimeout(r, ms));
}

// --- argv ---
const args = process.argv.slice(2);
if (args.length < 1 || args[0] === "-h" || args[0] === "--help") {
  console.log(`Usage: bun extract-bulk.ts <manifest.json> [--concurrency N] [--limit N] [--force]`);
  process.exit(args.length < 1 ? 2 : 0);
}
const manifestPath = args[0];
const concurrency = numArg("--concurrency", 3);
const limit = numArg("--limit", 0);
const force = args.includes("--force");

function numArg(flag: string, def: number): number {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : def;
}

// --- setup ---
const manifestDir = dirname(manifestPath);
const cacheDir = join(manifestDir, ".cache");
mkdirSync(cacheDir, { recursive: true });

let manifest: VideoEntry[] = JSON.parse(readFileSync(manifestPath, "utf8"));
const total = manifest.length;
const todo = manifest.filter((v) => force || v.extraction_state !== "completed");
const queue = limit > 0 ? todo.slice(0, limit) : todo;

console.log(`[extract] manifest:    ${manifestPath}`);
console.log(`[extract] total:       ${total}`);
console.log(`[extract] to process:  ${queue.length}  (concurrency=${concurrency}${limit ? `, limit=${limit}` : ""})`);
console.log(`[extract] cache dir:   ${cacheDir}`);
console.log(`[extract] gpu whisper: ${WHISPER_URL} (${WHISPER_MODEL})`);
console.log(`[extract] config:      max_duration=${MAX_DURATION_S}s  max_attempts=${MAX_ATTEMPTS}  sleep=${SLEEP_MIN_MS}-${SLEEP_MAX_MS}ms`);
if (YT_PROXY) console.log(`[extract] yt proxy:    ${YT_PROXY.replace(/\/\/.*?:.*?@/, "//***:***@")}`);
if (YT_COOKIES) console.log(`[extract] yt cookies:  ${YT_COOKIES}`);

const disk = checkDiskFree();
console.log(`[extract] disk:        /tmp ${disk.tmpFreeMB}MB free, vault ${disk.vaultFreeGB}GB free`);
if (!disk.okTmp) {
  console.error(`[extract] ABORT: /tmp has < 2GB free (${disk.tmpFreeMB}MB). Audio downloads will fail.`);
  process.exit(5);
}

// --- helpers ---
function persistManifest() {
  // Atomic write: avoid leaving a half-written manifest.json visible to other readers.
  const tmp = `${manifestPath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(manifest, null, 2));
  try {
    require("node:fs").renameSync(tmp, manifestPath);
  } catch {
    // Fallback: if rename fails for any reason, write directly.
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  }
}

// Disk pre-flight: refuse to start when /tmp has < 2GB free (audio downloads can blow it up)
function checkDiskFree(): { okTmp: boolean; tmpFreeMB: number; vaultFreeGB: number } {
  try {
    const { execFileSync } = require("node:child_process");
    // df flags vary across systems. Use POSIX-portable -P with -k (KB) and convert.
    const out = execFileSync("df", ["-Pk", "/tmp"], { encoding: "utf8" });
    const tmpFreeMB = Math.round(Number(out.split("\n")[1].split(/\s+/)[3] || 0) / 1024);
    const vaultOut = execFileSync("df", ["-Pk", process.env.OBSIDIAN_VAULT || process.cwd()], { encoding: "utf8" });
    const vaultFreeGB = Math.round(Number(vaultOut.split("\n")[1].split(/\s+/)[3] || 0) / 1024 / 1024);
    return { okTmp: tmpFreeMB > 2048, tmpFreeMB, vaultFreeGB };
  } catch {
    return { okTmp: true, tmpFreeMB: -1, vaultFreeGB: -1 };
  }
}

// SAFE: uses spawn() with argv array — no shell, no injection. argv strings are not interpreted.
function runCmd(cmd: string, cmdArgs: string[], opts: { timeoutMs?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { shell: false });
    let stdout = "";
    let stderr = "";
    let timer: NodeJS.Timeout | null = null;
    if (opts.timeoutMs) {
      timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs);
    }
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function vttToText(vtt: string): string {
  const lines = vtt.split(/\r?\n/);
  const out: string[] = [];
  let prev = "";
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^WEBVTT/i.test(line)) continue;
    if (/^\d+$/.test(line)) continue;
    if (/^\d{2}:\d{2}:\d{2}\.\d{3} -->/.test(line)) continue;
    if (line.startsWith("Kind:") || line.startsWith("Language:") || line.startsWith("NOTE")) continue;
    const cleaned = line.replace(/<[^>]+>/g, "").trim();
    if (!cleaned) continue;
    if (cleaned === prev) continue;
    out.push(cleaned);
    prev = cleaned;
  }
  return out.join(" ").replace(/\s+/g, " ").trim();
}

// Build common yt-dlp flags including proxy/cookies/sleep-interval if env-configured.
function ytDlpCommonFlags(): string[] {
  const flags: string[] = ["--no-warnings", "--no-progress"];
  if (YT_PROXY) flags.push("--proxy", YT_PROXY);
  if (YT_COOKIES) flags.push("--cookies", YT_COOKIES);
  // Built-in yt-dlp sleep before each request (independent of our jitterSleep)
  flags.push("--sleep-interval", "1", "--max-sleep-interval", "3");
  // Be polite under bursts
  flags.push("--retries", "5", "--fragment-retries", "5");
  return flags;
}

async function tryCaptions(v: VideoEntry, workDir: string): Promise<string | null> {
  // --write-info-json gets us upload_date + accurate title/duration for free
  await runCmd("yt-dlp", [
    ...ytDlpCommonFlags(),
    "--skip-download",
    "--write-subs",
    "--write-auto-subs",
    "--write-info-json",
    "--sub-lang", "en.*",
    "--sub-format", "vtt",
    "-o", join(workDir, `${v.id}.%(ext)s`),
    v.url,
  ], { timeoutMs: 60_000 });

  // Enrich the manifest entry from info.json if available
  const infoPath = join(workDir, `${v.id}.info.json`);
  if (existsSync(infoPath)) {
    try {
      const info = JSON.parse(readFileSync(infoPath, "utf8"));
      if (info.upload_date && (!v.upload_date || v.upload_date === "NA")) v.upload_date = info.upload_date;
      if (info.title && (!v.title || v.title === "NA")) v.title = info.title;
      if (typeof info.duration === "number" && !v.duration) v.duration = info.duration;
    } catch {}
    try { unlinkSync(infoPath); } catch {}
  }

  const vttFiles = readdirSync(workDir).filter((f) => f.startsWith(v.id) && f.endsWith(".vtt"));
  if (vttFiles.length === 0) return null;
  const text = vttToText(readFileSync(join(workDir, vttFiles[0]), "utf8"));
  for (const f of vttFiles) try { unlinkSync(join(workDir, f)); } catch {}
  return text || null;
}

async function downloadAudio(v: VideoEntry, workDir: string): Promise<string | null> {
  const tmpl = join(workDir, `${v.id}.%(ext)s`);
  // Hard cap: don't run yt-dlp for longer than 2x video duration (or 30 min floor)
  const dlTimeoutMs = Math.max(1_800_000, (v.duration || 600) * 2 * 1000);
  const r = await runCmd("yt-dlp", [
    ...ytDlpCommonFlags(),
    "-x",
    "--audio-format", "mp3",
    "--audio-quality", "9",
    "--write-info-json",
    // Defense-in-depth against live URLs slipping through scan filter:
    "--match-filter", "!is_live & live_status != 'is_live' & live_status != 'is_upcoming'",
    "--postprocessor-args", "ffmpeg:-ar 16000 -ac 1",
    "-o", tmpl,
    v.url,
  ], { timeoutMs: dlTimeoutMs });
  if (r.code !== 0) return null;

  // Enrich manifest entry from info.json
  const infoPath = join(workDir, `${v.id}.info.json`);
  if (existsSync(infoPath)) {
    try {
      const info = JSON.parse(readFileSync(infoPath, "utf8"));
      if (info.upload_date && (!v.upload_date || v.upload_date === "NA")) v.upload_date = info.upload_date;
      if (info.title && (!v.title || v.title === "NA")) v.title = info.title;
      if (typeof info.duration === "number" && !v.duration) v.duration = info.duration;
    } catch {}
    try { unlinkSync(infoPath); } catch {}
  }

  const audio = join(workDir, `${v.id}.mp3`);
  return existsSync(audio) ? audio : null;
}

async function gpuWhisperReachable(): Promise<boolean> {
  const r = await runCmd("curl", ["-sS", "--max-time", "5", "-o", "/dev/null", "-w", "%{http_code}", `${WHISPER_URL}/health`], { timeoutMs: 7000 });
  return r.stdout.trim() === "200";
}

async function whisperGpu(audioPath: string, durationSec: number | null): Promise<{ text: string; model: string } | null> {
  const timeoutS = whisperTimeoutSecs(durationSec);
  const r = await runCmd("curl", [
    "-sS", "-f", "--max-time", String(timeoutS),  // -f makes curl exit non-zero on HTTP errors
    "-X", "POST", `${WHISPER_URL}/v1/audio/transcriptions`,
    "-F", `file=@${audioPath}`,
    "-F", `model=${WHISPER_MODEL}`,
    "-F", "response_format=json",
  ], { timeoutMs: (timeoutS + 5) * 1000 });
  if (r.code !== 0 || !r.stdout) return null;
  try {
    const body = JSON.parse(r.stdout);
    if (typeof body.text === "string") return { text: body.text.trim(), model: WHISPER_MODEL };
  } catch {}
  return null;
}

// Tier 3 — local CPU Whisper via the openai-whisper CLI (`pip install -U openai-whisper`).
// Only used when the GPU endpoint is unreachable. Slow (~1x realtime on CPU) — meant to keep
// the pipeline moving, not to be the primary path. Override the model with LOCAL_WHISPER_MODEL.
async function whisperLocal(audioPath: string): Promise<{ text: string; model: string } | null> {
  const model = process.env.LOCAL_WHISPER_MODEL || "base.en";
  const outDir = dirname(audioPath);
  const r = await runCmd("whisper", [
    audioPath,
    "--model", model,
    "--output_format", "txt",
    "--output_dir", outDir,
    "--verbose", "False",
  ], { timeoutMs: 1800_000 });
  if (r.code !== 0) return null;
  // whisper writes <basename>.txt into --output_dir
  const out = audioPath.replace(/\.mp3$/, ".txt");
  if (!existsSync(out)) return null;
  return { text: readFileSync(out, "utf8").trim(), model: `openai-whisper ${model} (local cpu)` };
}

// Tier 4 — Gemini Files API (BREAK-GLASS only, off by default).
// Uses gemini-keyring.ts for multi-account key rotation: personal + workspace + paid keys
// each have separate per-project quotas. Round-robin extends total RPD beyond a single key's 1,500.
// Enable per-run with: ENABLE_GEMINI_TIER4=1
const GEMINI_ENABLED = process.env.ENABLE_GEMINI_TIER4 === "1" || process.env.ENABLE_GEMINI_TIER4 === "true";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

// Lazy-import the keyring (only loaded when GEMINI_ENABLED)
let keyring: typeof import("./gemini-keyring.ts") | null = null;
async function ensureKeyring(): Promise<typeof keyring> {
  if (!keyring && GEMINI_ENABLED) {
    keyring = await import("./gemini-keyring.ts");
  }
  return keyring;
}

async function whisperGemini(audioPath: string, durationSec: number | null): Promise<{ text: string; model: string } | null> {
  if (!GEMINI_ENABLED) return null;
  const kr = await ensureKeyring();
  if (!kr) return null;
  const apiKey = kr.getKey();
  if (!apiKey) {
    console.log(`[extract] gemini: all keys exhausted/cooled-down`);
    return null;
  }
  // 1) Upload audio via Files API (handles any size up to 9.5hr)
  const upload = await runCmd("curl", [
    "-sS", "--max-time", "120",
    "-X", "POST",
    "-H", `X-Goog-Upload-Command: upload, finalize`,
    "-H", `X-Goog-Upload-Header-Content-Type: audio/mpeg`,
    "-H", `Content-Type: audio/mpeg`,
    "--data-binary", `@${audioPath}`,
    `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${apiKey}`,
  ], { timeoutMs: 130_000 });
  kr.markUsed(apiKey);
  if (upload.code !== 0 || !upload.stdout) return null;
  if (upload.stdout.includes('"code": 429') || upload.stdout.includes('"code": 429') || upload.stdout.includes("RESOURCE_EXHAUSTED")) {
    kr.mark429(apiKey);
    return null;
  }
  let fileUri = "";
  try { fileUri = JSON.parse(upload.stdout).file?.uri || ""; } catch {}
  if (!fileUri) return null;

  // 2) Generate transcript
  const body = JSON.stringify({
    contents: [{
      parts: [
        { text: "Transcribe this audio verbatim. Output the spoken words only — no narration, no headers, no timestamps. Preserve punctuation." },
        { file_data: { mime_type: "audio/mpeg", file_uri: fileUri } },
      ],
    }],
    generationConfig: { temperature: 0, maxOutputTokens: 65536 },
  });
  const gen = await runCmd("curl", [
    "-sS", "--max-time", String(Math.max(120, (durationSec || 60) * 2)),
    "-X", "POST",
    "-H", "Content-Type: application/json",
    "--data", body,
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`,
  ], { timeoutMs: Math.max(125_000, (durationSec || 60) * 2 * 1000 + 5000) });
  kr.markUsed(apiKey);
  if (gen.code !== 0 || !gen.stdout) return null;
  if (gen.stdout.includes("RESOURCE_EXHAUSTED") || gen.stdout.includes('"code": 429')) {
    kr.mark429(apiKey);
    return null;
  }
  try {
    const resp = JSON.parse(gen.stdout);
    const text = resp.candidates?.[0]?.content?.parts?.[0]?.text || "";
    if (text.trim()) {
      const keyLabel = apiKey.slice(0, 8) + "***";
      return { text: text.trim(), model: `gemini:${GEMINI_MODEL} (key=${keyLabel})` };
    }
  } catch {}
  return null;
}

async function processOne(v: VideoEntry, gpuRef: { available: boolean }): Promise<void> {
  const cachePath = join(cacheDir, `${v.id}.json`);
  if (existsSync(cachePath) && !force) {
    const cached = JSON.parse(readFileSync(cachePath, "utf8"));
    v.extraction_state = "completed";
    v.source = cached.source;
    v.model = cached.model;
    v.word_count = cached.word_count;
    return;
  }

  // PRE-FLIGHT 1: skip livestreams BEFORE any network call
  if (v.is_live === true || v.live_status === "is_live" || v.live_status === "is_upcoming") {
    v.extraction_state = "skipped_live";
    v.error = `live_status=${v.live_status}`;
    console.log(`[skip] ${v.id.padEnd(11)} livestream/upcoming — skipped  ${v.title.slice(0, 60)}`);
    return;
  }

  // PRE-FLIGHT 2: skip videos longer than MAX_DURATION_S to bound cost (default 4hr)
  if (v.duration && v.duration > MAX_DURATION_S) {
    v.extraction_state = "skipped_too_long";
    v.error = `duration=${v.duration}s > MAX_DURATION_S=${MAX_DURATION_S}`;
    console.log(`[skip] ${v.id.padEnd(11)} duration ${v.duration}s > ${MAX_DURATION_S}s cap  ${v.title.slice(0, 60)}`);
    return;
  }

  // PRE-FLIGHT 3: respect attempt budget — don't retry forever
  v.attempt_count = (v.attempt_count || 0) + 1;
  if (v.attempt_count > MAX_ATTEMPTS && v.extraction_state === "error" && v.error_class === "permanent") {
    console.log(`[skip] ${v.id.padEnd(11)} attempt_count=${v.attempt_count} & permanent error — not retrying`);
    return;
  }

  const work = join(tmpdir(), `yt-${v.id}`);
  mkdirSync(work, { recursive: true });
  const start = Date.now();
  v.attempted_at = new Date().toISOString();

  try {
    // Anti-rate-limit jitter: pause randomly between 0.8-2.4s before each YouTube hit.
    await jitterSleep();

    const caps = await tryCaptions(v, work);
    if (caps && caps.split(/\s+/).length > 20) {
      const wc = caps.split(/\s+/).length;
      // Bot-check sanity: even captions can be poisoned (rare, but possible)
      const sanity = looksLikeBotCheck(caps, v.duration);
      if (sanity.suspect) {
        throw new Error(`bot_check_suspected: ${sanity.reason}`);
      }
      writeFileSync(cachePath, JSON.stringify({ id: v.id, source: "captions", model: null, text: caps, word_count: wc }, null, 2));
      v.extraction_state = "completed";
      v.source = "captions";
      v.model = undefined;
      v.word_count = wc;
      v.error = undefined;
      v.error_class = undefined;
      console.log(`[ok ] ${v.id.padEnd(11)} captions      ${String(wc).padStart(6)} words  ${Math.round((Date.now() - start) / 1000)}s  ${v.title.slice(0, 60)}`);
      return;
    }

    const audio = await downloadAudio(v, work);
    if (!audio) throw new Error("audio download failed");

    let result: { text: string; model: string } | null = null;
    let tier: Tier = "whisper-gpu";

    if (gpuRef.available) {
      result = await whisperGpu(audio, v.duration);
      // Circuit-breaker: a null result from GPU could mean transient overload.
      // Don't flip the global flag on a single failure — let the caller re-probe periodically.
    }
    if (!result) {
      tier = "whisper-local";
      result = await whisperLocal(audio);
    }
    // Tier 4 — Gemini break-glass (off by default; ENABLE_GEMINI_TIER4=1 to opt in)
    if (!result && GEMINI_ENABLED) {
      tier = "gemini";
      result = await whisperGemini(audio, v.duration);
    }
    if (!result) throw new Error(GEMINI_ENABLED ? "all tiers failed (gpu, local, gemini)" : "whisper failed (gpu and local)");

    // Bot-check sanity on Whisper output — the most common failure mode on VPS IPs
    const sanity = looksLikeBotCheck(result.text, v.duration);
    if (sanity.suspect) {
      throw new Error(`bot_check_suspected: ${sanity.reason}`);
    }

    const wc = result.text.split(/\s+/).length;
    writeFileSync(cachePath, JSON.stringify({ id: v.id, source: tier, model: result.model, text: result.text, word_count: wc }, null, 2));
    v.extraction_state = "completed";
    v.source = tier;
    v.model = result.model;
    v.word_count = wc;
    v.error = undefined;
    v.error_class = undefined;
    console.log(`[ok ] ${v.id.padEnd(11)} ${tier.padEnd(13)} ${String(wc).padStart(6)} words  ${Math.round((Date.now() - start) / 1000)}s  ${v.title.slice(0, 60)}`);
  } catch (e: any) {
    v.extraction_state = "error";
    v.error = e.message || String(e);
    v.error_class = classifyError(v.error || "");
    console.log(`[err] ${v.id.padEnd(11)} [${v.error_class}] ${(e.message || "").slice(0, 70)}  ${v.title.slice(0, 50)}`);
  } finally {
    try {
      for (const f of readdirSync(work)) unlinkSync(join(work, f));
    } catch {}
  }
}

// --- run pool ---
const gpuRef = { available: await gpuWhisperReachable() };
console.log(`[extract] gpu whisper:  ${gpuRef.available ? "REACHABLE" : "DOWN — falling back to local CPU"}`);

// Periodic GPU re-probe: every 60s flip gpuRef.available based on /health
const probeTimer = setInterval(async () => {
  const ok = await gpuWhisperReachable();
  if (ok !== gpuRef.available) {
    console.log(`[extract] gpu whisper status changed: ${gpuRef.available} -> ${ok}`);
    gpuRef.available = ok;
  }
}, 60_000);

let cursor = 0;
let active = 0;
let done = 0;

await new Promise<void>((resolve) => {
  const tick = async () => {
    while (active < concurrency && cursor < queue.length) {
      const v = queue[cursor++];
      active++;
      processOne(v, gpuRef)
        .catch(() => {})
        .finally(() => {
          active--;
          done++;
          if (done % 5 === 0 || done === queue.length) persistManifest();
          if (done === queue.length) resolve();
          else tick();
        });
    }
    if (queue.length === 0) resolve();
  };
  tick();
});

clearInterval(probeTimer);

persistManifest();

const ok = manifest.filter((v) => v.extraction_state === "completed").length;
const err = manifest.filter((v) => v.extraction_state === "error").length;
const pending = manifest.filter((v) => v.extraction_state === "pending").length;
const skipped_live = manifest.filter((v) => v.extraction_state === "skipped_live").length;
const skipped_long = manifest.filter((v) => v.extraction_state === "skipped_too_long").length;
const errorBreakdown = manifest
  .filter((v) => v.extraction_state === "error" && v.error_class)
  .reduce<Record<string, number>>((acc, v) => { acc[v.error_class!] = (acc[v.error_class!] || 0) + 1; return acc; }, {});
console.log(`\n[extract] DONE  total=${total}  ok=${ok}  error=${err}  pending=${pending}  skipped_live=${skipped_live}  skipped_too_long=${skipped_long}`);
if (Object.keys(errorBreakdown).length) {
  console.log(`[extract] error class breakdown: ${JSON.stringify(errorBreakdown)}`);
  if (errorBreakdown.bot_check && errorBreakdown.bot_check >= 3) {
    console.log(`[extract] ⚠️  ${errorBreakdown.bot_check} bot_check errors detected — VPS IP likely flagged.`);
    console.log(`[extract]    Mitigations: set YT_PROXY=http://... or YT_COOKIES=/path/to/cookies.txt; reduce --concurrency to 1; raise YT_SLEEP_MIN_MS/MAX_MS.`);
  }
  if (errorBreakdown.rate_limit && errorBreakdown.rate_limit >= 1) {
    console.log(`[extract] ⚠️  rate_limit errors — back off, lower concurrency, add jitter.`);
  }
}
