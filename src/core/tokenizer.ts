/**
 * Tiktoken-based tokenizer with lazy loading and model-to-encoding mapping.
 *
 * Encoders are cached per encoding name (not per model) since many models
 * share the same encoding. Falls back to chars/4 for unknown encodings.
 */

import type { Tiktoken } from "js-tiktoken";

export interface TokenizerPolicy {
  family: string;
  status: "verified" | "approximate" | "unverified";
  encoding: "cl100k_base" | "o200k_base";
  evidence: string;
}

const OPENAI_MAPPING =
  "https://raw.githubusercontent.com/openai/tiktoken/main/tiktoken/model.py";

// Only OpenAI's maintained mapping establishes an encoding. Other selections
// are estimation policies, not claims about the provider's vocabulary.
const TOKENIZER_POLICIES: (TokenizerPolicy & { pattern: RegExp })[] = [
  {
    family: "gpt-6",
    pattern: /^gpt-6(?:[.-]|$)/,
    status: "unverified",
    encoding: "cl100k_base",
    evidence: `${OPENAI_MAPPING}: no GPT-6 mapping; issue 608/PR 616 do not establish one`,
  },
  {
    family: "openai-o200k",
    pattern:
      /^(?:gpt-5(?:[.:-]|$)|(?:gpt-4\.1|gpt-4o|chatgpt-4o|o1|o3|o4-mini)(?:[-:]|$)|gpt-4\.5-)/,
    status: "verified",
    encoding: "o200k_base",
    evidence: OPENAI_MAPPING,
  },
  {
    family: "openai-cl100k",
    pattern: /^(?:gpt-4|gpt-3\.5|gpt-35-turbo)(?:[-:]|$)/,
    status: "verified",
    encoding: "cl100k_base",
    evidence: OPENAI_MAPPING,
  },
  ...["claude", "gemini", "minimax", "glm", "qwen"].map((family) => ({
    family,
    pattern: new RegExp(`^${family}(?:[0-9.-]|$)`),
    status: "approximate" as const,
    encoding: "cl100k_base" as const,
    evidence:
      "No provider vocabulary is bundled; cl100k is a surrogate without an accuracy guarantee",
  })),
];

/** Resolve an explicit policy, or expose an unreviewed model family as null. */
export function getTokenizerPolicy(model: string): TokenizerPolicy | null {
  let normalized = model.toLowerCase().split("/").at(-1) ?? "";
  if (normalized.startsWith("ft:")) {
    normalized = normalized.slice(3);
  }
  const policy = TOKENIZER_POLICIES.find(({ pattern }) =>
    pattern.test(normalized),
  );
  if (!policy) {
    return null;
  }
  const { family, status, encoding, evidence } = policy;
  return { family, status, encoding, evidence };
}

/** Cached encoder instances keyed by encoding name. */
const encoderCache = new Map<string, Tiktoken>();

/** In-flight loading promises to avoid duplicate loads. */
const loadingPromises = new Map<string, Promise<Tiktoken>>();

/** Whether the tokenizer has been initialized (at least one encoding loaded). */
let initialized = false;

const warnedModels = new Set<string>();

/** Surface unverified selections once, without logging request content. */
function getEncodingForModel(model: string): string {
  const policy = getTokenizerPolicy(model);
  if ((!policy || policy.status === "unverified") && !warnedModels.has(model)) {
    // Bound warning state even when captures contain arbitrary model names.
    if (warnedModels.size < 100) {
      warnedModels.add(model);
      console.warn(
        "Unverified tokenizer mapping; using cl100k_base as an estimate",
      );
    }
  }
  return policy?.encoding ?? "cl100k_base";
}

/**
 * Dynamically import the rank data for an encoding name.
 * Returns the Tiktoken constructor args.
 */
async function loadEncoding(encoding: string): Promise<Tiktoken> {
  const { Tiktoken } = await import("js-tiktoken/lite");
  let ranks: ConstructorParameters<typeof Tiktoken>[0];

  switch (encoding) {
    case "o200k_base":
      ranks = (await import("js-tiktoken/ranks/o200k_base")).default;
      break;
    case "cl100k_base":
      ranks = (await import("js-tiktoken/ranks/cl100k_base")).default;
      break;
    default:
      // Fallback to cl100k_base for unknown encodings
      ranks = (await import("js-tiktoken/ranks/cl100k_base")).default;
      break;
  }

  return new Tiktoken(ranks);
}

/**
 * Get or lazily load an encoder for the given encoding name.
 */
async function getEncoder(encoding: string): Promise<Tiktoken> {
  const cached = encoderCache.get(encoding);
  if (cached) return cached;

  // Deduplicate concurrent loads
  let promise = loadingPromises.get(encoding);
  if (!promise) {
    promise = loadEncoding(encoding).then((enc) => {
      encoderCache.set(encoding, enc);
      loadingPromises.delete(encoding);
      initialized = true;
      return enc;
    });
    loadingPromises.set(encoding, promise);
  }
  return promise;
}

/**
 * Initialize the tokenizer by preloading the most commonly used encodings.
 *
 * Call this once at analysis server startup. Non-blocking: if loading fails,
 * the tokenizer falls back to chars/4 estimation.
 */
export async function initTokenizer(): Promise<void> {
  try {
    // Preload both encodings in parallel
    await Promise.all([getEncoder("cl100k_base"), getEncoder("o200k_base")]);
    console.log("🔤 Tokenizer initialized (cl100k_base + o200k_base)");
  } catch (err: unknown) {
    console.warn(
      "Tokenizer init failed, using estimation fallback:",
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * Estimate text tokens using the model's explicit tokenizer policy.
 * Unknown and unverified mappings use a cl100k surrogate and emit a warning.
 * Before initialization or on loading failure, falls back to chars/4.
 * JSON framing and provider-rendered context can differ from these text counts.
 *
 * This is synchronous when encoders are preloaded (the normal case after
 * initTokenizer()). The encoder lookup is a Map.get(), and encoding is
 * a pure CPU operation.
 */
export function countTokens(text: string, model?: string): number {
  if (!text) return 0;

  const encoding = model ? getEncodingForModel(model) : "cl100k_base";
  const encoder = encoderCache.get(encoding);

  if (encoder) {
    try {
      return encoder.encode(text).length;
    } catch {
      // Encoding failure (unlikely): fall back to estimation
      return Math.ceil(text.length / 4);
    }
  }

  // Encoder not loaded yet: fall back to chars/4
  return Math.ceil(text.length / 4);
}

/**
 * Check if the tokenizer is ready (at least one encoding loaded).
 */
export function isTokenizerReady(): boolean {
  return initialized;
}
