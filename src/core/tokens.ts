import { countTokens } from "./tokenizer.js";

/**
 * Approximate token cost for a single image.
 *
 * Flat heuristic when dimensions, model, and provider image accounting are
 * unavailable. This is not a provider tile formula or an accuracy guarantee.
 * API-reported usage corrects totals, not the estimated image composition.
 */
const IMAGE_TOKEN_ESTIMATE = 1_600;

/**
 * Return true if the value looks like an image content block.
 *
 * Matches Anthropic `{type:"image", source:{type:"base64", data:"..."}}`,
 * OpenAI `{type:"image_url", image_url:{url:"data:..."}}`,
 * and Gemini `{inlineData:{...}}` / `{fileData:{...}}`.
 */
function isImageBlock(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  if (
    obj.type === "image" ||
    obj.type === "image_url" ||
    obj.type === "input_image"
  ) {
    return true;
  }
  if (obj.inlineData || obj.fileData) return true;
  return false;
}

/**
 * Strip base64 image data from a value before stringifying for token estimation.
 *
 * Walks arrays and recognizes image blocks at any nesting level (top-level content
 * arrays, tool_result content arrays, Gemini parts). Image blocks are replaced with
 * a sentinel so the rest of the structure is still counted.
 */
function stripImageData(val: unknown, geminiPart = false): unknown {
  if (!val || typeof val !== "object") return val;

  if (Array.isArray(val)) {
    return val.map((item) => stripImageData(item, geminiPart));
  }

  // Image block: return a lightweight placeholder
  if (isImageBlock(val)) {
    return {
      type: (val as Record<string, unknown>).type || "image",
      _image: true,
    };
  }

  const obj = val as Record<string, unknown>;
  // Only provider metadata is opaque. A signing tool's ordinary JSON fields
  // named signature or encrypted_content are still part of the visible prompt.
  const openaiReasoning = obj.type === "reasoning" || obj.type === "compaction";
  const geminiThinking = geminiPart || obj.thought === true;
  return Object.fromEntries(
    Object.entries(obj)
      .filter(
        ([key]) =>
          !(openaiReasoning && key === "encrypted_content") &&
          !(obj.type === "thinking" && key === "signature") &&
          !(geminiThinking && key === "thoughtSignature") &&
          !(obj.type === "redacted_thinking" && key === "data"),
      )
      .map(([key, value]) => {
        const parts =
          key === "parts" && (obj.role === "model" || obj.role === "user");
        return [key, stripImageData(value, parts)];
      }),
  );
}

/**
 * Token estimator used throughout Context Lens.
 *
 * Uses BPE text counts with the tokenizer's verified or surrogate encoding.
 * Before initialization, uses `ceil(chars / 4)`. JSON framing is only a
 * structural heuristic, not the provider's rendered prompt format.
 * Opaque reasoning/signatures are excluded, not measured as plaintext.
 * Provider usage can correct totals without validating category proportions.
 *
 * For image content blocks, uses a fixed per-image estimate instead
 * of stringifying base64 data.
 *
 * @param text - Value to estimate tokens for. Objects are stringified as JSON.
 * @param model - Optional model name for encoding selection.
 * @returns Token count (>= 0).
 */
export function estimateTokens(text: unknown, model?: string): number {
  if (!text) return 0;

  // Fast path: plain strings never contain image data
  if (typeof text === "string") {
    return countTokens(text, model);
  }

  // Single image block
  if (isImageBlock(text)) {
    return IMAGE_TOKEN_ESTIMATE;
  }

  // Object/array: strip image data, then stringify the rest
  const cleaned = stripImageData(text);
  const s = JSON.stringify(cleaned);
  const baseTokens = countTokens(s, model);

  // Count image blocks and add fixed estimate for each
  const imageCount = countImages(text);
  return baseTokens + imageCount * IMAGE_TOKEN_ESTIMATE;
}

/**
 * Count the number of image blocks in a value (recursive).
 */
function countImages(val: unknown): number {
  if (!val || typeof val !== "object") return 0;

  if (isImageBlock(val)) return 1;

  if (Array.isArray(val)) {
    let count = 0;
    for (const item of val) {
      count += countImages(item);
    }
    return count;
  }

  const obj = val as Record<string, unknown>;

  let count = 0;
  for (const value of Object.values(obj)) {
    count += countImages(value);
  }
  return count;
}

/**
 * Rescale all token sub-fields in a ContextInfo so they are internally
 * consistent with an authoritative total (typically from API usage data).
 *
 * Adjusts `systemTokens`, `toolsTokens`, per-message `.tokens`, and
 * `messagesTokens` proportionally, then applies a rounding residual fix
 * to `messagesTokens` so the invariant
 * `totalTokens === systemTokens + toolsTokens + messagesTokens` holds exactly.
 */
export function rescaleContextTokens(
  ci: {
    systemTokens: number;
    toolsTokens: number;
    messagesTokens: number;
    totalTokens: number;
    messages: { tokens: number }[];
  },
  authoritative: number,
): void {
  const estimated = ci.systemTokens + ci.toolsTokens + ci.messagesTokens;
  if (estimated === 0 || authoritative === 0) {
    ci.systemTokens = 0;
    ci.toolsTokens = 0;
    ci.messagesTokens = 0;
    ci.totalTokens = authoritative;
    for (const msg of ci.messages) {
      msg.tokens = 0;
    }
    return;
  }
  if (authoritative === estimated) {
    ci.totalTokens = authoritative;
    return;
  }
  const scale = authoritative / estimated;
  ci.systemTokens = Math.round(ci.systemTokens * scale);
  ci.toolsTokens = Math.round(ci.toolsTokens * scale);
  for (const msg of ci.messages) {
    msg.tokens = Math.round(msg.tokens * scale);
  }
  ci.messagesTokens = ci.messages.reduce((s, m) => s + m.tokens, 0);
  ci.totalTokens = authoritative;
  // Fix rounding residual so both invariants hold:
  //   totalTokens === systemTokens + toolsTokens + messagesTokens
  //   messagesTokens === sum(msg.tokens)
  const residual =
    authoritative - (ci.systemTokens + ci.toolsTokens + ci.messagesTokens);
  if (residual !== 0) {
    ci.messagesTokens += residual;
    // Push the residual into the largest per-message entry (or first if tied)
    // so sum(msg.tokens) stays equal to messagesTokens.
    if (ci.messages.length > 0) {
      let maxIdx = 0;
      for (let i = 1; i < ci.messages.length; i++) {
        if (ci.messages[i].tokens > ci.messages[maxIdx].tokens) maxIdx = i;
      }
      ci.messages[maxIdx].tokens += residual;
    }
  }
}
