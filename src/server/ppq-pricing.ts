import * as v from "valibot";

const PriceSchema = v.pipe(v.number(), v.finite(), v.minValue(0));
const PricingSchema = v.object({
  type: v.optional(v.literal("per_token")),
  currency: v.optional(v.literal("USD")),
  input_per_1M_tokens: PriceSchema,
  output_per_1M_tokens: PriceSchema,
  cache_read_per_1M_tokens: v.optional(v.nullable(PriceSchema)),
  cache_write_per_1M_tokens: v.optional(v.nullable(PriceSchema)),
  reasoning_per_1M_tokens: v.optional(v.nullable(PriceSchema)),
  image_input_per_1M_tokens: v.optional(v.nullable(PriceSchema)),
});
const ModelSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  aliases: v.optional(v.array(v.string()), []),
  pricing: PricingSchema,
});
const ModelsSchema = v.object({ data: v.array(v.unknown()) });

export type PpqPricing = v.InferOutput<typeof ModelSchema>["pricing"];
export type PpqPricingLookup = (model: string) => Promise<PpqPricing | null>;

/** Match the actual PPQ API host, never text in a path or another hostname. */
export function isPpqTarget(targetUrl: string | null | undefined): boolean {
  if (!targetUrl) {
    return false;
  }
  try {
    const url = new URL(targetUrl);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.hostname === "api.ppq.ai"
    );
  } catch {
    return false;
  }
}

/** One lazy, shared request per lookup instance. Failures stay unknown, with no retries. */
export function createPpqPricingLookup(
  fetchModels: typeof fetch = fetch,
): PpqPricingLookup {
  let pending: Promise<Map<string, PpqPricing>> | undefined;

  async function load(): Promise<Map<string, PpqPricing>> {
    const prices = new Map<string, PpqPricing>();
    try {
      const response = await fetchModels("https://api.ppq.ai/v1/models", {
        signal: AbortSignal.timeout(5_000),
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        return prices;
      }
      const json: unknown = await response.json();
      const result = v.safeParse(ModelsSchema, json);
      if (!result.success) {
        return prices;
      }
      for (const row of result.output.data) {
        const model = v.safeParse(ModelSchema, row);
        if (model.success) {
          const { id, aliases, pricing } = model.output;
          prices.set(id, pricing);
          for (const alias of aliases) {
            // Exact IDs always win over aliases, regardless of feed order.
            if (!prices.has(alias)) {
              prices.set(alias, pricing);
            }
          }
        }
      }
    } catch {
      // Network, timeout and invalid JSON failures must not escape ingestion.
    }
    return prices;
  }

  return async (model) => {
    pending ??= load();
    return (await pending).get(model) ?? null;
  };
}

/** USD per million tokens; input is fresh, output includes billed reasoning. */
export function estimatePpqCost(
  pricing: PpqPricing | null,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
): number | null {
  const result = v.safeParse(PricingSchema, pricing);
  if (
    !result.success ||
    [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].some(
      (count) => !Number.isFinite(count) || count < 0,
    )
  ) {
    return null;
  }
  // PPQ documents null cached rates as ordinary input billing, not free usage.
  const rates = result.output;
  // Aggregate input/output counts cannot price distinct reasoning or image rates.
  // Stay unknown rather than present a base-rate subtotal as the complete bill.
  if (
    (rates.reasoning_per_1M_tokens != null &&
      rates.reasoning_per_1M_tokens !== rates.output_per_1M_tokens) ||
    (rates.image_input_per_1M_tokens != null &&
      rates.image_input_per_1M_tokens !== rates.input_per_1M_tokens)
  ) {
    return null;
  }
  const readRate = rates.cache_read_per_1M_tokens ?? rates.input_per_1M_tokens;
  const writeRate =
    rates.cache_write_per_1M_tokens ?? rates.input_per_1M_tokens;
  const cost =
    (inputTokens * rates.input_per_1M_tokens +
      outputTokens * rates.output_per_1M_tokens +
      cacheReadTokens * readRate +
      cacheWriteTokens * writeRate) /
    1_000_000;
  if (!Number.isFinite(cost)) {
    return null;
  }
  return cost;
}

export const lookupPpqPricing = createPpqPricingLookup();
