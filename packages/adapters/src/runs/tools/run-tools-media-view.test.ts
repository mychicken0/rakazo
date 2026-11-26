import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listenWorkspaceAudio,
  mediaReaderFromEnv,
  readLinkedMedia,
  viewWorkspaceVideo,
  watchWorkspaceVideo,
} from "./run-tools-media-view.js";

type Exec = { argv: string[] };

function ctx(options: { probe?: string; acceptsImages?: boolean }) {
  const scripts: string[] = [];
  const execute = vi.fn(async function* (_computer: unknown, request: Exec) {
    const script = request.argv[2]!;
    scripts.push(script);
    if (script.includes("ffprobe")) {
      yield { type: "stdout", data: options.probe ?? "" };
      yield { type: "exit", code: options.probe ? 0 : 1 };
      return;
    }
    yield { type: "exit", code: 0 };
  });
  const readFile = vi.fn(async (_c: unknown, path: string) =>
    new TextEncoder().encode(`bytes of ${path}`),
  );
  return {
    scripts,
    readFile,
    ctx: {
      deps: { sandbox: { execute, readFile } },
      bot: { id: "bot-1" },
      run: { userId: "user-1" },
      context: { spaceId: "space-1", signal: new AbortController().signal },
      computer: {
        mode: "shared",
        acceptsImages: options.acceptsImages ?? true,
        get: vi.fn(async () => ({ id: "c1" })),
      },
    } as never,
  };
}
const call = { name: "read_file", args: {}, executionId: "e1" } as never;
const videoProbe = JSON.stringify({
  format: { duration: "100.0" },
  streams: [{ codec_type: "video", width: 1920, height: 1080 }, { codec_type: "audio" }],
});

describe("read_file on video", () => {
  it("shows eight frames with their times", async () => {
    const { ctx: runCtx, scripts } = ctx({ probe: videoProbe });
    const result = (await viewWorkspaceVideo(runCtx, call, "clip.mp4")) as {
      content: Array<{ type: string; text?: string; mimeType?: string }>;
    };
    const text = JSON.parse(result.content[0]!.text!);
    expect(text).toMatchObject({ duration: "1:40", size: "1920x1080" });
    expect(text.frames).toHaveLength(8);
    expect(text.frames[0]).toBe("frame 1 at 0:06");
    expect(result.content.filter((item) => item.type === "image")).toHaveLength(8);
    // The temporary frames are removed afterwards.
    expect(scripts.filter((script) => script.startsWith("rm -rf"))).toHaveLength(1);
  });

  it("tells a model that cannot see", async () => {
    const result = await viewWorkspaceVideo(ctx({ acceptsImages: false }).ctx, call, "clip.mp4");
    expect(result).toMatchObject({ error: expect.stringContaining("cannot see") });
  });

  it("reports a file ffprobe cannot read", async () => {
    const result = await viewWorkspaceVideo(ctx({}).ctx, call, "broken.mp4");
    expect(result).toMatchObject({ error: expect.any(String), path: "broken.mp4" });
  });
});

describe("media reader", () => {
  const reader = { url: "http://reader.test", token: "t0k" };
  afterEach(() => vi.unstubAllGlobals());
  const answer = (body: unknown, status = 200) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it("is configured only with a URL", () => {
    expect(mediaReaderFromEnv({})).toBeUndefined();
    expect(
      mediaReaderFromEnv({ MEDIA_READER_URL: "http://r.test/", MEDIA_READER_TOKEN: "x" }),
    ).toEqual({ url: "http://r.test", token: "x" });
  });

  it("sends the audio file with the question and returns what it heard", async () => {
    const fetchMock = answer({ text: "the secret word is banana" });
    vi.stubGlobal("fetch", fetchMock);
    const { ctx: runCtx } = ctx({});
    const result = await listenWorkspaceAudio(
      runCtx,
      call,
      "notes/voice.wav",
      "what is said?",
      reader,
    );
    expect(result).toEqual({ path: "notes/voice.wav", heard: "the secret word is banana" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://reader.test/read");
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer t0k");
    expect(decodeURIComponent(headers["x-question"]!)).toBe("what is said?");
    expect(decodeURIComponent(headers["x-file-name"]!)).toBe("voice.wav");
  });

  it("says audio cannot be heard without a reader", async () => {
    const result = await listenWorkspaceAudio(ctx({}).ctx, call, "a.mp3", "", undefined);
    expect(result).toMatchObject({ error: expect.stringContaining("not set up") });
  });

  it("reports a reader failure to the bot", async () => {
    vi.stubGlobal("fetch", answer({ error: "busy" }, 503));
    const result = await listenWorkspaceAudio(ctx({}).ctx, call, "a.mp3", "", reader);
    expect(result).toMatchObject({ error: "the media reader failed: busy" });
  });

  it("adds what the reader watched to the video frames", async () => {
    vi.stubGlobal("fetch", answer({ text: "a ball bounces at 0:03" }));
    const { ctx: runCtx } = ctx({ probe: videoProbe });
    const result = (await watchWorkspaceVideo(runCtx, call, "clip.mp4", "", reader)) as {
      content: Array<{ type: string; text?: string }>;
    };
    expect(JSON.parse(result.content[0]!.text!)).toMatchObject({
      watched: "a ball bounces at 0:03",
      duration: "1:40",
    });
    expect(result.content.filter((item) => item.type === "image")).toHaveLength(8);
  });

  it("gives a model that cannot see only the reader's answer", async () => {
    vi.stubGlobal("fetch", answer({ text: "people talk about lunch" }));
    const runCtx = ctx({ acceptsImages: false, probe: videoProbe }).ctx;
    expect(await watchWorkspaceVideo(runCtx, call, "clip.mp4", "", reader)).toEqual({
      path: "clip.mp4",
      watched: "people talk about lunch",
    });
  });
});

describe("media in the shared folder", () => {
  const reader = { url: "http://reader.test", token: "t0k" };
  const link = "https://drive.google.com/file/d/16DVJNUJKXTHV8Oabcdef/view?usp=drivesdk";
  const drive = (name: string, size = 10) => ({
    download: vi.fn(async () => ({
      id: "16DVJNUJKXTHV8Oabcdef",
      name,
      size,
      link,
      body: new Blob(["video bytes"]).stream(),
    })),
  });

  it("ignores paths that are not shared-folder links", async () => {
    expect(
      await readLinkedMedia(ctx({}).ctx, "clip.mp4", "", drive("a.mp4"), reader),
    ).toBeUndefined();
  });

  it("streams a linked video from the folder to the reader", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: "a car drives by" })));
    const shared = drive("2026-11-20 23-15-25.mp4");
    const result = await readLinkedMedia(
      ctx({}).ctx,
      link,
      "what happens?",
      shared,
      reader,
      fetchMock,
    );
    expect(result).toEqual({
      path: link,
      name: "2026-11-20 23-15-25.mp4",
      watched: "a car drives by",
    });
    expect(shared.download).toHaveBeenCalledWith("16DVJNUJKXTHV8Oabcdef", expect.anything());
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)["content-length"]).toBe("10");
  });

  it("refuses files that are not video or audio", async () => {
    const result = await readLinkedMedia(ctx({}).ctx, link, "", drive("report.pdf"), reader);
    expect(result).toMatchObject({ error: expect.stringContaining("only video and audio") });
  });

  it("says so when the server has no reader or folder", async () => {
    const result = await readLinkedMedia(ctx({}).ctx, link, "", undefined, reader);
    expect(result).toMatchObject({ error: expect.stringContaining("cannot be watched") });
  });
});
