import { randomUUID } from "node:crypto";
import { inferAttachmentMimeType } from "@rakazo/core";
import { resolveBotWorkspacePath } from "../../computers/screens/computer-support.js";
import { MODEL_CANNOT_SEE_MESSAGE } from "../../models/model-vision.prompt.js";
import type { LargeFileDrive } from "../../storage/large-file-drive.js";
import { largeFileIdFromLink } from "../../storage/large-file-drive.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";

/** Frames shown for one video: enough to follow it, few enough to stay cheap. */
const VIDEO_FRAMES = 8;
const FRAME_WIDTH = 1024;
const MEDIA_COMMAND_TIMEOUT_MS = 180_000;
type Probe = { duration: number; width?: number; height?: number };

async function runInComputer(
  ctx: RunContext,
  call: ToolCall,
  script: string,
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  const computer = await ctx.computer.get("tool", call.name);
  let stdout = "";
  let stderr = "";
  let code = -1;
  for await (const event of ctx.deps.sandbox.execute(
    computer,
    { argv: ["bash", "-c", script, "rakazo-media", ...args], timeoutMs: MEDIA_COMMAND_TIMEOUT_MS },
    ctx.context,
  )) {
    if (event.type === "stdout") stdout += event.data;
    else if (event.type === "stderr") stderr += event.data;
    else if (event.type === "exit") code = event.code;
  }
  return { stdout, stderr, code };
}

