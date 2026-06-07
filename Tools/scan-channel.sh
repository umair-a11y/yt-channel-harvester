#!/usr/bin/env bash
# scan-channel.sh — enumerate every video on a YouTube channel via yt-dlp.
# No YouTube Data API quota cost. Resumable: merges with existing manifest.
#
# Usage:
#   scan-channel.sh <channel-url|@handle> [output-dir]
#
# Outputs:
#   <output-dir>/manifest.json   — array of {id,title,duration,upload_date,url,extraction_state}
#   <output-dir>/scan.log        — yt-dlp output for debugging
#
# Default output-dir: $OUTPUT_BASE/<channel-slug>/  (OUTPUT_BASE defaults to ./harvest)

set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <channel-url|@handle> [output-dir]" >&2
  exit 2
fi

CHANNEL_INPUT="$1"
# Normalize: @handle → full URL
case "$CHANNEL_INPUT" in
  @*) CHANNEL_URL="https://www.youtube.com/${CHANNEL_INPUT}/videos" ;;
  http*) CHANNEL_URL="${CHANNEL_INPUT%/}/videos" ;;
  *) CHANNEL_URL="https://www.youtube.com/@${CHANNEL_INPUT}/videos" ;;
esac
# Strip duplicate /videos suffix if user already provided one
CHANNEL_URL="${CHANNEL_URL//\/videos\/videos/\/videos}"

# Derive a slug from the input (lowercase alnum + dash)
SLUG="$(echo "$CHANNEL_INPUT" | sed -E 's|https?://[^/]+/||; s|^@||; s|/videos$||; s|[^a-zA-Z0-9-]+|-|g; s|^-+|-|; s|-+$||' | tr '[:upper:]' '[:lower:]')"
SLUG="${SLUG:-channel-$(date +%s)}"

OUTPUT_BASE="${OUTPUT_BASE:-./harvest}"
OUTPUT_DIR="${2:-${OUTPUT_BASE}/${SLUG}}"
mkdir -p "$OUTPUT_DIR"
MANIFEST="${OUTPUT_DIR}/manifest.json"
SCAN_LOG="${OUTPUT_DIR}/scan.log"

echo "[scan] channel: $CHANNEL_URL"
echo "[scan] output:  $OUTPUT_DIR"
echo "[scan] slug:    $SLUG"

# Yt-dlp staleness warning. YouTube actively breaks scrapers; a stale binary may silently
# return empty subtitles and bot-check audio that Whisper transcribes as legitimate content.
YTDLP_VERSION="$(yt-dlp --version 2>/dev/null)"
if [[ -n "$YTDLP_VERSION" ]]; then
  YTDLP_DAYS=$(python3 -c "
from datetime import date
try:
  y,m,d = '${YTDLP_VERSION}'.split('.')
  print((date.today() - date(int(y), int(m), int(d))).days)
except Exception:
  print(0)
" 2>/dev/null)
  if [[ "$YTDLP_DAYS" -gt 30 ]]; then
    echo "[scan] WARNING: yt-dlp $YTDLP_VERSION is ${YTDLP_DAYS} days old. YouTube changes may have broken extraction."
    echo "[scan]          Consider: pipx upgrade yt-dlp   OR   yt-dlp --update-to nightly"
  fi
fi

# yt-dlp --flat-playlist returns one JSON line per video. We project to a stable schema.
# yt-dlp emits literal `NA` for missing fields with `j` modifier — sanitize to null before jq.
# include is_live + live_status so extract-bulk can skip livestreams BEFORE any audio download.
yt-dlp \
  --flat-playlist \
  --print '{"id":%(id)j,"title":%(title)j,"duration":%(duration)j,"upload_date":%(upload_date)j,"url":%(url)j,"is_live":%(is_live)j,"live_status":%(live_status)j,"was_live":%(was_live)j}' \
  --no-warnings \
  "$CHANNEL_URL" \
  2> "$SCAN_LOG" \
  | sed -E 's/:NA([,}])/:null\1/g' \
  | jq -s '[ .[] | { id, title, duration, upload_date, url, is_live, live_status, was_live, extraction_state: "pending" } ]' \
  > "${MANIFEST}.new"

NEW_COUNT=$(jq 'length' "${MANIFEST}.new")
echo "[scan] discovered $NEW_COUNT videos"

# Merge with existing manifest if present (preserve extraction_state for known videos)
if [[ -f "$MANIFEST" ]]; then
  jq -s '
    (.[0] | INDEX(.id)) as $old
    | .[1]
    | map(. + ($old[.id] // {}))
  ' "$MANIFEST" "${MANIFEST}.new" > "${MANIFEST}.merged"
  mv "${MANIFEST}.merged" "$MANIFEST"
  rm -f "${MANIFEST}.new"
  KEPT=$(jq '[ .[] | select(.extraction_state == "completed") ] | length' "$MANIFEST")
  echo "[scan] merged with existing manifest; $KEPT already completed"
else
  mv "${MANIFEST}.new" "$MANIFEST"
fi

# Add channel metadata. --flat-playlist returns NA for channel — fall back to a non-flat fetch
# of just the first video, which carries full channel info. One extra HTTP call per scan.
META="${OUTPUT_DIR}/channel.json"
FIRST_VIDEO_ID="$(jq -r '.[0].id // empty' "$MANIFEST")"

if [[ -n "$FIRST_VIDEO_ID" ]]; then
  META_RAW="$(yt-dlp \
    --skip-download \
    --print '%(channel)s|%(channel_id)s|%(channel_url)s|%(uploader)s' \
    --no-warnings \
    "https://www.youtube.com/watch?v=${FIRST_VIDEO_ID}" 2>>"$SCAN_LOG" || true)"
else
  META_RAW=""
fi

CH_NAME="$(echo "$META_RAW" | awk -F'|' '{print $1}')"
CH_ID="$(echo "$META_RAW"   | awk -F'|' '{print $2}')"
CH_URL="$(echo "$META_RAW"  | awk -F'|' '{print $3}')"
CH_UP="$(echo "$META_RAW"   | awk -F'|' '{print $4}')"

# If still NA, fall back to slug
[[ "$CH_NAME" == "NA" || -z "$CH_NAME" ]] && CH_NAME="$SLUG"
[[ "$CH_URL"  == "NA" || -z "$CH_URL"  ]] && CH_URL="$CHANNEL_URL"
[[ "$CH_ID"   == "NA" ]] && CH_ID=""
[[ "$CH_UP"   == "NA" || -z "$CH_UP"   ]] && CH_UP="$CH_NAME"

jq -n \
  --arg channel "$CH_NAME" \
  --arg channel_id "$CH_ID" \
  --arg channel_url "$CH_URL" \
  --arg uploader "$CH_UP" \
  --arg slug "$SLUG" \
  '{channel:$channel, channel_id:$channel_id, channel_url:$channel_url, uploader:$uploader, slug:$slug, scanned_at: (now|todate)}' \
  > "$META"

echo "[scan] manifest written: $MANIFEST"
echo "[scan] channel meta:    $META"
echo "[scan] done"
