import path from "node:path";
import type { ComputerFile } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError, SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import {
  ATTACHMENT_MAX_BYTES,
  isAttachmentImageMimeType,
  ProductItemSchema,
  ProductsInputSchema,
} from "@rakazo/contracts";
import {
  attachmentExtensionForMimeType,
  cloudAgentHttpsUrl,
  containsSecret,
  flatProductText,
  inferAttachmentMimeType,
  isBackgroundRunTrigger,
  messageBlockForArtifact,
  productTextLines,
  redactSecrets,
  selectableMessageText,
  stripDirectionalControls,
} from "@rakazo/core";
import { messageReplyPreview } from "@rakazo/core/message-quote";
import type { Artifact, Prisma } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import {
  resolveDuplicateEffectGate,
  uncertainEffectResult,
} from "../../approvals/approval-effect.js";
import { resolveBotWorkspacePath } from "../../computers/screens/computer-support.js";
import {
  generateMediaFromTool,
  MEDIA_JOB_KIND,
  MEDIA_UNAVAILABLE,
  VIDEO_JOB_UNAVAILABLE,
} from "../../media/media-generation-tools.js";
import type { MediaSource, ResolvedMediaSource } from "../../media/media-sources.js";
import { mediaVideoProviderForSource, readMediaJobSource } from "../../media/media-sources.js";
import { hostedMediaPrice } from "../../media/media-usage.js";
import { mediaDelivery, scheduleMediaPoll } from "../../media/media-video-poll.js";
import { MODEL_CANNOT_SEE_MESSAGE } from "../../models/model-vision.prompt.js";
import { largeFileDriveFromEnv } from "../../storage/large-file-drive.js";
import { attachWorkspaceFileToThread } from "../../storage/thread-artifacts.js";
import type { RunWorkspace } from "../../tools/workspace-file-tools.js";
import {
  listFilesFromTool,
  readFileFromTool,
  renderPlotFromTool,
} from "../../tools/workspace-file-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import { conversationGroupId } from "../assembly/run-context.js";
import {
  persistMessageInTransaction,
  publishMessage,
  runLeaseFor,
} from "../assembly/run-messages.js";
import { textContentArg } from "../turn/tool-text.js";
import { readStoppedRunFile } from "./run-stopped-file.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import { captureBotScreen, recordComputerAction } from "./run-tools-computer.js";
import {
  listenWorkspaceAudio,
  readLinkedMedia,
  watchWorkspaceVideo,
} from "./run-tools-media-view.js";

/** The shared folder large chat files go to; the server reads from it, so no origin. */
const sharedFolder = largeFileDriveFromEnv(process.env, "");

export type AttachmentBlock = Extract<MessageBlock, { kind: "image" | "file" }>;

/** Rolls back the attachment when another attempt took ownership of its result. */
class AttachmentEffectChangedError extends Error {}

function runWorkspace(ctx: RunContext, call: ToolCall): RunWorkspace {
  return {
    botId: ctx.bot.id,
    computerMode: ctx.computer.mode,
    computer: () => ctx.computer.get("tool", call.name),
    markDirty: () => ctx.computer.checkpoint.markDirty(),
    context: ctx.context,
    runSecrets: ctx.secrets,
    groupId: conversationGroupId(ctx) ?? undefined,
  };
}

async function artifactGroupId(ctx: RunContext): Promise<string | undefined> {
  const threadId = ctx.source.conversationThreadId;
  if (!threadId || threadId === ctx.thread.id) return ctx.thread.groupId ?? undefined;
  const conversation = await ctx.deps.prisma.thread.findFirst({
    where: { id: threadId, spaceId: ctx.run.spaceId },
    select: { groupId: true },
  });
  return conversation?.groupId ?? undefined;
}

/**
 * A video checked by its job id keeps the source that made it, even if the run's has changed;
 * null when the job's saved request is unreadable, so no source is guessed for it.
 */
type SettledMediaJob = { status: "completed"; artifactId: string } | { status: "failed" };

