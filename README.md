# yt-channel-harvester

Bulk-harvest the transcript of every video on a YouTube channel and write each one to a
clean Markdown note. Built for people who want to turn a whole channel into a searchable,
greppable knowledge base instead of scrubbing through videos one at a time.

It scans the channel with `yt-dlp` (no YouTube Data API key, no quota), pulls a transcript
for each video using the cheapest source that works, and renders one Markdown file per video
with YAML frontmatter. The pipeline is idempotent and resumable: interrupt it any time and
re-run to pick up where it left off.

## Why it exists

- **No YouTube Data API quota burn.** The official API caps you at 10,000 units/day and a
  full channel scan costs 100+ units per page. `yt-dlp` uses none of that quota.
- **Captions-first saves about 95% of compute.** Most channels already have auto-captions.
  The expensive Whisper path only runs for the videos that don't.
- **Resumable and idempotent.** Every step writes to a manifest and a per-video cache.
  Re-running skips completed videos. Safe to Ctrl-C and resume.
- **Markdown-native output.** One note per video with frontmatter, ready for Obsidian, a
  static-site generator, or any full-text or vector search index. No special database.

## Quick start

```bash
# 1. Install the runtime dependencies (see "Dependencies" below)
#    Required: bun, yt-dlp, ffmpeg, jq, curl

# 2. Clone and enter the repo
git clone <your-fork-url> yt-channel-harvester
cd yt-channel-harvester

# 3. (Optional) copy the env template and edit it. The tool runs fine with no config.
cp .env.example .env

# 4. Run the whole pipeline for a channel (scan -> extract -> write notes)
./Tools/run-pipeline.sh "@channelname"

# Output:
#   ./harvest/<slug>/manifest.json     video catalog + extraction state
#   ./harvest/<slug>/.cache/<id>.json  raw transcript per video (resumable cache)
#   ./transcripts/<slug>/<date>--<title>--<id>.md   the Markdown notes
```

Run the stages separately for more control:

```bash
# Enumerate every video on the channel (writes manifest.json)
./Tools/scan-channel.sh "@channelname"

# Pull transcripts (resumable; default concurrency 3). Try a few first with --limit.
bun ./Tools/extract-bulk.ts ./harvest/<slug>/manifest.json --limit 5

# Render Markdown notes from the cache
bun ./Tools/write-vault.ts ./harvest/<slug>/
```

`<slug>` is derived from the channel handle, so `@anthropic-ai` becomes `anthropic-ai`.

## How it works: the three-tier cost ladder

For every video, the extractor walks down a ladder and stops at the first tier that yields
a usable transcript. Each rung is more expensive than the last, so most videos never leave
the top rung.

### Tier 1: captions (free, about 1 second per video)

`yt-dlp --write-auto-subs` fetches human or auto-generated captions and parses the VTT into
clean text (headers, cue numbers, timestamps, and duplicate rolling-caption lines stripped).
If the caption text is under 20 words it is treated as noise (music-only or silent video)
and the extractor falls through to Tier 2.

### Tier 2: GPU Whisper (only when captions are missing)

When a video has no usable captions, the extractor downloads 16 kHz mono audio and POSTs it
to an OpenAI-compatible faster-whisper server (`Systran/faster-whisper-large-v3` by default).
A GPU-backed server transcribes roughly at 0.5x realtime after warmup: a one-hour podcast in
about two minutes.

