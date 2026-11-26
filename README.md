# transcribe-mcp

Give Claude a recording or a YouTube link and get the text back. A small MCP server for Apple Silicon Macs: one file, two tools. `transcribe_file` transcribes a local audio or video file with [parakeet-mlx](https://github.com/senstella/parakeet-mlx), on your machine. `youtube_transcript` returns a video's details, chapters and transcript, from YouTube's own captions, or from a local transcription when there are none.

## Install

Needs three programs:

```sh
uv tool install parakeet-mlx   # or: pipx install parakeet-mlx
brew install ffmpeg yt-dlp
```

**Claude Desktop:** download [transcribe-mcp.mcpb](https://github.com/benjaminmateev/transcribe-mcp/releases/latest/download/transcribe-mcp.mcpb) and double-click it.

**Claude Code:**

```sh
claude plugin marketplace add benjaminmateev/transcribe-mcp
claude plugin install transcribe@transcribe-mcp
```

The first local transcription downloads the parakeet model (about 2.5 GB), once.

## Tools

- `transcribe_file` `{path, timestamps?}`: returns the transcript and saves `<name>.txt` next to the file (never overwrites: it falls back to `<name>.transcript.txt`, then `<name>.transcript-2.txt`).
- `youtube_transcript` `{url, fallback_to_local?}`: English or German captions, manual first. With no captions and `fallback_to_local` on (the default), it downloads the audio to a temp folder, transcribes it and deletes it.

## Build

`index.js` is the source. `npm run build` bundles it into `dist/server.cjs`; `npm run pack` also makes the `.mcpb`.

MIT licence, see LICENSE.