async function savedJobSource(
  ctx: RunContext,
  jobId: unknown,
): Promise<MediaSource | { settled: SettledMediaJob } | null | undefined> {
  if (typeof jobId !== "string") return undefined;
  const { run } = ctx;
  const job = await ctx.deps.prisma.externalEffect.findFirst({
    where: {
      id: jobId,
      kind: MEDIA_JOB_KIND,
      spaceId: run.spaceId,
      run: { userId: run.userId, botId: run.botId, threadId: run.threadId },
    },
    select: { id: true, request: true, status: true, result: true },
  });
  if (!job) return undefined;
  // A settled job needs no provider, so it still answers after its connection is removed.
  const artifactId = settledArtifactId(job.result);
  if (job.status === "media_completed" && artifactId)
    return { settled: { status: "completed", artifactId } };
  if (job.status === "media_failed") return { settled: { status: "failed" } };
  const record = readMediaJobSource(job);
  if (!record) return null;
  const deps = { ...ctx.deps, mediaGeneration: ctx.providers.mediaGeneration };
  return async () => {
    const provider = await mediaVideoProviderForSource(deps, run.userId, record);
    return provider && { record, provider };
  };
}

function settledArtifactId(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || !("artifactId" in result)) return undefined;
  return typeof result.artifactId === "string" ? result.artifactId : undefined;
}

/** Generate an image or video, or with recoverOnly, only resume a job an earlier attempt started. */
export async function callMediaTool(ctx: RunContext, call: ToolCall, recoverOnly = false) {
  const { deps, run, thread, context } = ctx;
  const { name, args, executionId, applied } = call;
  if (
    (name !== "generate_image" && name !== "generate_video") ||
    isBackgroundRunTrigger(run.trigger) ||
    !deps.artifacts
  )
    return { error: MEDIA_UNAVAILABLE };
  // Only a well-formed video check reads its saved job; anything else gets the tool's own refusal.
  const saved =
    name === "generate_video" && args.prompt === undefined
      ? await savedJobSource(ctx, args.jobId)
      : undefined;
  if (saved === null) return { error: VIDEO_JOB_UNAVAILABLE };
  if (saved && "settled" in saved) return saved.settled;
  let source: ResolvedMediaSource | undefined;
  try {
    source = await (
      saved ?? (name === "generate_image" ? ctx.providers.media.image : ctx.providers.media.video)
    )?.();
  } catch (error) {
    if (!(error instanceof SecretStoreUnavailableError)) throw error;
    getLogger().warn("media.connection_secret_unavailable", { "run.id": run.id, error });
  }
  if (!source) return { error: MEDIA_UNAVAILABLE };
  const mediaGeneration = source.provider;
  const result = await generateMediaFromTool({
    name,
    args,
    executionId: applied?.effect.id ?? executionId,
    recoverOnly,
    provider: mediaGeneration,
    source: source.record,
    prisma: deps.prisma,
    context,
    run,
    threadGeneration: thread.historyCompactionGeneration,
    price: hostedMediaPrice(deps.prisma, source, run.spaceId),
    ...mediaDelivery({ ...deps, artifacts: deps.artifacts }, run, {
      providerId: mediaGeneration.id,
      groupId: await artifactGroupId(ctx),
      operationId: executionId,
    }),
  });
  // The bot gets its own copy too, so it can edit, convert or reuse what it made.
  if (result && "artifactId" in result && result.artifactId && result.status === "completed") {
    const path = await copyGeneratedMedia(ctx, call, result.artifactId);
    if (path) return { ...result, path };
  }
  // The run may end before the video does, so a background poll posts it when it is ready.
  if (
    result &&
    "jobId" in result &&
    result.jobId &&
    "status" in result &&
    (result.status === "queued" || result.status === "running")
  )
    await scheduleMediaPoll(deps.jobs, result.jobId);
  return result;
}

async function generateMedia(ctx: RunContext, call: ToolCall) {
  return call.finish(await callMediaTool(ctx, call));
}

/**
 * A URL part as written and after each round of percent-decoding (repeated, up to a few rounds).
 * A malformed escape stays as written without stopping the valid ones around it.
 */
function percentDecodings(value: string): string[] {
  const forms = [value];
  for (let round = 0; round < 3; round++) {
    const next = forms[forms.length - 1]!.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        );
      }
    });
    if (next === forms[forms.length - 1]) break;
    forms.push(next);
  }
  return forms;
}

const MAX_PRODUCT_URL_LENGTH = 2_048;
const INVISIBLE_TEXT = /^[\s\p{Default_Ignorable_Code_Point}]*$/u;

