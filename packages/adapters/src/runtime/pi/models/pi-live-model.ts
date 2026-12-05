import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { DEFAULT_MODEL_CONTEXT_WINDOW } from "@rakazo/contracts";
import { REASONING_MODEL_MAX_TOKENS } from "../pi-runtime-limits.js";

/** Models endpoints often mix chat models with tools and media endpoints. */
export function isChatModelId(id: string): boolean {
  return (
    /^[\x21-\x7e]{1,1024}$/.test(id) &&
    !/(embed|(?:^|[-/_])tts(?:[-/_]|$)|whisper|transcrib|audio|realtime|dall-e|gpt-image|imagen|moderation|rerank|stable-diffusion|\bflux\b|image|text-to-speech|speech-to-text|\bsora\b|\bveo\b|video|\bocr\b|davinci|babbage|turbo-instruct|computer-use)/i.test(
      id,
    )
  );
}

/**
 * The account catalog's image answer replaces whatever modalities were guessed.
 * An absent answer leaves them alone, including the text-only cross-family fallback.
 */
export function withLiveImageInput(
  model: Model<Api>,
  supportsImages: boolean | undefined,
): Model<Api> {
  if (supportsImages === undefined) return model;
  const input: Model<Api>["input"] = supportsImages ? ["text", "image"] : ["text"];
  if (
    model.input.length === input.length &&
    input.every((modality, index) => model.input[index] === modality)
  ) {
    return model;
  }
  return { ...model, input };
}

/** A model the catalog does not list runs with the image input and thinking saved for it. */
export function withModelCapabilities(
  model: Model<Api>,
  settings: { acceptsImages?: boolean; reasoning?: boolean },
): Model<Api> {
  const withImages = withLiveImageInput(model, settings.acceptsImages);
  if (settings.reasoning === undefined || settings.reasoning === withImages.reasoning)
    return withImages;
  return { ...withImages, reasoning: settings.reasoning };
}

const DATE_OR_ALIAS = /-(?:\d{4}-\d{2}-\d{2}|\d{4,8}|latest)$/;
const VERSION = /\d+(?:[.-]\d+)*/;

/**
 * gpt-6.2-sol and gpt-6.1-sol, or claude-fable-5-2 and claude-fable-5-1, are one family. Only the
 * generation varies: llama-3-8b and llama-3.1-405b stay apart.
 */
function familyKey(id: string): string {
  return id.replace(DATE_OR_ALIAS, "").replace(VERSION, "#");
}

/** "Claude Fable 5.1" for claude-fable-5-1 names claude-fable-5-2 "Claude Fable 5.2". */
function familyName(sibling: Model<Api>, id: string): string {
  const version = (value: string) =>
    value.replace(DATE_OR_ALIAS, "").match(VERSION)?.[0].replace(/-/g, ".");
  const from = version(sibling.id);
  const to = version(id);
  if (!from || !to || !sibling.name.includes(from)) return id;
  return sibling.name.replace(from, to);
}

const OPENAI_STYLE_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
]);
const NATIVE_APIS = new Set(["anthropic-messages", "google-generative-ai"]);

/**
 * A deterministic fallback shared by listing and execution; never changes provider or host.
 * `sameFamily` is true only for a date/alias variant whose limits came from a matching card.
 */
export function resolveLiveModelSibling(
  models: Models,
  provider: string,
  id: string,
): { model: Model<Api>; sameFamily: boolean } | undefined {
  if (!isChatModelId(id)) return undefined;
  const all = models.getProvider?.(provider)?.getModels() ?? [];
  const openAiStyle = all.filter((model) => OPENAI_STYLE_APIS.has(model.api));
  // A provider's own protocol (Anthropic Messages, Gemini) serves only its own families, so a
  // live id runs there only as a newer member of a family the registry already knows.
  const native = openAiStyle.length === 0;
  const siblings = native ? all.filter((model) => NATIVE_APIS.has(model.api)) : openAiStyle;
  const urls = new Set(siblings.map((model) => model.baseUrl));
  if (urls.size !== 1 || siblings.length === 0) return undefined;
  const url = new URL(siblings[0]!.baseUrl);
  if (url.protocol !== "https:" || url.username || url.password || /[{}]/.test(url.href))
    return undefined;
  const prefixLength = (other: string) => {
    let n = 0;
    while (n < id.length && id[n] === other[n]) n++;
    return n;
  };
  // A sibling of the same family (a newer version, or a date/alias variant) proves the model's
  // capabilities; otherwise the closest name only lends the protocol.
  const family = siblings.filter((model) => familyKey(model.id) === familyKey(id));
  const pool = family.length > 0 ? family : siblings;
  const sibling = [...pool].sort((a, b) => prefixLength(b.id) - prefixLength(a.id))[0]!;
  const sameFamily = family.length > 0;
  if (native && !sameFamily) return undefined;
  return {
    sameFamily,
    model: {
      ...sibling,
      id,
      name: sameFamily ? familyName(sibling, id) : id,
      reasoning: sameFamily && sibling.reasoning,
      input: sameFamily ? [...sibling.input] : ["text"],
      // An unrelated sibling's limits say nothing about this model's.
      contextWindow: sameFamily ? sibling.contextWindow : DEFAULT_MODEL_CONTEXT_WINDOW,
      maxTokens: sameFamily
        ? sibling.maxTokens
        : Math.min(sibling.maxTokens, REASONING_MODEL_MAX_TOKENS),
    },
  };
}

/** A deterministic fallback shared by listing and execution; never changes provider or host. */
export function liveModelSibling(
  models: Models,
  provider: string,
  id: string,
): Model<Api> | undefined {
  return resolveLiveModelSibling(models, provider, id)?.model;
}
