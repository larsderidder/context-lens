---
name: refresh-usage-accounting
description: Refresh provider usage parsing and token/cost accounting in Context Lens and Contextio. Use for incorrect cached usage, reasoning or streaming totals, requested/served model differences, or a token and pricing data refresh.
---

# Refresh usage accounting

Use the accounting rows in [the data checklist](../refresh-context-lens/SKILL.md).

## Owners and sources

| Surface | Implementation |
|---|---|
| Provider usage extraction | Contextio `packages/core/src/response.ts`; Lens `src/lhar/response.ts` |
| Context estimates and billed costs | Lens `src/core/parse.ts`, `src/core/tokens.ts`, `src/server/store.ts`, `src/server/ppq-pricing.ts` |
| Retained and displayed values | Lens `src/importers/`, `src/server/projection.ts`, `src/lhar/`, UI cost/token consumers |

Compare current [OpenAI usage/caching](https://developers.openai.com/api/docs/guides/prompt-caching), [Anthropic usage](https://platform.claude.com/docs/en/build-with-claude/streaming) and [Gemini GenerateContent](https://aistudio.google.com/api-reference/generate-content) documentation with each maintained parser's contract and callers.

For each usage shape, establish whether counts include cache reads/writes, whether lifetime splits overlap, whether stream snapshots are cumulative and which terminal event is authoritative. Preserve omitted versus explicit-zero values. Separate context size from billed usage and requested model identity from the model returned after an alias redirect.

Exclude opaque provider reasoning/signatures from plaintext estimates while retaining ordinary structured tool output. Keep approximate composition distinct from API-reported totals. Include auxiliary calls, such as Pi session titles using another model, in pricing checks.

## Apply and validate

Use synthetic fixtures to verify count extraction, cost calculation, persistence/reload, projection and LHAR output. Exercise affected UI consumers when accounting changes. Preserve historical costs and privacy retention; an unknown price must not become zero or a known subtotal presented as a complete bill.

Run affected response, tokenizer, token, usage-accounting and pricing tests in their owners. Record unsupported usage/pricing dimensions as unresolved. Keep transport, launch configuration and session-grouping changes in separate tasks.