/** Workspace files, attachments, plots and generated media. */
export const fileTools: ToolHandlers = {
  async list_files(ctx, call) {
    const { deps } = ctx;
    const { args } = call;
    const workspace = runWorkspace(ctx, call);
    return listFilesFromTool(deps.sandbox, workspace, args);
  },
  async read_file(ctx, call) {
    const { deps } = ctx;
    const { args } = call;
    const mediaPath = String(args.path ?? "");
    const question = typeof args.question === "string" ? args.question.trim() : "";
    // A file too large for chat arrives as a shared-folder link; video and audio stream from there.
    const linked = await readLinkedMedia(ctx, mediaPath, question, sharedFolder);
    if (linked) return linked;
    const mediaType = inferAttachmentMimeType(mediaPath);
    if (isAttachmentImageMimeType(mediaType)) return viewWorkspaceImage(ctx, call, mediaPath);
    // The runtime gives models text and images only, so video and audio go to the media reader,
    // and a video also arrives as frames.
    if (mediaType.startsWith("video/")) return watchWorkspaceVideo(ctx, call, mediaPath, question);
    if (mediaType.startsWith("audio/")) return listenWorkspaceAudio(ctx, call, mediaPath, question);
    const workspace = runWorkspace(ctx, call);
    return readFileFromTool(
      deps.sandbox,
      workspace,
      args,
      (path, maxBytes) => readStoppedRunFile(ctx, path, maxBytes),
      ctx.computer.modelSeesImages,
    );
  },
  async write_file(ctx, call) {
    const { deps, bot, context } = ctx;
    const { name, args } = call;
    const filePath = String(args.path ?? "notes/result.txt");
    const content = new TextEncoder().encode(textContentArg(args.content, ""));
    ctx.computer.checkpoint.markDirty();
    try {
      await deps.sandbox.writeFile(
        await ctx.computer.get("tool", name),
        { path: resolveBotWorkspacePath(ctx.computer.mode, bot.id, filePath), content },
        context,
      );
    } catch (error) {
      await recordComputerAction(ctx, call, "write_file", filePath, {
        error: error instanceof Error ? error.message : "could not write file",
      });
      throw error;
    }
    await recordComputerAction(ctx, call, "write_file", filePath, { bytes: content.byteLength });
    return call.finish({ ok: true, path: filePath });
  },
  generate_image: generateMedia,
  generate_video: generateMedia,
  async render_plot(ctx, call) {
    const { deps, run } = ctx;
    const { args, executionId } = call;
    const workspace = runWorkspace(ctx, call);
    return renderPlotFromTool(deps, run, args, executionId, workspace, call.finish);
  },
  async show_products({ deps, run, secrets }, call) {
    const parsed = ProductsInputSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: z.prettifyError(parsed.error) });
    // Readers drop directional controls and collapse whitespace, which can rejoin a secret the
    // supplied text split or change one written verbatim, so redact the text both before and after.
    const clean = (value: string | undefined) => {
      const text = flatProductText(value && redactSecrets(value, secrets));
      // Text of only invisible characters would show as a blank card, so treat it as missing.
      return text && !INVISIBLE_TEXT.test(text) ? redactSecrets(text, secrets) : undefined;
    };
    const redact = (value: string) => redactSecrets(stripDirectionalControls(value), secrets);
    const safeUrl = (raw: string | undefined) => {
      if (!raw || redact(raw) !== raw || !cloudAgentHttpsUrl(raw)) return undefined;
      const url = new URL(raw);
      // Normalization and percent-decoding can expose a secret that wasn't present verbatim in the
      // supplied URL.
      const parts = [url.href, url.host, url.pathname, url.search, url.hash];
      return parts.flatMap(percentDecodings).every((part) => redact(part) === part) &&
        url.href.length <= MAX_PRODUCT_URL_LENGTH
        ? url.href
        : undefined;
    };
    const safeNumber = (value: number | undefined) =>
      value === undefined || containsSecret(value, secrets) ? undefined : value;
    const items = parsed.data.items.map(
      ({ title, price, badge, store, href, images, rating, reviews }) => ({
        title: clean(title),
        price: clean(price),
        badge: clean(badge),
        store: clean(store),
        href: safeUrl(href),
        images: [...new Set(images.flatMap((image) => safeUrl(image) ?? []))],
        rating: safeNumber(rating),
        reviews: safeNumber(reviews),
      }),
    );
    // Drop any item cleaning left unusable (no photo, or a field the item schema no longer accepts),
    // and any whose clean fields still join into a secret in the line text readers show.
    const usable = items.flatMap((item) => {
      const checked = ProductItemSchema.safeParse(item);
      return checked.success &&
        !containsSecret(productTextLines({ kind: "products", items: [checked.data] }), secrets)
        ? [checked.data]
        : [];
    });
    const checked = ProductsInputSchema.safeParse({ items: usable });
    if (!checked.success)
      return call.finish({
        error: usable.length
          ? z.prettifyError(checked.error)
          : "No product can be shown: each needs a title and a photo at an https address.",
      });
    // Readers also join the items (one line each, or titles in a reply preview), which can form
    // a secret no single item holds.
    const block = { kind: "products" as const, ...checked.data };
    if (
      containsSecret(
        [selectableMessageText({ blocks: [block] }), messageReplyPreview([block], "bot").text],
        secrets,
      )
    )
      return call.finish({ error: "These products together contain a secret. Don't show them." });
    const message = await publishMessage(deps, run, "bot", [block]);
    return call.finish({ shown: message === null ? 0 : checked.data.items.length });
  },
  async attach_file(ctx, call) {
    const { deps, run, bot } = ctx;
    const screenshot = call.args.screenshot === true;
    let filePath = String(call.args.path ?? "");
    const pathResult = screenshot ? {} : { path: filePath };
    const fail = async (error: string) => {
      await recordComputerAction(ctx, call, "attach_file", filePath, { error });
      return call.finish({ error: redactSecrets(error, ctx.secrets), ...pathResult });
    };
    const result = (artifactId: string) => ({ ok: true, artifactId, ...pathResult });
    try {
      let bytes: Uint8Array;
      if (screenshot) {
        filePath = "screenshot";
        const observation = await captureBotScreen(ctx, call.name);
        if ("error" in observation) return fail(observation.error);
        const extension = observation.mimeType === "image/jpeg" ? "jpg" : "png";
        filePath = `screenshot-${new Date().toISOString().replaceAll(":", "-")}.${extension}`;
        bytes = observation.image;
      } else {
        const read = await readWorkspaceFile(ctx, call, filePath);
        if ("error" in read) return fail(read.error);
        bytes = read.bytes;
      }
      // Background runs post no message (publishMessage drops attachment blocks).
      const background = isBackgroundRunTrigger(run.trigger);
      const lease = runLeaseFor(deps, run.id);
      let committed: Awaited<ReturnType<typeof persistMessageInTransaction>> | undefined;
      const saved = await saveWorkspaceFile(
        ctx,
        call,
        filePath,
        bytes,
        { botId: bot.id, groupId: await artifactGroupId(ctx) },
        {
          name: typeof call.args.name === "string" ? call.args.name : undefined,
          description:
            typeof call.args.description === "string" ? call.args.description : undefined,
        },
        // Commit the artifact, message and tool result together so a retry cannot post twice.
        background
          ? undefined
          : async (tx, artifact) => {
              committed = await persistMessageInTransaction(
                tx,
                run,
                "bot",
                [messageBlockForArtifact(artifact)],
                run.trigger === "bot_message" ? false : undefined,
                undefined,
                false,
                lease,
              );
              if (call.applied && !(await call.persistEffectResult(result(artifact.id), tx))) {
                throw new AttachmentEffectChangedError();
              }
            },
      );
      if (committed)
        await deps.events
          .notify(run.threadId, committed.eventSeq, committed.firstResponseRunId)
          .catch((error) => getLogger().error("thread message realtime notification", error));
      await recordComputerAction(ctx, call, "attach_file", filePath);
      const finished = background
        ? await call.finish(result(saved.artifactId))
        : result(saved.artifactId);
      // A bot that can see gets the picture it just sent, so a broken render or a bad trace is
      // caught before it tells the user the work looks right.
      const preview = ctx.computer.acceptsImages
        ? await attachedImagePreview(filePath, bytes)
        : undefined;
      if (!preview) return finished;
      return {
        kind: "agent_tool_result",
        content: [
          {
            type: "text",
            text: `${JSON.stringify(finished)}\nThis is what the user now sees. Check it before calling the work done; if it is wrong, fix it and attach again under the same name.`,
          },
          { type: "image", data: preview.toString("base64"), mimeType: "image/png" },
        ],
        details: finished,
      };
    } catch (error) {
      ctx.context.signal.throwIfAborted();
      if (error instanceof AttachmentEffectChangedError && call.applied) {
        const effect = await deps.prisma.externalEffect.findUnique({
          where: { id: call.applied.effect.id },
          select: { status: true, result: true },
        });
        const settled = effect && resolveDuplicateEffectGate(effect, call.name);
        return settled?.action === "return"
          ? settled.result
          : uncertainEffectResult(call.name, call.args);
      }
      return fail(error instanceof Error ? error.message : "could not attach file");
    }
  },
};

