# Workflow: ScanChannel

Enumerate every video on a YouTube channel without burning YouTube Data API quota.

## Tool

`Tools/scan-channel.sh <channel-url|@handle> [output-dir]`

## How it works

1. Normalize input (`@handle` → `https://www.youtube.com/@handle/videos`).
2. Compute slug from input (`@anthropic-ai` → `anthropic-ai`).
3. Run `yt-dlp --flat-playlist --print '<json template>'` over the channel — emits one JSON line per video.
4. Sanitize literal `NA` → `null` (yt-dlp quirk for missing fields with `j` modifier).
5. Pipe to `jq -s` to wrap as JSON array with `extraction_state: "pending"`.
6. If `manifest.json` already exists, merge in place — preserves `extraction_state` for previously processed videos. Idempotent.
7. Fetch full channel metadata from the first video URL (one HTTP call) and write `channel.json`.

## Output

- `./harvest/<slug>/manifest.json` — array of `{id, title, duration, upload_date, url, extraction_state}`
- `./harvest/<slug>/channel.json` — `{channel, channel_id, channel_url, uploader, slug, scanned_at}`
- `./harvest/<slug>/scan.log` — yt-dlp stderr

## Cost

- ~3-5s per 1,000 videos (single HTTP call to YouTube)
- Zero YouTube Data API quota
- Scales to channels with 10,000+ videos

## Edge cases handled

- **`@handle` doesn't exist** → yt-dlp emits 404 to `scan.log`, `manifest.json.new` is `[]`, no merge happens.
- **Channel has no `/videos` tab** (e.g., `@simonw`) → yt-dlp errors; user must use the channel ID URL or pick a different handle.
- **Members-only / age-gated videos** → appear in manifest but extraction will fail later (handled by extract-bulk).
- **Re-scanning a channel** → merges with existing manifest. New videos get `pending`; old completed entries keep their state.

## Edge cases NOT handled

- Live streams currently in progress (no completed transcript exists). Listed but extraction will fail with `live event` error.
- Premieres scheduled for future dates. Same as above.
- Videos requiring authentication (private, members-only) — would need `--cookies` flag.

## Examples

```bash
# Scan by handle
./Tools/scan-channel.sh "@anthropic-ai"

# Scan by full URL
./Tools/scan-channel.sh "https://www.youtube.com/c/AndrejKarpathy"

# Custom output dir
./Tools/scan-channel.sh "@anthropic-ai" /tmp/test-scan/
```

## Inspecting results

```bash
SLUG=anthropic-ai
jq 'length' ./harvest/$SLUG/manifest.json                                   # total videos
jq '[.[] | .extraction_state] | group_by(.) | map({s:.[0], n:length})' \
  ./harvest/$SLUG/manifest.json                                              # state breakdown
jq '.[] | select(.duration > 3600) | {id, title, duration}' \
  ./harvest/$SLUG/manifest.json                                              # videos longer than 1hr
```
