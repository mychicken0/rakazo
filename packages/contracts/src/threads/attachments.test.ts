import { describe, expect, it } from "vitest";
import {
  ATTACHMENT_ALLOWED_MIME_TYPES,
  ATTACHMENT_ARCHIVE_MIME_TYPES,
  ATTACHMENT_AUDIO_MIME_TYPES,
  ATTACHMENT_IMAGE_MIME_TYPES,
  appContract,
  artifactPreviewKind,
  attachmentMaxCount,
  isAllowedAttachmentMimeType,
  isAttachmentArchiveMimeType,
  isAttachmentAudioMimeType,
  MessageBlock,
} from "../index.js";

describe("attachment contracts", () => {
  it("falls back to four attachments for older servers", () => {
    expect(attachmentMaxCount()).toBe(4);
    expect(attachmentMaxCount(null)).toBe(4);
    expect(attachmentMaxCount({})).toBe(4);
    expect(attachmentMaxCount({ maxAttachmentsPerMessage: 8 })).toBe(8);
  });
  it("allows configured counts through the RPC schema up to the hard ceiling", () => {
    const schema = appContract.threads.send["~orpc"].inputSchema!;
    for (const count of [4, 5, 100]) {
      expect(
        schema.safeParse({
          botId: "bot-1",
          artifactIds: Array.from({ length: count }, (_, i) => `artifact-${i}`),
        }).success,
      ).toBe(true);
    }
    expect(
      schema.safeParse({
        botId: "bot-1",
        artifactIds: Array.from({ length: 101 }, (_, i) => `artifact-${i}`),
      }).success,
    ).toBe(false);
  });

  it.each(["video/quicktime", "video/3gpp", "image/heic", "image/heif"])(
    "allows %s as a file, never as a vision image; only quicktime previews inline",
    (mimeType) => {
      expect(ATTACHMENT_ALLOWED_MIME_TYPES).toContain(mimeType);
      expect(isAllowedAttachmentMimeType(mimeType)).toBe(true);
      expect(ATTACHMENT_IMAGE_MIME_TYPES).not.toContain(mimeType);
      expect(artifactPreviewKind(mimeType)).toBe(mimeType === "video/quicktime" ? "video" : "none");
    },
  );

  it.each(ATTACHMENT_AUDIO_MIME_TYPES)("allows %s as an audio file block", (mimeType) => {
    expect(isAllowedAttachmentMimeType(mimeType)).toBe(true);
    expect(isAttachmentAudioMimeType(mimeType)).toBe(true);
    expect(
      MessageBlock.parse({ kind: "file", artifactId: "audio-1", mimeType, name: "clip", size: 42 }),
    ).toMatchObject({ kind: "file", mimeType });
  });
  it("keeps audio it cannot play as a plain file", () => {
    expect(isAllowedAttachmentMimeType("audio/flac")).toBe(true);
    expect(isAllowedAttachmentMimeType("application/x-msdownload")).toBe(false);
    expect(isAttachmentAudioMimeType("audio/flac")).toBe(false);
    expect(isAttachmentAudioMimeType("video/mp4")).toBe(false);
  });
  it.each(ATTACHMENT_ARCHIVE_MIME_TYPES)("allows %s as an archive file block", (mimeType) => {
    expect(isAllowedAttachmentMimeType(mimeType)).toBe(true);
    expect(isAttachmentArchiveMimeType(mimeType)).toBe(true);
    expect(artifactPreviewKind(mimeType)).toBe("none");
    expect(
      MessageBlock.parse({
        kind: "file",
        artifactId: "archive-1",
        mimeType,
        name: "bundle",
        size: 42,
      }),
    ).toMatchObject({ kind: "file", mimeType });
  });
  it("takes tar as a plain file, not an archive", () => {
    // This fork accepts any file type, so tar is allowed but is not an extractable archive.
    expect(isAllowedAttachmentMimeType("application/x-tar")).toBe(true);
    expect(isAttachmentArchiveMimeType("application/x-tar")).toBe(false);
    expect(isAttachmentArchiveMimeType("application/pdf")).toBe(false);
  });
  it("previews text files as text on every client", () => {
    expect(artifactPreviewKind("text/plain")).toBe("text");
    expect(artifactPreviewKind("text/csv; charset=utf-8")).toBe("text");
    expect(artifactPreviewKind("application/json")).toBe("text");
    expect(artifactPreviewKind("text/markdown")).toBe("markdown");
    expect(artifactPreviewKind("text/html")).toBe("html");
    expect(artifactPreviewKind("video/mp4")).toBe("video");
    expect(artifactPreviewKind("application/pdf")).toBe("pdf");
    expect(artifactPreviewKind("image/png")).toBe("image");
  });
});
