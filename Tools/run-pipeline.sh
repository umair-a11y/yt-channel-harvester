#!/usr/bin/env bash
# run-pipeline.sh — full scan → extract → write pipeline for a YouTube channel.
#
# Usage:
#   run-pipeline.sh <channel-url|@handle> [--limit N] [--concurrency N] [--dry-run]
#
# Stages:
#   1. scan-channel.sh   — enumerate all videos
#   2. extract-bulk.ts   — pull transcripts (captions → GPU Whisper → local CPU)
#   3. write-vault.ts    — render markdown notes into the output dir
#
# Output base: $OUTPUT_BASE/<slug>/  (OUTPUT_BASE defaults to ./harvest)
# Markdown notes: $OBSIDIAN_VAULT (or $OUTPUT_DIR, default ./transcripts)

set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <channel-url|@handle> [--limit N] [--concurrency N] [--dry-run]" >&2
  exit 2
fi

CHANNEL="$1"; shift
LIMIT_ARGS=()
CONCURRENCY=3
DRY_RUN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --limit) LIMIT_ARGS+=("--limit" "$2"); shift 2 ;;
    --concurrency) CONCURRENCY="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Stage 1
echo "===== [1/3] SCAN ====="
"$SCRIPT_DIR/scan-channel.sh" "$CHANNEL"

# Derive output dir from slug computed in stage 1 (re-derive locally)
SLUG="$(echo "$CHANNEL" | sed -E 's|https?://[^/]+/||; s|^@||; s|/videos$||; s|[^a-zA-Z0-9-]+|-|g; s|^-+|-|; s|-+$||' | tr '[:upper:]' '[:lower:]')"
OUTPUT_BASE="${OUTPUT_BASE:-./harvest}"
CH_DIR="${OUTPUT_BASE}/${SLUG}"
MANIFEST="${CH_DIR}/manifest.json"

if [[ ! -f "$MANIFEST" ]]; then
  echo "ERROR: manifest missing at $MANIFEST" >&2
  exit 3
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] manifest at $MANIFEST"
  jq 'length' "$MANIFEST"
  exit 0
fi

# Stage 2
echo ""
echo "===== [2/3] EXTRACT ====="
bun "$SCRIPT_DIR/extract-bulk.ts" "$MANIFEST" --concurrency "$CONCURRENCY" "${LIMIT_ARGS[@]}"

# Stage 3
echo ""
echo "===== [3/3] WRITE ====="
bun "$SCRIPT_DIR/write-vault.ts" "$CH_DIR"

echo ""
echo "===== PIPELINE DONE ====="
echo "channel dir: $CH_DIR"
echo "manifest:    $MANIFEST"
echo "notes:       ${OBSIDIAN_VAULT:-${OUTPUT_DIR:-./transcripts}}/transcripts/${SLUG}/"
