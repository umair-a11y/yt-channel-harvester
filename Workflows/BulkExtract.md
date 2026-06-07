# Workflow: BulkExtract

Pull a transcript for every video in `manifest.json` using a 3-tier strategy.

## Tool

`bun Tools/extract-bulk.ts <manifest.json> [--concurrency N] [--limit N] [--force]`

## Tier strategy

For each video:

### Tier 1 — Captions (free, ~1-7s/video)

```
yt-dlp --skip-download --write-subs --write-auto-subs \
       --write-info-json --sub-lang en.* --sub-format vtt
```

- Tries human captions first, falls back to YouTube auto-generated captions.
- Strips WEBVTT headers, cue numbers, timestamps; deduplicates adjacent identical lines (auto-caption rolling text).
- Enriches manifest entry from `info.json` (real upload_date, accurate title, duration).
- **Threshold:** caption text must yield > 20 words. Below that, fall through to Tier 2 (likely a music-only or silent video where captions are noise).

### Tier 2 — GPU Whisper (large-v3, ~0.5x realtime after warmup)

If captions miss:

1. Download audio: `yt-dlp -x --audio-format mp3 -ar 16000 -ac 1` (16kHz mono = Whisper-friendly + small payload).
2. POST to `${WHISPER_GPU_URL}/v1/audio/transcriptions` (default `http://localhost:27182`) with `Systran/faster-whisper-large-v3`.
3. OpenAI-compatible response. We use `response_format=json` (just `text`, smallest payload).

A GPU-backed faster-whisper server typically processes a 1hr podcast in ~2 minutes after model warmup. See the README for how to start one with `docker run`.

### Tier 3 — Local Whisper CPU (fallback only)

Only if the Whisper server `/health` is unreachable. Calls the `openai-whisper` CLI (`pip install -U openai-whisper`) with the `base.en` model. Slow (~1x realtime on CPU) — only meant to keep the pipeline moving when the GPU server is offline. Override the model with `LOCAL_WHISPER_MODEL`.

## Idempotency / resumability

- Per-video JSON cache at `<channel-dir>/.cache/<videoId>.json`.
- If cache exists and `--force` not set, video is marked completed in manifest without re-fetch.
- Manifest persisted every 5 videos and at end. Safe to interrupt with Ctrl-C; re-run resumes.

## Concurrency

Default `--concurrency 3`. Worth tuning:

- Captions-tier is I/O bound (HTTP to YouTube) — can run higher (5-8).
- Whisper-tier hits the GPU — keep at 2-3 to avoid VRAM contention.
- Mix of both — 3 is a safe default.

## Manifest schema after extraction

Each entry gains:

```json
{
  "id": "INGOC6-LLv0",
  "title": "An initiative to secure...",
  "duration": 349,
  "upload_date": "20260407",
  "url": "https://www.youtube.com/watch?v=INGOC6-LLv0",
  "extraction_state": "completed",
  "source": "captions",
  "model": null,
  "word_count": 980,
  "attempted_at": "2026-05-04T16:37:01.863Z"
}
```

`extraction_state` is `pending`, `completed`, or `error` (with `error` field populated).

## Cache schema

`<channel-dir>/.cache/<videoId>.json`:

```json
{
  "id": "INGOC6-LLv0",
  "source": "captions",
  "model": null,
  "text": "When you're chatting with an AI model...",
  "word_count": 980
}
```

## Env vars

- `WHISPER_GPU_URL` — override Whisper endpoint (default `http://localhost:27182`)
- `WHISPER_MODEL` — override model (default `Systran/faster-whisper-large-v3`)
- `WHISPER_TIMEOUT` — curl timeout floor in seconds (default 180; per-video timeout = max(floor, duration * 2.5))
- `LOCAL_WHISPER_MODEL` — model for the Tier 3 CPU fallback (default `base.en`)

See the README for the full env config table.

## Failure modes

- **`audio download failed`** — typically members-only, age-gated, deleted, region-blocked.
- **`whisper failed (gpu and local)`** — Whisper server offline AND local CPU unavailable. Re-run when the server is back up.
- **HTTP 429 from YouTube** — rate-limited. Reduce `--concurrency`, raise the sleep jitter, or route through a residential proxy with `YT_PROXY`.
- **Live stream entries** — captions tier returns empty, audio download returns "live event" error. Filtered at scan time and marked `skipped_live`.

## Examples

```bash
# Full extraction of a scanned channel
bun ./Tools/extract-bulk.ts \
  ./harvest/anthropic-ai/manifest.json

# Test on first 5 videos
bun ./Tools/extract-bulk.ts \
  ./harvest/anthropic-ai/manifest.json --limit 5

# Force re-extract everything (e.g., after improving the captions parser)
bun ./Tools/extract-bulk.ts \
  ./harvest/anthropic-ai/manifest.json --force --concurrency 4

# Use base.en for speed (English-only, less accurate)
WHISPER_MODEL=Systran/faster-whisper-base.en bun \
  ./Tools/extract-bulk.ts \
  ./harvest/anthropic-ai/manifest.json
```