You point the tool at your own server with `WHISPER_GPU_URL`. The simplest way to get one
running locally is a containerized faster-whisper server. [Speaches](https://speaches.ai)
(formerly faster-whisper-server) is a good OpenAI-compatible option:

```bash
# GPU
docker run --rm -d --gpus all -p 27182:8000 \
  ghcr.io/speaches-ai/speaches:latest-cuda

# CPU only (slower, no GPU needed)
docker run --rm -d -p 27182:8000 \
  ghcr.io/speaches-ai/speaches:latest-cpu

# then set WHISPER_GPU_URL=http://localhost:27182
```

Any server that speaks the OpenAI `/v1/audio/transcriptions` API and exposes a `/health`
endpoint will work, so you are not tied to a specific image.

### Tier 3: local CPU Whisper (fallback when no server is reachable)

If the Whisper server's `/health` check fails, the extractor falls back to the
[`openai-whisper`](https://github.com/openai/whisper) CLI on the local CPU
(`pip install -U openai-whisper`). This is slow (about 1x realtime) and exists only to keep
the pipeline moving when no GPU server is available. Override the model with
`LOCAL_WHISPER_MODEL` (default `base.en`).

### Optional Tier 4: Google Gemini Files API (off by default)

A break-glass tier that transcribes audio through the Gemini Files API, used only when both
Whisper tiers fail. Disabled unless you set `ENABLE_GEMINI_TIER4=1`. It supports rotating
across multiple API keys to stack free-tier quota. Only use keys from accounts that already
exist for separate, legitimate purposes; creating extra accounts to multiply quota violates
Google's terms of service.

## Output format

One Markdown file per video, named `YYYY-MM-DD--<title-slug>--<videoId>.md` so it sorts by
date and stays unique by the eleven-character video id:

```yaml
---
type: youtube-transcript
videoId: dPn3GBI8lII
title: "Introducing the thing"
channel: "Example Channel"
channelSlug: example-channel
url: https://www.youtube.com/watch?v=dPn3GBI8lII
uploadDate: 2026-02-05
duration: 2400
source: whisper-gpu                          # captions | whisper-gpu | whisper-local | gemini
model: "Systran/faster-whisper-large-v3"     # present only when source is not captions
wordCount: 4200
ingestedAt: 2026-02-05T16:37:35.765Z
tags: [youtube, transcript, example-channel]
---
```

The body carries a short header block and the transcript itself, broken into paragraphs for
readability without sacrificing search.

## Configuration

Every variable is optional. Copy `.env.example` to `.env` and uncomment what you need, or
set them in the shell. Tools auto-load a repo-local `.env` (override the path with
`DOTENV_PATH`).

| Variable | Default | Purpose |
|---|---|---|
| `WHISPER_GPU_URL` | `http://localhost:27182` | Whisper server endpoint. Set empty to skip Tier 2 entirely. |
| `WHISPER_MODEL` | `Systran/faster-whisper-large-v3` | Server model id. Use `Systran/faster-whisper-base.en` for ~10x speedup on English. |
| `WHISPER_TIMEOUT` | `180` | Per-video timeout floor in seconds. Effective timeout = max(floor, duration * 2.5). |
| `LOCAL_WHISPER_MODEL` | `base.en` | Model for the Tier 3 CPU fallback. |
| `OUTPUT_BASE` | `./harvest` | Where scan/extract state (manifest + cache) is written. |
| `OBSIDIAN_VAULT` / `OUTPUT_DIR` | `./transcripts` | Where the Markdown notes land. `OBSIDIAN_VAULT` wins if both are set. |
| `MAX_DURATION_S` | `14400` (4h) | Skip videos longer than this (marked `skipped_too_long`). |
| `MAX_ATTEMPTS` | `3` | Stop retrying a permanently-failing video after this many attempts. |
| `YT_SLEEP_MIN_MS` / `YT_SLEEP_MAX_MS` | `800` / `2400` | Anti-rate-limit jitter between YouTube requests. |
| `YT_PROXY` | (none) | Route `yt-dlp` through a residential proxy (`http://user:pass@host:port/`) if your IP gets bot-checked. |
| `YT_COOKIES` | (none) | Path to a Netscape-format `cookies.txt` for members-only or age-gated videos. |
| `ENABLE_GEMINI_TIER4` | `0` | Set to `1` to enable the optional Gemini fallback tier. |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Gemini model for Tier 4. |
| `GEMINI_API_KEY` (and `GEMINI_API_KEY_*`) | (none) | Gemini API key(s) for Tier 4. |

## Robustness

The extractor ships with the protections you actually need at channel scale:

- **Bot-check detection.** YouTube serves a "sign in to confirm you're not a bot" audio
  interstitial to flagged IPs, and Whisper will happily transcribe it. The tool rejects
  transcripts that match known bot-check phrases (and flags suspiciously empty long videos)
  rather than stamping garbage as complete.
- **Live-stream filtering at scan time.** In-progress and upcoming streams are skipped before
  any download, so they cost zero bandwidth.
- **Hard duration cap** via `MAX_DURATION_S` to avoid bandwidth bombs.
- **Error classification** (`transient` / `permanent` / `rate_limit` / `bot_check` / `unknown`)
  with an attempt budget so permanent failures stop retrying.
- **Periodic GPU re-probe** so the pipeline recovers if the Whisper server goes down and back
  up mid-batch.
- **Atomic writes** for both the manifest and the Markdown notes (write-temp-then-rename), so
  an interrupted run never leaves a half-written file for a watcher to pick up.
- **Disk pre-flight** that refuses to start when `/tmp` is nearly full.

If you see three or more `bot_check` errors in a run, set `YT_PROXY` to a residential proxy
or provide `YT_COOKIES`, and lower `--concurrency`.

## Dependencies

Runtime tools (must be on `PATH`):

- [Bun](https://bun.sh) >= 1.3 (runs the TypeScript tools directly)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) >= 2026.03 (channel enumeration, captions, audio)
- [ffmpeg](https://ffmpeg.org) (audio extraction and resampling)
- `jq` (manifest assembly and merging)
- `curl` (Whisper and Gemini HTTP calls)

Optional:

- An OpenAI-compatible faster-whisper server for Tier 2 (for example
  [Speaches](https://github.com/speaches-ai/speaches), which wraps
  [SYSTRAN/faster-whisper](https://github.com/SYSTRAN/faster-whisper))
- [`openai-whisper`](https://github.com/openai/whisper) for the Tier 3 CPU fallback
- A [Google Gemini](https://ai.google.dev) API key for the optional Tier 4

Keep `yt-dlp` current. YouTube actively breaks scrapers, and a stale binary can silently
return empty captions or bot-check audio. The scanner warns when your `yt-dlp` is over 30
days old.

## Repository layout

```
yt-channel-harvester/
├── README.md
├── LICENSE
├── .env.example
├── .gitignore
├── Tools/
│   ├── scan-channel.sh      enumerate every video on a channel -> manifest.json
│   ├── extract-bulk.ts      walk the cost ladder, pull a transcript per video
│   ├── whisper-gpu.sh       standalone helper: POST one audio file to a Whisper server
│   ├── write-vault.ts       render the transcript cache as Markdown notes
│   ├── gemini-keyring.ts    optional multi-key rotator for the Gemini tier
│   └── run-pipeline.sh      scan -> extract -> write in one command
└── Workflows/
    ├── ScanChannel.md       channel enumeration details and edge cases
    ├── BulkExtract.md       the tier strategy, retries, and failure modes
    └── WriteNotes.md        the note layout, frontmatter schema, and indexing
```

## Attribution

This tool stands on excellent open-source work:

- [yt-dlp](https://github.com/yt-dlp/yt-dlp) for quota-free channel enumeration and downloads
- [SYSTRAN/faster-whisper](https://github.com/SYSTRAN/faster-whisper) and the
  `Systran/faster-whisper-large-v3` model for fast GPU transcription
- [OpenAI Whisper](https://github.com/openai/whisper) for the local CPU fallback
- [ffmpeg](https://ffmpeg.org) for audio extraction and resampling
- [jq](https://jqlang.github.io/jq/) for JSON wrangling
- [Bun](https://bun.sh) as the TypeScript runtime
- the optional [Google Gemini](https://ai.google.dev) Files API for the break-glass tier

## Built with Claude Code

This project was designed and implemented with [Claude Code](https://www.anthropic.com/claude-code)
as a pair-programming partner: the tiered fallback design, the bot-check and robustness
hardening, and this documentation were all developed in that workflow. The author reviewed
and validated the result.

## License

MIT. See [LICENSE](LICENSE).