/** A small PNG of an attached image or SVG for the model, or undefined for anything else. */
export async function attachedImagePreview(
  filePath: string,
  bytes: Uint8Array,
): Promise<Buffer | undefined> {
  const type = inferAttachmentMimeType(filePath);
  if (!isAttachmentImageMimeType(type) && type !== "image/svg+xml") return undefined;
  try {
    const { default: sharp } = await import("sharp");
    // An SVG is drawn by librsvg, as browsers would show it; transparency sits on white.
    return await sharp(bytes, { limitInputPixels: 268_402_689, density: 144 })
      .resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "white" })
      .png()
      .toBuffer();
  } catch {
    return undefined;
  }
}

/** The largest image read from a workspace; bigger photos are not something to look at whole. */
const MAX_VIEW_IMAGE_BYTES = 40 * 1024 * 1024;
/** What every vision model accepts: under ~3.5 MB and 2000 px on the long side. */
const VIEW_IMAGE_MAX_EDGE = 2000;
const VIEW_IMAGE_MAX_BYTES = 3_500_000;

/**
 * Shows an image file from the workspace to the model, shrunk to what vision models accept, so a
 * bot can look at frames, renders and photos it saved instead of only reading their bytes.
 */
async function viewWorkspaceImage(ctx: RunContext, call: ToolCall, filePath: string) {
  const { deps, bot, context } = ctx;
  if (!ctx.computer.acceptsImages) return { error: MODEL_CANNOT_SEE_MESSAGE, path: filePath };
  let bytes: Uint8Array;
  try {
    bytes = await deps.sandbox.readFile(
      await ctx.computer.get("tool", call.name),
      resolveBotWorkspacePath(ctx.computer.mode, bot.id, filePath),
      context,
      { maxBytes: MAX_VIEW_IMAGE_BYTES },
    );
  } catch {
    return { error: "file not found, unreadable, or larger than 40 MB", path: filePath };
  }
  try {
    const { default: sharp } = await import("sharp");
    // Animated GIFs show their first frame; orientation follows the photo's EXIF.
    const image = sharp(bytes, { limitInputPixels: 268_402_689 }).rotate();
    const meta = await image.metadata();
    const width = meta.autoOrient?.width ?? meta.width ?? 0;
    const height = meta.autoOrient?.height ?? meta.height ?? 0;
    const fits =
      bytes.byteLength <= VIEW_IMAGE_MAX_BYTES &&
      Math.max(width, height) <= VIEW_IMAGE_MAX_EDGE &&
      ["png", "jpeg", "webp"].includes(meta.format ?? "");
    const shown = fits
      ? { data: Buffer.from(bytes), mimeType: `image/${meta.format}` }
      : {
          data: await image
            .resize(VIEW_IMAGE_MAX_EDGE, VIEW_IMAGE_MAX_EDGE, {
              fit: "inside",
              withoutEnlargement: true,
            })
            .flatten({ background: "white" })
            .jpeg({ quality: 85 })
            .toBuffer(),
          mimeType: "image/jpeg",
        };
    const details = {
      path: filePath,
      width,
      height,
      bytes: bytes.byteLength,
      ...(fits ? {} : { shownAs: "a smaller JPEG copy" }),
    };
    return {
      kind: "agent_tool_result",
      content: [
        { type: "text", text: JSON.stringify(details) },
        { type: "image", data: shown.data.toString("base64"), mimeType: shown.mimeType },
      ],
      details,
    };
  } catch {
    return { error: "this file could not be read as an image", path: filePath };
  }
}