async function probe(ctx: RunContext, call: ToolCall, file: string): Promise<Probe | string> {
  const result = await runInComputer(
    ctx,
    call,
    'command -v ffprobe >/dev/null || { echo "ffmpeg is not installed on this computer" >&2; exit 127; }; ffprobe -v error -show_entries format=duration:stream=codec_type,width,height -of json -- "$1"',
    [file],
  );
  if (result.code !== 0) return result.stderr.trim().slice(0, 300) || "could not read this file";
  try {
    const parsed = JSON.parse(result.stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
    };
    const video = parsed.streams?.find((stream) => stream.codec_type === "video");
    return {
      duration: Number(parsed.format?.duration ?? 0),
      width: video?.width,
      height: video?.height,
    };
  } catch {
    return "could not read this file";
  }
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${rest}` : `${m}:${rest}`;
}

/** A video for a model that sees only images: evenly spaced frames with their times. */
export async function viewWorkspaceVideo(ctx: RunContext, call: ToolCall, filePath: string) {
  if (!ctx.computer.acceptsImages) return { error: MODEL_CANNOT_SEE_MESSAGE, path: filePath };
  const file = resolveBotWorkspacePath(ctx.computer.mode, ctx.bot.id, filePath);
  const info = await probe(ctx, call, file).catch(() => "could not read this file");
  if (typeof info === "string") return { error: info, path: filePath };
  const times = Array.from(
    { length: info.duration > 0 ? VIDEO_FRAMES : 1 },
    (_, i) => (info.duration * (i + 0.5)) / VIDEO_FRAMES,
  );
  const dir = `.rakazo-media/${randomUUID()}`;
  const stored = resolveBotWorkspacePath(ctx.computer.mode, ctx.bot.id, dir);
  const frames: Array<{ type: "image"; data: string; mimeType: string }> = [];
  try {
    const grab = await runInComputer(
      ctx,
      call,
      `mkdir -p "$2"; i=0; for t in $3; do i=$((i+1)); ffmpeg -v error -nostdin -ss "$t" -i "$1" -frames:v 1 -vf "scale='min(${FRAME_WIDTH},iw)':-2" -q:v 4 -y "$2/f$i.jpg" || exit 1; done`,
      [file, stored, times.map((t) => t.toFixed(2)).join(" ")],
    );
    if (grab.code !== 0)
      return { error: "frames could not be taken from this video", path: filePath };
    for (let i = 1; i <= times.length; i++) {
      const bytes = await ctx.deps.sandbox.readFile(
        await ctx.computer.get("tool", call.name),
        `${stored}/f${i}.jpg`,
        ctx.context,
      );
      frames.push({
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType: "image/jpeg",
      });
    }
  } finally {
    await runInComputer(ctx, call, 'rm -rf -- "$1"', [stored]).catch(() => undefined);
  }
  const details = {
    path: filePath,
    duration: clock(info.duration),
    ...(info.width ? { size: `${info.width}x${info.height}` } : {}),
    frames: times.map((t, i) => `frame ${i + 1} at ${clock(t)}`),
    more: "for a closer look at a moment, extract it with ffmpeg and read_file the image",
  };
  return {
    kind: "agent_tool_result",
    content: [{ type: "text", text: JSON.stringify(details) }, ...frames],
    details,
  };
}

const MEDIA_READER_MAX_BYTES = 300 * 1024 * 1024;
/** Files sent through the shared folder stream from it, so they may be far larger. */
const MEDIA_READER_LINK_MAX_BYTES = 2 * 1024 ** 3;
/** The reader may watch a long recording; it gives up on its own side after ten minutes. */
const MEDIA_READER_TIMEOUT_MS = 11 * 60_000;
const DEFAULT_MEDIA_QUESTION =
  "Describe what happens in this file, with times. Write out everything that is said, word for word.";

type MediaReader = { url: string; token: string };

/**
 * The operator's media reader, a service that watches video and listens to audio natively and
 * answers in text, set with MEDIA_READER_URL (and MEDIA_READER_TOKEN). Unset, video arrives as
 * frames and audio cannot be heard.
 */
export function mediaReaderFromEnv(env: NodeJS.ProcessEnv = process.env): MediaReader | undefined {
  const url = env.MEDIA_READER_URL?.trim();
  if (!url) return undefined;
  return { url: url.replace(/\/+$/, ""), token: env.MEDIA_READER_TOKEN?.trim() ?? "" };
}

/** Sends a workspace video or audio file to the media reader with the bot's question. */
export async function askMediaReader(
  ctx: RunContext,
  call: ToolCall,
  filePath: string,
  question: string,
  reader: MediaReader,
  fetchImpl: typeof fetch = fetch,
): Promise<{ answer: string } | { error: string }> {
  const file = resolveBotWorkspacePath(ctx.computer.mode, ctx.bot.id, filePath);
  let bytes: Uint8Array;
  try {
    bytes = await ctx.deps.sandbox.readFile(
      await ctx.computer.get("tool", call.name),
      file,
      ctx.context,
      { maxBytes: MEDIA_READER_MAX_BYTES },
    );
  } catch {
    return { error: "this file could not be read, or it is over 300 MB" };
  }
  const name = filePath.split("/").pop() || "media";
  return postToMediaReader(
    ctx,
    reader,
    name,
    question,
    new Blob([new Uint8Array(bytes)]),
    fetchImpl,
  );
}

async function postToMediaReader(
  ctx: RunContext,
  reader: MediaReader,
  name: string,
  question: string,
  body: Blob | ReadableStream<Uint8Array>,
  fetchImpl: typeof fetch,
  size?: number,
): Promise<{ answer: string } | { error: string }> {
  try {
    const response = await fetchImpl(`${reader.url}/read`, {
      method: "POST",
      headers: {
        ...(reader.token ? { authorization: `Bearer ${reader.token}` } : {}),
        "content-type": "application/octet-stream",
        ...(size === undefined ? {} : { "content-length": String(size) }),
        "x-file-name": encodeURIComponent(name),
        "x-question": encodeURIComponent(question || DEFAULT_MEDIA_QUESTION),
      },
      body,
      ...(body instanceof Blob ? {} : { duplex: "half" }),
      redirect: "error",
      signal: AbortSignal.any([ctx.context.signal, AbortSignal.timeout(MEDIA_READER_TIMEOUT_MS)]),
    } as RequestInit);
    const result = (await response.json().catch(() => ({}))) as { text?: unknown; error?: unknown };
    if (!response.ok || typeof result.text !== "string")
      return {
        error: `the media reader failed: ${typeof result.error === "string" ? result.error.slice(0, 300) : `HTTP ${response.status}`}`,
      };
    return { answer: result.text };
  } catch (error) {
    ctx.context.signal.throwIfAborted();
    const errorName = error instanceof Error ? error.name : "";
    return {
      error:
        errorName === "TimeoutError"
          ? "the media reader took too long"
          : "the media reader is unreachable",
    };
  }
}

/**
 * A video or audio file sent through the shared folder (too large for chat): the server streams it
 * from there to the media reader, so it never needs to fit on the bot's computer.
 */
export async function readLinkedMedia(
  ctx: RunContext,
  link: string,
  question: string,
  drive: Pick<LargeFileDrive, "download"> | undefined,
  reader = mediaReaderFromEnv(),
  fetchImpl: typeof fetch = fetch,
) {
  const fileId = largeFileIdFromLink(link);
  if (!fileId) return undefined;
  if (!reader || !drive)
    return {
      error: "files in the shared folder cannot be watched or heard on this server",
      path: link,
    };
  let file: Awaited<ReturnType<LargeFileDrive["download"]>>;
  try {
    file = await drive.download(fileId, ctx.context.signal);
  } catch {
    ctx.context.signal.throwIfAborted();
    return {
      error: "this file is not in the shared folder, or it could not be downloaded",
      path: link,
    };
  }
  const type = inferAttachmentMimeType(file.name);
  if (!type.startsWith("video/") && !type.startsWith("audio/")) {
    await file.body.cancel();
    return { error: "only video and audio files in the shared folder can be read", path: link };
  }
  if (file.size > MEDIA_READER_LINK_MAX_BYTES) {
    await file.body.cancel();
    return { error: "this file is over 2 GB, too large to watch", path: link };
  }
  const result = await postToMediaReader(
    ctx,
    reader,
    file.name,
    question,
    file.body,
    fetchImpl,
    file.size,
  );
  const key = type.startsWith("video/") ? "watched" : "heard";
  return "answer" in result
    ? { path: link, name: file.name, [key]: result.answer }
    : { error: result.error, path: link };
}

/** Audio is heard through the media reader; without one the model cannot listen. */
export async function listenWorkspaceAudio(
  ctx: RunContext,
  call: ToolCall,
  filePath: string,
  question: string,
  reader = mediaReaderFromEnv(),
) {
  if (!reader)
    return {
      error:
        "listening to audio is not set up on this server; transcribe it with a tool on the computer instead",
      path: filePath,
    };
  const result = await askMediaReader(ctx, call, filePath, question, reader);
  return "answer" in result
    ? { path: filePath, heard: result.answer }
    : { error: result.error, path: filePath };
}

/**
 * A video is watched through the media reader when there is one (sound and motion included), with
 * frames as well for a model that sees. Without a reader, or when it fails, only frames.
 */
export async function watchWorkspaceVideo(
  ctx: RunContext,
  call: ToolCall,
  filePath: string,
  question: string,
  reader = mediaReaderFromEnv(),
) {
  if (!reader) return viewWorkspaceVideo(ctx, call, filePath);
  const result = await askMediaReader(ctx, call, filePath, question, reader);
  if (!ctx.computer.acceptsImages)
    return "answer" in result
      ? { path: filePath, watched: result.answer }
      : { error: result.error, path: filePath };
  const frames = await viewWorkspaceVideo(ctx, call, filePath);
  const note = "answer" in result ? { watched: result.answer } : { readerError: result.error };
  if (!("kind" in frames)) return "answer" in result ? { path: filePath, ...note } : frames;
  const details = { ...frames.details, ...note };
  return {
    ...frames,
    content: [
      { type: "text" as const, text: JSON.stringify(details) },
      ...(frames.content ?? []).slice(1),
    ],
    details,
  };
}
