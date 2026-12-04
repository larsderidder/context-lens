---
name: refresh-context-lens
description: Refresh Context Lens model facts, token estimates and cost accounting. Use for stale prices or limits, missing model data or incorrect token counts. Coordinates model data and usage accounting.
---

# Refresh Context Lens data

Run from the repository root. Read both linked skills and account for each row below, including unchanged rows.

## Baseline and scope

Inspect Git state in Lens and canonical Contextio. Identify the installed `@contextio/core` version and distinguish it from unpublished local source.

This refresh covers model facts, token counts and costs. Dependency/runtime upgrades, tool launch configuration, session grouping and general capture changes are separate work. Record related observations without expanding the refresh into those tasks.

## Coverage checklist

| Check | Procedure |
|---|---|
| Model IDs, snapshots, aliases and retired models | [Model data](../refresh-model-data/SKILL.md) |
| API/subscription context windows and output limits | Model data |
| Input/output prices, cache rates, lifetimes and tiers | Model data |
| Provider-specific pricing feeds and failure behavior | Model data |
| Tokenizer selection, vocabulary support and image/reasoning estimates | Model data |
| Catalog provenance and cross-catalog comparisons | Model data |
| Usage fields, caching, reasoning, explicit zeroes and stream totals | [Usage accounting](../refresh-usage-accounting/SKILL.md) |
| Requested versus served model and context versus billed tokens | Usage accounting |
| Persisted usage/limits and historical cost retention | Both |
| Token/cost consumers in imports, projections, UI and LHAR exports | Usage accounting |

Record `checked`, `updated` or `blocked` per row, with the supporting source and check. Keep unknown values explicit when authoritative facts are unavailable.

## Validation

Run affected model/token/usage/pricing tests. Check canonical source and the installed published dependency separately. Validate required unpublished changes in an isolated consumer and identify the publication dependency. Summarize changed facts, failed checks and blocked sources in the session.
