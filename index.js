#!/usr/bin/env node
// Small transcription MCP: local audio/video via parakeet-mlx, YouTube captions via yt-dlp.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";

const INSTALL = {
  "parakeet-mlx": "uv tool install parakeet-mlx   (or: pipx install parakeet-mlx)",
  ffmpeg: "brew install ffmpeg",
  "yt-dlp": "brew install yt-dlp",
};
const MIN = 60 * 1000;
const AUDIO_EXT = new Set([".wav", ".mp3", ".m4a", ".flac", ".aiff", ".aif", ".ogg", ".opus"]);

// Claude Desktop starts servers with a minimal PATH, so look in the usual install spots first.
const BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", path.join(homedir(), ".local/bin"), path.join(homedir(), ".pyenv/shims")];
const findBin = (name) => {
  const dirs = [...BIN_DIRS, ...(process.env.PATH || "").split(path.delimiter).filter(Boolean)];
  for (const d of dirs) {
    const p = path.join(d, name);
    if (existsSync(p)) return p;
  }
  throw new Error(`${name} not found. Install it with: ${INSTALL[name]}`);
};

// argv arrays only, never a shell string. PATH is widened so tools that call each other (yt-dlp -> ffmpeg) find them.
const run = (name, args, timeout) =>
  new Promise((resolve, reject) => {
    const bin = findBin(name);
    if (name === "yt-dlp") args = ["--use-extractors", "youtube,youtubetab", ...args]; // never follow links off YouTube
    const PATH = [...BIN_DIRS, process.env.PATH || ""].join(path.delimiter);
    execFile(bin, args, { timeout, maxBuffer: 256 << 20, env: { ...process.env, PATH } }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout, stderr });
      const why = err.killed ? `timed out after ${Math.round(timeout / MIN)} min` : (stderr || err.message).trim().slice(-600);
      reject(new Error(`${name} failed: ${why}`));
    });
  });

// parakeet-mlx writes <input stem>.<ext> into outDir. timestamps -> json sentences as "[mm:ss] text".
const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const parakeet = async (audio, outDir, timestamps) => {
  const fmt = timestamps ? "json" : "txt";
  await run("parakeet-mlx", [
    "--output-format", fmt, "--output-dir", outDir, "--output-template", "{filename}",
    "--local-attention", "--chunk-duration", "120", "--overlap-duration", "15", audio,
  ], 90 * MIN);
  const out = path.join(outDir, `${path.parse(audio).name}.${fmt}`);
  const raw = await readFile(out, "utf8");
  if (!timestamps) return raw.trim();
  return JSON.parse(raw).sentences.map((s) => `[${mmss(s.start)}] ${s.text.trim()}`).join("\n");
};

