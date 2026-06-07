#!/usr/bin/env bun
/**
 * gemini-keyring.ts — multi-account Gemini API key rotator.
 *
 * Loads all GOOGLE_API_KEY* and GEMINI_API_KEY* env vars (via .env fallback),
 * round-robins through them with per-key 429-aware backoff, and tracks daily
 * usage in ~/.cache/gemini-keyring.json.
 *
 * Why: Gemini quotas are per Google Cloud project, not per API key. Multiple
 * keys from DIFFERENT Google accounts get separate quota buckets, which stacks
 * the combined free-tier requests-per-day across keys.
 *
 * NOTE on terms of service: only use API keys from accounts that already exist
 * for separate, legitimate purposes. Do not create extra accounts solely to
 * multiply quota — that violates Google's terms of service.
 *
 * Usage from another script:
 *   import { getKey, markUsed, mark429 } from "./gemini-keyring.ts";
 *   const k = getKey();           // string (or null if all exhausted)
 *   // ... call API with k ...
 *   markUsed(k);                  // increment daily counter
 *   if (response.status === 429) mark429(k);
 *
 * Standalone CLI:
 *   bun gemini-keyring.ts list    # show keys + state
 *   bun gemini-keyring.ts test    # ping each key
 *   bun gemini-keyring.ts reset   # zero today's counters
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const STATE_PATH = process.env.GEMINI_KEYRING_STATE || join(homedir(), ".cache", "gemini-keyring.json");
const FREE_TIER_RPD = 1500;          // Flash free tier (April 2026 baseline)
const COOLDOWN_MS = 60_000;          // pause a key for 60s after a 429

interface KeyState {
  name: string;
  key: string;
  rpd_used_today: number;
  last_used_at: string | null;
  last_429_at: string | null;
  exhausted_until: string | null;    // ISO timestamp (key locked out until then)
}

interface Keyring {
  date_pt: string;                   // YYYY-MM-DD in America/Los_Angeles
  keys: KeyState[];
}

// --- .env loader (same pattern as extract-bulk.ts) ---
function loadDotenvFallback(): void {
  const envPath = process.env.DOTENV_PATH || join(process.cwd(), ".env");
  if (!existsSync(envPath)) return;
  try {
    for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (!m) continue;
      const [, k, v] = m;
      if (process.env[k]) continue;
      process.env[k] = v.replace(/^["']|["']$/g, "");
    }
  } catch {}
}
loadDotenvFallback();

// --- discover keys from env ---
function discoverKeys(): { name: string; key: string }[] {
  const found: { name: string; key: string }[] = [];
  for (const [name, value] of Object.entries(process.env)) {
    if (!value) continue;
    if (
      name === "GOOGLE_API_KEY" ||
      name === "GEMINI_API_KEY" ||
      name.startsWith("GOOGLE_API_KEY_") ||
      name.startsWith("GEMINI_API_KEY_")
    ) {
      // De-dupe: a single key value should only count once even if it has multiple aliases
      if (!found.find((k) => k.key === value)) {
        found.push({ name, key: value });
      }
    }
  }
  return found;
}

// --- date helpers (Google resets at midnight US/Pacific) ---
function todayPT(): string {
  // en-CA gives YYYY-MM-DD format
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
}

// --- state I/O ---
function loadState(): Keyring {
  const today = todayPT();
  let state: Keyring;
  if (existsSync(STATE_PATH)) {
    try {
      state = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    } catch {
      state = { date_pt: today, keys: [] };
    }
  } else {
    state = { date_pt: today, keys: [] };
  }

  // Reset counters at the day boundary
  if (state.date_pt !== today) {
    state.date_pt = today;
    for (const k of state.keys) {
      k.rpd_used_today = 0;
      k.exhausted_until = null;
    }
  }

  // Sync discovered keys into state
  const discovered = discoverKeys();
  for (const d of discovered) {
    const existing = state.keys.find((k) => k.key === d.key);
    if (existing) {
      existing.name = d.name;
    } else {
      state.keys.push({
        name: d.name,
        key: d.key,
        rpd_used_today: 0,
        last_used_at: null,
        last_429_at: null,
        exhausted_until: null,
      });
    }
  }
  // Drop keys no longer present in env
  state.keys = state.keys.filter((s) => discovered.some((d) => d.key === s.key));

  return state;
}

function saveState(state: Keyring): void {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

// --- public API ---
export function getKey(): string | null {
  const state = loadState();
  const now = Date.now();
  const eligible = state.keys
    .filter((k) => {
      if (k.rpd_used_today >= FREE_TIER_RPD) return false;
      if (k.exhausted_until && new Date(k.exhausted_until).getTime() > now) return false;
      return true;
    })
    // Prefer least-recently-used to spread load
    .sort((a, b) => (new Date(a.last_used_at || 0).getTime() - new Date(b.last_used_at || 0).getTime()));
  return eligible[0]?.key || null;
}

export function markUsed(key: string): void {
  const state = loadState();
  const k = state.keys.find((s) => s.key === key);
  if (!k) return;
  k.rpd_used_today += 1;
  k.last_used_at = new Date().toISOString();
  saveState(state);
}

export function mark429(key: string): void {
  const state = loadState();
  const k = state.keys.find((s) => s.key === key);
  if (!k) return;
  k.last_429_at = new Date().toISOString();
  k.exhausted_until = new Date(Date.now() + COOLDOWN_MS).toISOString();
  saveState(state);
}

export function getStatus(): Keyring {
  return loadState();
}

// --- CLI ---
if (import.meta.main) {
  const cmd = process.argv[2] || "list";
  const state = loadState();
  if (cmd === "list" || cmd === "status") {
    console.log(`Date (PT): ${state.date_pt}`);
    console.log(`Keys: ${state.keys.length} discovered`);
    for (const k of state.keys) {
      const masked = k.key.slice(0, 8) + "***";
      const exhausted = k.exhausted_until && new Date(k.exhausted_until).getTime() > Date.now() ? `LOCKED until ${k.exhausted_until}` : "ok";
      console.log(`  ${k.name.padEnd(30)}  ${masked.padEnd(12)}  ${String(k.rpd_used_today).padStart(5)}/${FREE_TIER_RPD} RPD  ${exhausted}`);
    }
  } else if (cmd === "reset") {
    for (const k of state.keys) { k.rpd_used_today = 0; k.exhausted_until = null; }
    saveState(state);
    console.log("Counters reset");
  } else if (cmd === "test") {
    // Ping each key with a tiny request to confirm it's valid
    for (const k of state.keys) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${k.key}`);
      console.log(`  ${k.name.padEnd(30)}  HTTP ${r.status}`);
    }
  } else {
    console.error(`Unknown cmd: ${cmd}`);
    console.error("Usage: gemini-keyring.ts [list|status|test|reset]");
    process.exit(2);
  }
}
