#!/usr/bin/env bun
/**
 * write-vault.ts — render per-video transcript JSON cache as Markdown notes
 * with YAML frontmatter. Output is Obsidian-friendly and indexes cleanly in any
 * markdown knowledge base or static-site generator.
 *
 * Usage:
 *   bun write-vault.ts <channel-dir>            # contains manifest.json + .cache/<id>.json
 *   bun write-vault.ts <channel-dir> --vault /custom/path
 *
 * Output:
 *   <vault>/transcripts/<channel-slug>/YYYY-MM-DD--<title-slug>--<id>.md
 *
 * Frontmatter schema:
 *   ---
 *   type: youtube-transcript
 *   videoId: <11-char>
 *   title: ...
 *   channel: ...
 *   channelSlug: ...
 *   url: https://www.youtube.com/watch?v=...
 *   uploadDate: YYYY-MM-DD
 *   duration: <seconds>
 *   source: captions|whisper-gpu|whisper-local
 *   model: <whisper model id, optional>
 *   wordCount: <int>
 *   ingestedAt: <iso>
 *   tags: [youtube, transcript, <channel-slug>]
 *   ---
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";

// Atomic write: write to <path>.tmp then rename. Prevents partial files
// from being picked up by any external watcher/indexer mid-flight.
function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

const args = process.argv.slice(2);
if (args.length < 1 || args[0] === "-h" || args[0] === "--help") {
  console.log("Usage: bun write-vault.ts <channel-dir> [--vault /path]");
  process.exit(args.length < 1 ? 2 : 0);
}
const channelDir = args[0];
const vaultIdx = args.indexOf("--vault");
const VAULT = vaultIdx >= 0 ? args[vaultIdx + 1] : (process.env.OBSIDIAN_VAULT || process.env.OUTPUT_DIR || "./transcripts");

const manifestPath = join(channelDir, "manifest.json");
const channelMetaPath = join(channelDir, "channel.json");
const cacheDir = join(channelDir, ".cache");

if (!existsSync(manifestPath)) {
  console.error(`[write-vault] manifest not found: ${manifestPath}`);
  process.exit(2);
}
// Create the output root if it doesn't exist yet (default ./transcripts on first run).
if (!existsSync(VAULT)) {
  mkdirSync(VAULT, { recursive: true });
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
function safeReadJson(path: string): Record<string, any> {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}
const channelMeta = safeReadJson(channelMetaPath);

const slug = channelMeta.slug || (dirname(channelDir).split("/").pop() ?? "channel");
const channelName = channelMeta.channel || channelMeta.uploader || slug;

const outDir = join(VAULT, "transcripts", slug);
mkdirSync(outDir, { recursive: true });

console.log(`[write-vault] vault:    ${VAULT}`);
console.log(`[write-vault] outDir:   ${outDir}`);
console.log(`[write-vault] channel:  ${channelName} (${slug})`);
console.log(`[write-vault] entries:  ${manifest.length}`);

function slugify(s: string, max = 70): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

function formatDate(yyyymmdd: string | null): string {
  if (!yyyymmdd || yyyymmdd.length !== 8) return "0000-00-00";
  return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
}

function paragraphize(text: string): string {
  // Insert a paragraph break every ~5 sentences. Markdown-friendly.
  const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z])/);
  const paragraphs: string[] = [];
  for (let i = 0; i < sentences.length; i += 5) {
    paragraphs.push(sentences.slice(i, i + 5).join(" "));
  }
  return paragraphs.join("\n\n");
}

function escapeYaml(s: string): string {
  // Quote, escape backslashes and double-quotes.
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

let written = 0;
let skipped = 0;
let missing = 0;

for (const v of manifest) {
  if (v.extraction_state !== "completed") continue;
  const cachePath = join(cacheDir, `${v.id}.json`);
  if (!existsSync(cachePath)) {
    missing++;
    continue;
  }
  const cache = JSON.parse(readFileSync(cachePath, "utf8"));

  const date = formatDate(v.upload_date);
  const titleSlug = slugify(v.title || v.id, 70);
  const filename = `${date}--${titleSlug}--${v.id}.md`;
  const outPath = join(outDir, filename);

  // Idempotency: if file exists with matching wordCount, skip
  if (existsSync(outPath)) {
    const existing = readFileSync(outPath, "utf8");
    const m = existing.match(/^wordCount:\s*(\d+)/m);
    if (m && Number(m[1]) === cache.word_count) {
      skipped++;
      continue;
    }
  }

  const fm = [
    "---",
    `type: youtube-transcript`,
    `videoId: ${v.id}`,
    `title: ${escapeYaml(v.title || "")}`,
    `channel: ${escapeYaml(channelName)}`,
    `channelSlug: ${slug}`,
    `url: ${v.url}`,
    `uploadDate: ${date}`,
    `duration: ${v.duration ?? "null"}`,
    `source: ${cache.source}`,
    cache.model ? `model: ${escapeYaml(cache.model)}` : null,
    `wordCount: ${cache.word_count}`,
    `ingestedAt: ${new Date().toISOString()}`,
    `tags: [youtube, transcript, ${slug}]`,
    "---",
  ].filter(Boolean).join("\n");

  const body = [
    `# ${v.title || v.id}`,
    "",
    `**Channel:** ${channelName}  `,
    `**Date:** ${date}  `,
    `**Duration:** ${v.duration ? Math.round(v.duration / 60) + " min" : "—"}  `,
    `**Source:** ${cache.source}${cache.model ? ` (${cache.model})` : ""}  `,
    `**URL:** ${v.url}`,
    "",
    "---",
    "",
    "## Transcript",
    "",
    paragraphize(cache.text),
    "",
  ].join("\n");

  atomicWrite(outPath, fm + "\n\n" + body);
  written++;
}

console.log(`\n[write-vault] DONE  written=${written}  skipped(unchanged)=${skipped}  missing-cache=${missing}`);
console.log(`[write-vault] Markdown notes are ready at: ${outDir}`);
console.log(`[write-vault] Point your indexer (Obsidian, a static-site generator, or a search tool) at the output root.`);