/**
 * Copies a generated image or finished video into the bot's workspace under `generated/`, and
 * returns that path, or undefined when it cannot (the chat still has the file either way).
 */
async function copyGeneratedMedia(
  ctx: RunContext,
  call: ToolCall,
  artifactId: string,
): Promise<string | undefined> {
  const { deps, bot, context } = ctx;
  if (!deps.artifacts) return undefined;
  try {
    const row = await deps.prisma.artifact.findUnique({
      where: { id: artifactId },
      select: { storageKey: true, mimeType: true, spaceId: true },
    });
    if (!row || row.spaceId !== context.spaceId) return undefined;
    const bytes = await deps.artifacts.get(row.storageKey, context);
    const path = `generated/${artifactId}${attachmentExtensionForMimeType(row.mimeType)}`;
    ctx.computer.checkpoint.markDirty();
    await deps.sandbox.writeFile(
      await ctx.computer.get("tool", call.name),
      { path: resolveBotWorkspacePath(ctx.computer.mode, bot.id, path), content: bytes },
      context,
    );
    return path;
  } catch (error) {
    getLogger().warn("generated media copy failed", { error: String(error) });
    return undefined;
  }
}

/** Read a file from this bot's computer that can become an attachment, without saving it. */
export async function readWorkspaceFile(
  ctx: RunContext,
  call: ToolCall,
  filePath: string,
): Promise<{ error: string } | { bytes: Uint8Array }> {
  const { deps, bot, context } = ctx;
  if (ctx.computer.available === false) return { error: "no computer is configured for this bot" };
  if (!deps.artifacts) return { error: "artifact storage unavailable" };
  let bytes: Uint8Array;
  try {
    bytes = await deps.sandbox.readFile(
      await ctx.computer.get("tool", call.name),
      resolveBotWorkspacePath(ctx.computer.mode, bot.id, filePath),
      context,
      { maxBytes: deps.maxUploadSizeBytes ?? ATTACHMENT_MAX_BYTES },
    );
  } catch {
    return { error: "file not found or unreadable" };
  }
  if (!inferAttachmentMimeType(filePath)) return { error: "unsupported attachment type" };
  return { bytes };
}