// Transcribe any audio/video file; video and unusual containers go through ffmpeg to 16 kHz mono wav first.
const transcribePath = async (file, timestamps) => {
  const tmp = await mkdtemp(path.join(tmpdir(), "transcribe-"));
  try {
    let audio = file;
    if (!AUDIO_EXT.has(path.extname(file).toLowerCase())) {
      audio = path.join(tmp, "audio.wav");
      await run("ffmpeg", ["-nostdin", "-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", audio], 30 * MIN);
    }
    return await parakeet(audio, tmp, timestamps);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
};

// YouTube caption JSON3 -> paragraphs, a heading at each chapter start.
const textFromJson3 = (data, chapters) => {
  const marks = (chapters || []).map((c) => [Math.floor(c.start_time), c.title]).sort((a, b) => a[0] - b[0]);
  const out = [];
  let buf = [], last = -999;
  for (const e of data.events || []) {
    const t = (e.segs || []).map((s) => s.utf8 || "").join("").replace(/\n/g, " ").trim();
    if (!t) continue;
    const sec = Math.floor((e.tStartMs || 0) / 1000);
    while (marks.length && sec >= marks[0][0]) {
      if (buf.length) { out.push(buf.join(" ")); buf = []; }
      const [m, title] = marks.shift();
      out.push(`\n### [${mmss(m)}] ${title}\n`);
      last = sec;
    }
    if (sec - last >= 60 && buf.length && /[.?!]$/.test(buf[buf.length - 1])) { out.push(buf.join(" ")); buf = []; last = sec; }
    buf.push(t.replace(/\[(music|Music|Applause)\]/g, "").trim());
  }
  if (buf.length) out.push(buf.join(" "));
  return out.join("\n\n").replace(/ {2,}/g, " ").trim();
};

const checkYoutubeUrl = (raw) => {
  let u;
  try { u = new URL(raw); } catch { throw new Error("Not a valid URL: " + raw); }
  const h = u.hostname.toLowerCase();
  const ok = u.protocol === "https:";
  if (!ok || !(h === "youtu.be" || h === "youtube.com" || h.endsWith(".youtube.com")) || u.pathname.startsWith("/redirect")) throw new Error("Only https youtube.com and youtu.be video URLs are supported: " + raw);
  return u.toString();
};

const LANGS = ["en-orig", "en", "de-orig", "de"];
const youtubeTranscript = async (url, fallback) => {
  const tmp = await mkdtemp(path.join(tmpdir(), "transcribe-yt-"));
  try {
    // One track per request, original language first: asking for several at once hits YouTube's 429 on auto-translated tracks.
    let files = [];
    for (const langs of LANGS) {
      await run("yt-dlp", ["--no-playlist", "--skip-download", "--write-subs", "--write-auto-subs", "--sub-langs", langs,
        "--sub-format", "json3", "--write-info-json", "-o", path.join(tmp, "v"), url], 3 * MIN).catch((e) => {
        if (!existsSync(path.join(tmp, "v.info.json"))) throw e;
      });
      files = await readdir(tmp);
      if (files.some((f) => f.endsWith(".json3"))) break;
    }
    if (!existsSync(path.join(tmp, "v.info.json"))) throw new Error("yt-dlp returned no video info");
    const info = JSON.parse(await readFile(path.join(tmp, "v.info.json"), "utf8"));
    const subs = Object.fromEntries(files.filter((f) => f.endsWith(".json3")).map((f) => [f.split(".").at(-2), f]));
    const lang = LANGS.find((k) => subs[k]);
    const up = info.upload_date || "";
    const head = [
      `title: ${info.title}`, `channel: ${info.channel}`, `duration: ${info.duration_string}`,
      `upload_date: ${up.slice(0, 4)}-${up.slice(4, 6)}-${up.slice(6)}`, `url: ${info.webpage_url || url}`,
    ].join("\n");
    const desc = `\n\n## Description\n${(info.description || "").trim().slice(0, 3000)}`;
    if (lang) {
      const data = JSON.parse(await readFile(path.join(tmp, subs[lang]), "utf8"));
      return `${head}${desc}\n\n## Transcript (YouTube captions, ${lang})\n\n${textFromJson3(data, info.chapters)}`;
    }
    if (!fallback) return `${head}${desc}\n\nNO CAPTIONS: no English or German captions on this video. Call again with fallback_to_local true to transcribe the audio locally.`;
    await run("yt-dlp", ["--no-playlist", "-f", "bestaudio[ext=m4a]/bestaudio", "-o", path.join(tmp, "audio.%(ext)s"), url], 30 * MIN);
    const audio = (await readdir(tmp)).find((f) => f.startsWith("audio."));
    if (!audio) throw new Error("yt-dlp downloaded no audio");
    const text = await transcribePath(path.join(tmp, audio), false);
    return `${head}${desc}\n\n## Transcript (local, parakeet-mlx)\n\n${text}`;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
};

// Never overwrite: <stem>.txt, else <stem>.transcript.txt, <stem>.transcript-2.txt, ...
const saveNextTo = async (file, text) => {
  const { dir, name } = path.parse(file);
  for (let i = 0; ; i++) {
    const out = path.join(dir, i === 0 ? `${name}.txt` : i === 1 ? `${name}.transcript.txt` : `${name}.transcript-${i}.txt`);
    try { await writeFile(out, text, { flag: "wx" }); return out; }
    catch (e) { if (e.code !== "EEXIST") throw e; }
  }
};

const tool = (fn) => async (args) => {
  try { return { content: [{ type: "text", text: await fn(args) }] }; }
  catch (e) { return { isError: true, content: [{ type: "text", text: String(e.message || e) }] }; }
};

const server = new McpServer({ name: "transcribe-mcp", version: "0.1.0" });

server.registerTool("transcribe_file", {
  description: "Transcribe a local audio or video file on this Mac (parakeet-mlx). Returns the text and writes <name>.txt next to the file. Long files take minutes; the first run downloads the model. timestamps: prefix each sentence with [mm:ss].",
  inputSchema: {
    path: z.string().min(1).max(4096),
    timestamps: z.boolean().default(false),
  },
}, tool(async (a) => {
  const file = path.resolve(a.path.replace(/^~(?=$|\/)/, homedir()));
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error("File not found: " + file);
  const text = await transcribePath(file, a.timestamps);
  const out = await saveNextTo(file, text + "\n");
  return `${text}\n\n(saved to ${out})`;
}));

server.registerTool("youtube_transcript", {
  description: "Get a YouTube video's title, channel, duration, upload date, description, chapters and transcript. Uses YouTube's own captions (manual first, then automatic; English or German). Without captions and with fallback_to_local, downloads the audio and transcribes it locally.",
  inputSchema: {
    url: z.string().min(1).max(500),
    fallback_to_local: z.boolean().default(true),
  },
}, tool((a) => youtubeTranscript(checkYoutubeUrl(a.url), a.fallback_to_local)));

server.connect(new StdioServerTransport());
