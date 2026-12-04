---
name: refresh-model-data
description: Refresh model IDs, provider-specific context windows, pricing/cache rules, tokenizer selection and catalog provenance for Context Lens and Contextio. Use for new models, stale prices or limits, tokenizer warnings, or a token and pricing data refresh.
---

# Refresh model data

Start with the model rows in [the full checklist](../refresh-context-lens/SKILL.md). Locate the canonical Contextio checkout, then inspect these owners:

| Facts | Owner |
|---|---|
| Model IDs, context/subscription limits, flat prices and cache multipliers | Contextio `packages/core/src/models.ts` |
| Catalog evidence and comparison | Contextio `packages/core/test/fixtures/model-catalog.json`, `packages/core/scripts/check-model-data.mjs` |
| Installed model data | Lens `src/core/models.ts`, installed `@contextio/core`, root lockfile |
| BPE selection and availability | Lens `src/core/tokenizer.ts`, installed `js-tiktoken` |
| Structural, image and reasoning estimates | Lens `src/core/tokens.ts`, `src/core/parse.ts` |
| Reseller pricing | Lens `src/server/ppq-pricing.ts` |

## Verify upstream facts

Use the provider links maintained in Contextio's model source. Check model-specific pages as well as pricing and caching documentation; record their effective dates and distinguish current rates from announced or expired promotions.

For each supported family, check exact IDs and aliases, API versus subscription context, separate input/output limits, input/output prices, cache reads and writes, cache lifetimes, long-context thresholds, service tiers and regional premiums. Check which of these dimensions the estimator can represent. Retain an explicit unknown when a required dimension cannot be priced accurately.

Include context-only or variably priced families such as Qwen, DeepSeek and MiniMax. Recheck previously deferred regional and input-length cases against current billing documentation.

Use models.dev and LiteLLM comparisons to discover omissions; provider documentation determines the values applied. Update the existing catalog fixture's provenance when changing its contents. Run Lens `pnpm run check:pricing` as a discovery check; its family matching and input/output comparison do not cover the other rows.

For PPQ, verify the public models response, aliases, currency, rate units, nullable rate semantics and terminal billed usage against [its documentation](https://ppq.ai/llms.txt). Use PPQ rates for PPQ traffic rather than direct-provider prices.

For tokenizers, compare [OpenAI's maintained mapping](https://raw.githubusercontent.com/openai/tiktoken/main/tiktoken/model.py) with Lens selection and the vocabulary exports actually installed. An unmerged proposal or another provider's generic tokenizer label does not establish an encoding. Make unverified model selection explicit and test known prefixes with text that produces different counts under competing encodings.

Inspect whether protocol wrappers or encrypted reasoning are being counted as ordinary text. API usage can correct totals without validating the estimated category breakdown. Follow [usage accounting](../refresh-usage-accounting/SKILL.md) when usage semantics affect that comparison.

## Apply and validate

Apply shared updates in the canonical Contextio checkout. Verify existing model/catalog tests and the pinned offline token comparison there; read the checker before invoking it.

In Lens, run the model, tokenizer, token, PPQ and usage-accounting tests through the existing test build and isolated-HOME runner. Include unknown variants, provider prefixes, snapshots, exact tier boundaries and zero-token/cache cases in affected regressions. Confirm prices and windows in both installed published data and canonical source, and identify any unpublished dependency needed by Lens.

```bash
pnpm run build:test
node --import ./test/helpers/isolated-home.mjs --test --experimental-test-isolation=none \
  dist-test/test/{models,tokenizer,tokens,ppq-pricing,usage-accounting}.test.js
```

Use reload fixtures to check refreshed context limits and health metadata while preserving historical costs and privacy retention. A new catalog price alone does not justify repricing earlier requests.

When shared data changes, pack the canonical build and run the full Lens backend suite against it in an isolated installation, in addition to the published dependency. A model-only subset misses price assumptions in provider and store tests. Keep the normal manifest and registry resolution unchanged until publication. Lens model tests verify delegation to the shared estimator; exact provider prices belong in Contextio's catalog tests.