const CONNECTOR_FILE_MAX_BYTES = 50 * 1024 * 1024;

/** Reads a file from this bot's computer that a connector tool takes as a file input. */
export function connectorFileReader(ctx: RunContext, call: ToolCall) {
  return async (filePath: string): Promise<ComputerFile> => {
    const { deps, bot, context } = ctx;
    if (ctx.computer.available === false) {
      throw new Error("no computer is configured for this bot");
    }
    const computer = await ctx.computer.get("tool", call.name);
    let content: Uint8Array;
    try {
      content = await deps.sandbox.readFile(
        computer,
        resolveBotWorkspacePath(ctx.computer.mode, bot.id, filePath),
        context,
        { maxBytes: CONNECTOR_FILE_MAX_BYTES },
      );
    } catch (error) {
      if (error instanceof SandboxFileTooLargeError) throw error;
      throw new Error(`${filePath} was not found on your computer or could not be read`, {
        cause: error,
      });
    }
    const name = path.posix.basename(filePath.replace(/\\/g, "/")) || filePath;
    return { name, mimeType: inferAttachmentMimeType(name) ?? "application/octet-stream", content };
  };
}

/**
 * Save a file read from this bot's computer as an attachment of the chat that will show it:
 * a bot's own chat, or a group's.
 */
export async function saveWorkspaceFile(
  ctx: RunContext,
  call: ToolCall,
  filePath: string,
  bytes: Uint8Array,
  owner: { botId: string; groupId?: string },
  meta: { name?: string; description?: string } = {},
  onAttached?: (tx: Prisma.TransactionClient, artifact: Artifact) => Promise<void>,
): Promise<{ artifactId: string; block: AttachmentBlock }> {
  const { deps, run } = ctx;
  if (!deps.artifacts) throw new Error("artifact storage unavailable");
  return attachWorkspaceFileToThread(
    {
      prisma: deps.prisma,
      artifacts: deps.artifacts,
      maxUploadSizeBytes: deps.maxUploadSizeBytes,
      events: deps.events,
    },
    {
      spaceId: run.spaceId,
      userId: run.userId,
      botId: owner.botId,
      groupId: owner.groupId,
      runId: run.id,
      filePath,
      bytes,
      operationId: call.executionId,
      name: meta.name,
      description: meta.description,
      onAttached,
    },
  );
}
