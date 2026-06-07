# Workflow: WriteNotes

Render extracted transcripts as Markdown notes with YAML frontmatter, ready for any
markdown knowledge base (Obsidian, a static-site generator, or a local search index).

## Tool

`bun Tools/write-vault.ts <channel-dir> [--vault /custom/path]`

Default output: `./transcripts`. Override with `OBSIDIAN_VAULT` (or `OUTPUT_DIR`) env var or `--vault`.

## Output layout

```
./transcripts/transcripts/
├── anthropic-ai/
│   ├── 2026-02-05--introducing-claude-opus-4-6--dPn3GBI8lII.md
│   ├── 2026-04-02--when-ais-act-emotional--D4XTefP3Lsc.md
│   └── 2026-04-07--an-initiative-to-secure-the-world-s-software-project-glasswing--INGOC6-LLv0.md
├── andrejkarpathy/
│   └── ...
└── krishnamurti-foundation/
    └── ...
```

Filename pattern: `YYYY-MM-DD--<title-slug>--<videoId>.md` — sortable by date, unique by 11-char videoId.

## Frontmatter schema

```yaml
---
type: youtube-transcript
videoId: dPn3GBI8lII
title: "Introducing Claude Opus 4.6"
channel: "Anthropic"
channelSlug: anthropic-ai
url: https://www.youtube.com/watch?v=dPn3GBI8lII
uploadDate: 2026-02-05
duration: 40
source: whisper-gpu                          # captions | whisper-gpu | whisper-local
model: "Systran/faster-whisper-large-v3"     # only present when source != captions
wordCount: 8
ingestedAt: 2026-05-04T16:37:35.765Z
tags: [youtube, transcript, anthropic-ai]
---
```

## Body structure

```markdown
# <Title>

**Channel:** ...   **Date:** ...   **Duration:** ... min
**Source:** ...   **URL:** ...

---

## Transcript

<paragraph>

<paragraph>

...
```

Body breaks every ~5 sentences for readability without sacrificing search.

## Idempotency

- File is **not rewritten** if its current `wordCount:` frontmatter matches the cache's `word_count`. This prevents thrashing and respects manual edits to the file body.
- To force overwrite: delete the file or change `wordCount` in cache.
- Channel-level re-runs are safe.

## Indexing the output

The output is plain Markdown with YAML frontmatter, so it drops into any markdown
tool with zero extra plumbing:

- **Obsidian** — point the output dir at a vault folder; notes are immediately browsable and searchable. Frontmatter works with Dataview.
- **Static-site generators** (Hugo, Eleventy, Astro) — the frontmatter maps to page metadata.
- **Local search** — index the folder with any full-text or vector search tool (for example ripgrep, or an embeddings-based search index).

Because every note carries `videoId`, `channel`, `uploadDate`, `source`, and `wordCount`,
you can filter and group without re-parsing the transcripts.

## Querying the corpus

Once indexed, transcripts are queryable by:

- **Topic** — full-text or semantic search over the note body
- **Channel** — filter on the `channelSlug` frontmatter or the `tags` array
- **Date range** — via the `uploadDate:` frontmatter (Obsidian Dataview supports this)
- **Source quality** — filter `source: captions` (literal speech) vs `source: whisper-gpu` (model-transcribed; may have minor errors)
- **Length** — `wordCount: > 5000` for deep dives

## Examples

```bash
# Single channel
bun ./Tools/write-vault.ts ./harvest/anthropic-ai/

# Custom output location
OBSIDIAN_VAULT=/mnt/research-vault bun ./Tools/write-vault.ts ./harvest/anthropic-ai/

# Write many channels in a loop
for slug in anthropic-ai andrejkarpathy krishnamurti-foundation; do
  bun ./Tools/write-vault.ts ./harvest/$slug/
done
```
