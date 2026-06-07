#!/usr/bin/env bash
# whisper-gpu.sh — POST audio to a faster-whisper server (OpenAI-compatible API).
# Default endpoint: http://localhost:27182  (override with WHISPER_GPU_URL)
#
# Usage:
#   whisper-gpu.sh <audio-file> [model] [response_format]
#
# Args:
#   audio-file       Path to mp3/m4a/wav/flac/webm. Required.
#   model            faster-whisper model id. Default: Systran/faster-whisper-large-v3
#                    Faster: Systran/faster-whisper-base.en (10x faster, English-only)
#   response_format  json (default) | verbose_json (with timestamps) | text | srt | vtt
#
# Env:
#   WHISPER_GPU_URL  override endpoint (default http://localhost:27182)
#   WHISPER_TIMEOUT  curl timeout seconds (default 600 — covers 1hr+ audio at large-v3)
#
# Exit codes:
#   0  success — JSON written to stdout
#   2  bad usage
#   3  GPU endpoint unreachable
#   4  transcription error from server

set -euo pipefail

AUDIO="${1:?audio-file required}"
MODEL="${2:-Systran/faster-whisper-large-v3}"
FORMAT="${3:-json}"

if [[ ! -f "$AUDIO" ]]; then
  echo "[whisper-gpu] error: file not found: $AUDIO" >&2
  exit 2
fi

URL="${WHISPER_GPU_URL:-http://localhost:27182}"
TIMEOUT="${WHISPER_TIMEOUT:-600}"

# Health probe — fast-fail if endpoint is dead
if ! curl -sS --max-time 5 "${URL}/health" -o /dev/null; then
  echo "[whisper-gpu] GPU Whisper unreachable at ${URL}" >&2
  exit 3
fi

# Stream the file via multipart form
RESPONSE="$(curl -sS --max-time "$TIMEOUT" -X POST "${URL}/v1/audio/transcriptions" \
  -F "file=@${AUDIO}" \
  -F "model=${MODEL}" \
  -F "response_format=${FORMAT}" \
  -w '\n__HTTP_STATUS__:%{http_code}' )" || {
    echo "[whisper-gpu] curl failed" >&2
    exit 4
  }

STATUS="${RESPONSE##*__HTTP_STATUS__:}"
BODY="${RESPONSE%$'\n'__HTTP_STATUS__:*}"

if [[ "$STATUS" != "200" ]]; then
  echo "[whisper-gpu] HTTP $STATUS: $BODY" >&2
  exit 4
fi

printf '%s\n' "$BODY"
