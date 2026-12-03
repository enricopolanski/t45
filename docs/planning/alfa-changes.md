# Alfa: what PR 57 changes on production

## Baseline

- **Compared:** the local Alfa instance (`.t45/alfa-clerk-benchmark.Oupi26`, 3 Dec, schema 39) against the production backup of 2 Dec 2026, 11:00 UTC (schema 36).
- **Configuration matches production** for workflows (53 versions), projects, collections, capabilities, agents (scripts included) and automations. The only differences:
  - "Product information extractor" is archived locally only.
  - One user's locale (local `en`, production `de`).
  - One extra pricing recalculation on a local ticket.
  - The local benchmark rows.
- So nothing configured locally has to be copied to production. What changes for Alfa comes from the code in PR 57.

## Affected on production

**Product evaluation**, version 51: 5 open tickets and 3 cancelled ones. Its steps:

- Data extraction and collection
- Market analysis
- Price and margin proposal: the script "Alfa pricing calculation", with `review: true`
- Management decision

"Variant pricing from competitor prices" has no previews or calculators and is unaffected.

## Changes Alfa will notice

### 1. Preliminary prices disappear

- The board no longer shows "Preliminary results" cards, the step page no longer shows price history, and there is no preview page during Market analysis.
- Production's pricing calculator still stores `previewColumns`: Product variant, Proposed unit price, Margin per unit. These are ignored from now on, along with the script's `preview.*` and `history.*` labels.
- Pricing is now calculated only once the Price and margin proposal step is active, not during Market analysis.

### 2. Open competitor offers no longer block Market analysis

- The pricing calculator reads `market_analysis.competitor_products` with `includeProposals: true`. So Market analysis can be marked done while competitor offers are still proposed.
- Those offers move on as candidates. The pricing step lists them with their fit score, why they fit or don't, and a comparison. The reviewer removes the ones that don't fit there.

### 3. Blocking: the pricing script ignores candidates

- **Cause:** production's "Alfa pricing calculation" agent (`9d247d0b-…`) only reads proposed offers in preview mode. In `report.mjs`, `getOffer(record, isPreview)` returns nothing for `status === "proposed"` unless `isPreview` is set, and `calculate.mjs` reads `isPreview` from `$review`.
- **Effect:** scripts no longer receive `isPreview`. Every candidate from point 2 is silently dropped, and prices are calculated from confirmed offers only. Since Market analysis no longer forces proposals to be decided, offers left open simply stop counting.
- **Fix:** every offer that reaches the pricing step now counts as confirmed. People remove the ones that don't fit on that step, instead of confirming them on Market analysis. The script's preview branches are deleted.
  - Fixed script: `~/personal/scrapes/pricing/candidates-confirmed/after/`. The production original is in `before/`, and `after/agent-files.json` is the agent's files value.
  - **Local instance:** already applied.
  - **Production:** not applied yet; it goes in with the deploy.
- **Checked on real local tickets:**
  - With 48 open offers and none confirmed, every article gets a market limit, where the old script found no comparison.
  - Three tickets whose offers were all confirmed give identical output before and after.

### 4. Known problem: unlinking a candidate on Market analysis

Candidates show as linked offers on Market analysis, but unlinking one there doesn't remove it: it reappears, and other candidates can get stored as linked. Until that is fixed, remove candidates on the pricing step.

### 5. Open pricing steps recalculate once

- The deploy changes what the scripts receive, so the open tickets' pricing steps calculate once more: one runner job per open ticket, 5 at most.
- On 2 Dec, no ticket held an approved calculation, so no approval is lost.

### 6. Competitor Products browses faster

- Opening the collection with its five filter menus, filtering and paging drop from seconds to milliseconds.
- For about 45 minutes after the deploy, the indexes build in the background and searches work as before meanwhile.
- Menu counts become exact: the old search projection was missing 88 of the 425,985 records.

### 7. New for admins

Settings › AI Team › Benchmarks compares agents, models and effort levels on saved cases, including cases recorded from real ticket runs.

## Before the deploy

1. Back up production. Migrations 038–040 run on startup.
2. Apply the fixed "Alfa pricing calculation" script to production (point 3). Locally it is done.
3. Tell the Alfa team:
   - Preliminary prices are gone.
   - Open offers no longer hold up Market analysis; they are reviewed on the pricing step.
   - Remove candidates on the pricing step, not on Market analysis.
