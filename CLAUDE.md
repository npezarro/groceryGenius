# Grocery Genius

## Stack
- Vite + React (TypeScript), Tailwind CSS
- Express backend, Drizzle ORM, PostgreSQL
- Vitest for testing

## Commands
- `npm run build:deploy` — production build (sets BASE_PATH, runs Vite + esbuild + verify-build)
- `npm run dev` — dev server on port 5000
- `npx vitest` — run tests

## Fonts
- **Self-hosted** via `@fontsource` (no CDN). Imports in `client/src/main.tsx`.
- Fraunces (headings) + IBM Plex Sans (body), weights 400-700.
- To add a font: `npm install @fontsource/<name>`, import weight CSS in `main.tsx`.

## Architecture
- **Base path**: `/grocerygenius`
- **Port**: 8080 (production), 5000 (dev)
- **PM2 process**: grocerygenius (id 4)
- **Deploy**: production VM via Apache ProxyPass to localhost:8080 (see privateContext/infrastructure.md)
- **Database**: local PostgreSQL via DATABASE_URL
- **Required env**: SESSION_SECRET, DATABASE_URL; optional: ADMIN_KEY, MAPBOX_ACCESS_TOKEN, CLAUDE_BRIDGE_URL (AI features), DEFAULT_ZIP (default: `94118`), PRICE_FRESHNESS_DAYS (default: `21`), CODEX_MERCHANT_VISION (set to `1` to enable Codex vision merchant tier in the batch importer; requires `codex` CLI installed and authed on the host)

## Pipeline Adapter Gotchas
- **External data fields are not always strings.** Grocery API responses return prices, sizes, and names as `number | null | undefined` even when typed as `string`. Always wrap with `String(x)` before calling `.match()`, `.toLowerCase()`, `.trim()`, or any string method. Add a null-check first: `if (!x) return undefined;`. Failing to do this causes `TypeError: x.match is not a function` crashes in the normalizer/validator pipeline.
- **Pattern:** `const str = String(x); const match = str.match(/pattern/);` — not `x.match(/pattern/)`.
- **Prices may arrive as strings.** API responses sometimes return prices as string values (e.g., `"4.99"` instead of `4.99`). Always wrap with `Number(x)` before arithmetic or comparison. Pattern: `const price = Number(item.price); if (isNaN(price) || price <= 0) continue;`
- Files where these patterns apply: `adapters/traderjoes.ts`, `adapters/kroger.ts`, `adapters/safeway.ts`, `normalizer.ts`, `validator.ts`, `pipeline/index.ts`.

## Scheduler
- `server/pipeline/scheduler.ts` runs adapters every 6 hours (00:15, 06:15, 12:15, 18:15).
- **Single-instance guard:** On startup, scheduler checks `NODE_APP_INSTANCE !== "0"` and exits early if true. This prevents duplicate runs when PM2 operates in cluster mode. If logs show "Skipping start on instance N", that is expected behavior, not a bug.
- **Crash-loop double-trigger guard:** A 30-minute time-based guard prevents the pipeline from double-triggering during crash-loop recovery. PM2 restarts the process rapidly during crashes; without this guard, each restart fires the cron handler again. The guard checks both a `lastRunMinute` memory variable (per-minute dedup) and `getRecentRuns()` DB check (30-minute window). Source: commits a385992, 8469e20, 7feace1 (2026-05).
- **Memory limit:** Node heap capped at 512MB via `--max-old-space-size=512` (set in both `package.json` start command and `ecosystem.config.cjs` `node_args`). PM2 `max_memory_restart` must be set to `500M` or higher; a value below the heap limit (e.g. 300M) causes a restart storm because RSS naturally exceeds that threshold during normal operation with 257K+ price rows in the DB.

## Post-Deploy Verification

After deploying to the VM, verify within 30 seconds:
1. `pm2 show grocerygenius` — confirm status is `online`, uptime climbing, no restart spikes.
2. `curl -s -o /dev/null -w "%{http_code}" https://$DEPLOY_DOMAIN/grocerygenius/` — confirm HTTP 200 (domain from privateContext/infrastructure.md).
3. `pm2 logs grocerygenius --lines 20` — scan for errors or crash loops.
4. If `package.json` or `package-lock.json` changed, run `npm install` on the server before restarting.
5. Deploy after every change. Do not accumulate commits without deploying. Stale builds cause chunk mismatch errors.

## Zod Validation in Express/API Routes

groceryGenius uses Zod for input validation across `server/routes.ts`, adapter responses, and CSV import. Every route that parses input with `.parse()` **must** catch `ZodError` and return a 400 response. Without this, validation failures bubble up as unhandled exceptions → 500 Internal Server Error, hiding the real problem from the client.

```typescript
import { ZodError } from "zod";

try {
  const data = mySchema.parse(req.body);
  // ... handle request
} catch (error) {
  if (error instanceof ZodError) {
    return res.status(400).json({ error: "Validation failed", details: error.errors });
  }
  throw error; // re-throw non-validation errors
}
```

groceryGenius previously had this exact gap on a single endpoint while all others were correct. When adding a new Zod-validated endpoint, always include the `ZodError` catch. When auditing, search for every `.parse(` and confirm each call site handles `ZodError`.

## Testing

groceryGenius uses Vitest (`npx vitest` / `npm test`). Test rules tuned for this codebase:

- **Bug fixes:** Write a regression test that fails without the fix, passes with it. The fix goes in the code; the test goes in the suite so the *class of bug* never returns.
- **Cross-layer invariant tests are the highest-value type here.** This repo has documented invariants between pipeline → database → API → UI. Examples:
  - Pipeline-created stores must have `lat`/`lng` (trip planner filters on `WHERE lat IS NOT NULL`).
  - Price records must include `unit` (UI formats `$2.99/lb`; missing unit shows `$2.99` with no context).
  - Price-history API responses must include `storeName` (UI sparkline depends on it).
  - Shopping-list items must roundtrip through JSON.parse(JSON.stringify(items)) without losing fields.
  Name invariant tests after the boundary they guard (`pipeline-stores.test.ts`, `price-display.test.ts`, `trip-planner.test.ts`).
- **Pipeline adapter tests must use String(x)/Number(x) coercion** when fabricating fixtures, matching the production adapter contract documented in "Pipeline Adapter Gotchas" above. Tests that hand-write typed fixtures hide the real bug class (external APIs returning unexpected types).
- **Don't mock the database.** Mock/prod divergence is the #1 source of false-green tests. Hit a real test DB or use the same Drizzle schema definitions the application uses — do not duplicate DDL inline in tests (silent fixture schema drift).
- **Test glob quoting on CI:** Use a flat glob (`test/*.test.ts`) or let Vitest discover via config. Single-quoted `**/*.test.ts` does not expand on GitHub Actions because globstar is off by default.
- **CI uses Node 22** (current LTS). Don't pin Node 20 — it reached EOL April 30, 2026.

## Trip Planner: `matchItems` is many-to-one, so the dedupe lives at the resolver

`matchItems()` (`server/lib/trip-planner.ts`) resolves list names with exact-then-fuzzy
substring matching against a catalog of verbose product names, so several list entries
routinely collapse onto ONE product (`"chicken"` + `"chicken breast"` → `"Chicken Breast,
Boneless Skinless"`). Everything downstream is additive per entry and assumes each catalog
item appears once: `buildPlan` totals and line items, `scorePlans` (normalises on
`totalCost`), and `coverage`. A `map().filter(nonNull)` reads as one-to-one but is not, so
the dedupe (keyed on `id`) lives in `matchItems` itself, not in callers. Keep the
deterministic path and the AI `smartMatch` merge in `server/routes.ts` consistent: both must
return each catalog item at most once. Regression tests: `trip-planner.test.ts` ("returns
each catalog item at most once", "matchItems → buildPlan"). PR #219.

## AI Features (alt-account Claude bridge)

AI features route through `grocerygenius-bridge` (`~/repos/grocerygenius-bridge`,
github npezarro/grocerygenius-bridge), a Docker container fronting the alt
Anthropic account — never the primary. Mirrors shopper/foodie/travel/runeval.

- **Why alt account:** Grocery Genius is public with open text fields (meal-plan
  input). Isolates billing/rate limits and shrinks prompt-injection blast radius.
- **Wiring:** `server/lib/ai-bridge.ts` POSTs `{prompt, model}` with the
  `x-bridge-secret` header to `CLAUDE_BRIDGE_URL` (`http://127.0.0.1:3098` via the
  reverse SSH tunnel). Falls back to `AIUnavailableError` (503) when unset.
- **Models:** Haiku default, Sonnet max. Opus is disallowed at the bridge.
- **Grounding rule:** AI structures/judges REAL data; it must not invent prices.
  Feature functions in `server/lib/ai-features.ts` take DB data as input and
  validate every parsed field against the source set before returning.
- **Endpoints:** `POST /api/ai/meal-plan` (text→list), `POST /api/ai/substitutions`
  (grounded cheaper swaps), `GET /api/ai/deals` (active promos + AI blurb),
  `POST /api/user/receipts/:id/parse` (tesseract OCR → `parseReceiptText`),
  `GET /api/ai/status` (enabled flag). Trip planner takes `smartMatch: true` to
  AI-map unmatched items to catalog names.
- **Receipt OCR:** `server/lib/ocr.ts` shells out to the `tesseract` binary
  (must be installed on the host: `apt-get install tesseract-ocr`). The bridge is
  text-only, so photos become text via OCR first, then the model structures them.
- **Data strategy:** Receipt ingest is the price-acquisition path for stores that
  can't be scraped from the VM IP (Safeway/Target/Costco/Whole Foods — anti-bot
  or client-rendered). Scraping covers Kroger(FoodsCo)/Trader Joe's/BLS.

## Store Directory + Receipt Ingestion

The app is designed to be useful BEFORE dense pricing exists. Receipts are
first-class community data.

- **Directory** (`GET /api/store-directory`, `StoreDirectory` UI): nearby stores,
  each with anonymized community receipt **data points** (items bought, discounts,
  location, date). Never exposes userId or the receipt image. Sorted: stores with
  data first, then distance (if coords) else coverage.
- **Receipt data points**: `receipts.parsedItems` + `store_location` column.
  `parseReceiptText` captures discounts + location. **Price is optional** — an item
  with no captured price still becomes a data point; price rows are only written
  when a price > 0 exists.
- **Batch importer** `server/scripts/import-receipts.ts`: OCR → AI parse → tie to a
  store (match existing, else create from the printed location) → anonymized receipt
  (system user `community-receipts`, no image) + price rows. Idempotent (skips a
  duplicate store+date+itemcount). Run from the app dir:
  `./node_modules/.bin/tsx server/scripts/import-receipts.ts <folder>`.
  - **Merchant identification:** When `CODEX_MERCHANT_VISION=1`, `codexMerchant` is the **authoritative** source — it always runs (regardless of whether the text parse found a name) and overrides the text-parse result when it returns a confident merchant name (e.g., "Costco Wholesale #475, South SF"). When disabled or when Codex returns null, the text-parse name is kept. WSL host only — `codex` CLI is not available on the VM.
- **OCR** (`server/lib/ocr.ts`): EXIF auto-orient + tesseract OSD rotation (phone
  receipts are rotated), psm 4. Host needs `tesseract-ocr` + `imagemagick`.
- **AI list organizer** (`POST /api/ai/organize-list`): groups any list into store
  aisles in shopping order. Needs no price data.

## Price Directory + My Receipts (generic, not grocery-only)

The app tracks prices across ANY store/restaurant type, not just grocery. The
receipt parser and bridge context are store-type-agnostic.

- **Price directory** (`PriceDirectory` UI): fuzzy store search → pick a location
  (if a chain has several) → per-item table showing **latest price, when it was
  last reported, and report count**. Endpoints: `GET /api/stores/search?q=`
  (grouped by chain name with locations + coverage/report counts),
  `GET /api/stores/:id/prices` (`storage.getStoreItemAggregates`: latest price via
  `array_agg(... ORDER BY captured_at DESC)[1]`, `max(captured_at)`, `count`).
- **My Receipts** (`MyReceipts` UI, signed-in only): a user's own uploads with
  inline correction of store name, location, date, items, and prices. `PUT
  /api/user/receipts/:id` edits metadata + parsedItems (price optional).
  Community-imported receipts are owned by `community-receipts`, so they never
  appear in a real user's My Receipts.

## Session Cookie Hygiene on a Shared Domain

This app is served under the `/grocerygenius` base path on a domain it shares with several
other apps, and it authenticates with `express-session` (`server/index.ts`, `server/auth.ts`).
Two cross-cutting rules from `agentGuidance/guidance/auth-basepath.md` apply to any session
cookie set here:

- **The session cookie needs a unique name.** `express-session` defaults to `connect.sid`.
  Every other Express app on the same domain defaults to the same name, so signing into one
  silently overwrites the session of the other. Set an app-specific `name` (e.g.
  `grocerygenius.sid`) in the `session({ ... })` config.
- **Scope the cookie `path` to the app's base path**, not `/`. With the default `path: "/"`
  the browser attaches this cookie to requests for every app on the domain. Once roughly
  8-10 apps do that, the combined `Cookie:` header exceeds the reverse proxy's default
  header-field limit (8190 bytes) and the origin starts returning
  `400 Bad Request — Size of a request header field exceeds server limit` for *every*
  request, including ones that have nothing to do with this app. Set
  `cookie.path` to `process.env.BASE_PATH || "/"` so the cookie is only sent to this app's
  own subtree. This is safe here because every route the client calls (pages, `/assets/*`,
  `/api/*`) already lives under that prefix.
- **Do not change the cookie name or path without re-testing sign-in.** Renaming the cookie
  invalidates existing sessions, and a path scoped one level too deep leaves pages rendering
  fine while login silently fails.

### Verify Auth in Post-Deploy Checks

Extending the post-deploy verification above: an HTTP 200 on the app root does **not** prove
auth works — a broken session cookie leaves every public page rendering normally while login
is dead. After any deploy that touches `server/index.ts`, `server/auth.ts`, session config,
`SESSION_SECRET`, or the base path, exercise the real flow end to end: log in, then hit an
endpoint behind `requireAuth` (e.g. `GET /api/user/receipts`) with the returned cookie and
confirm it returns data rather than a 401. Do this before declaring the deploy complete.

## grocerygenius binds port 8080 only after its startup scrape pipeline finishes (~2 min), so a post-deploy 503 is expected
After 'pm2 restart grocerygenius', PM2 reports the process online within seconds but the app does NOT listen on 8080 until its startup price pipeline has run every adapter (Kroger, Trader Joe's, Safeway, Whole Foods, BLS) and seeded. That took ~2 minutes on 2026-08-10. During that window /grocerygenius/ returns 503 from Apache and 'ss -lptn | grep 8080' shows nothing, which looks exactly like a crashed deploy.

How to tell the difference: tail ~/.pm2/logs/grocerygenius-out.log and wait for the line '[express] serving on port 8080'. The pipeline's own noisy output ('[traderjoes] GraphQL errors', '[wholefoods] SKIPPED') is normal scraper churn, not a crash. Do not roll back or restart again on the first 503; poll for up to ~3 minutes.

## `matchItems()` is many-to-one; dedupe lives at the resolver, not each caller (PR #219)

`matchItems()` (`server/lib/trip-planner.ts`) maps each shopping-list name to a catalog item (exact match, then fuzzy substring either direction). Two different list names can resolve to the same catalog item — the live catalog carries verbose product names, so short entries routinely collapse onto the same product (`"chicken"` and `"chicken breast"` both resolve to `"Chicken Breast, Boneless Skinless"`). Without a dedup guard, `buildPlan()` prices every matched entry it's handed, so the collapsed product got added to `totalCost` twice (a $14.48 basket reported $24.47), listed twice in the plan, and — because `scorePlans()` normalises on `totalCost` — the inflated plan ranked *below* a genuinely worse one.

The AI `smartMatch` merge path (`server/routes.ts`) already deduped by `id`; only the deterministic `matchItems` path lacked the guard. Fixed by filtering the matched list so each catalog item appears at most once (keyed on `id`, falling back to object identity), preserving first-occurrence order.

**When touching `matchItems`, `smartMatch`, or any new matcher that maps a list of strings onto the catalog:** verify it dedupes before its output reaches an additive consumer (cost totals, line-item lists, coverage ratios). General pattern: `agentGuidance/guidance/code-review.md` ("A many-to-one resolver must dedupe before an additive accumulator consumes it").

The repo's own CLAUDE.md post-deploy check says to curl for HTTP 200 'within 30 seconds', which is wrong for a cold restart and will make a healthy deploy look failed.

## learnings-pass documented an unmerged PR's fix as done in CLAUDE.md
doc-sync run #34 (2026-09-15, groceryGenius): the only in-window commit (4efa7dc, PR #220 'Claude Learnings 1228', auto-merged by claude-auto-merger at 15:47:56Z) added a CLAUDE.md section stating matchItems() in server/lib/trip-planner.ts was 'Fixed by filtering the matched list so each catalog item appears at most once' (citing PR #219). Checked PR #219 directly (gh pr view 219): state OPEN, mergedAt null, opened 14:20:33Z same day, still unreviewed/unmerged over 90 minutes later. Read server/lib/trip-planner.ts on main directly: matchItems() (line 279) has no dedup logic at all -- CLAUDE.md's claim is currently false on main. Root cause: the learnings-pass/autonomousDev pipeline that authored the CLAUDE.md doc commit did not verify the PR it was documenting had actually merged before describing the fix as complete, the same reachability gap doc-sync itself hit repeatedly (see this file's run #5-8, #16 entries) but on the DOCUMENTING side rather than the DIGEST side. This is worse than the usual drift direction (undocumented code) because it makes CLAUDE.md actively wrong, not just incomplete, and append-only doc-sync rules forbid correcting it without a human/automated recheck once #219 merges. No CLAUDE.md PR was opened for this doc-sync run since there is no missing documentation to add; instead this should be checked again once PR #219 resolves (merge -> claim becomes true, no action needed; close/abandon -> CLAUDE.md needs a follow-up correction, which is out of doc-sync's append-only scope and needs a human or a dedicated correction pass). Lesson for any pipeline that writes CLAUDE.md fix-descriptions from a PR body/mission context: verify the PR's mergedAt is non-null (or the commit is git merge-base --is-ancestor'd into the default branch) before describing a fix as done, not just that a PR exists.

## Public API Engine: owner vs public AI requests (PR #226)

AI bridge calls are now tagged by who they're for. `server/lib/bridge-requester.ts`
exports `requesterFor(email)` (`"owner" | "public"`), checked against `OWNER_EMAILS`
(comma-separated env var; this public repo ships no default -- unset means every user is
public, which fails safe since owner jobs would never silently bill the API credits).
`server/routes.ts`'s `bridgeRequesterOf(req)` resolves it from the signed-in user and
threads it through `generateTripPlans` / `matchItemsAI` / the AI feature functions in
`server/lib/ai-features.ts` down to `server/lib/ai-bridge.ts`, which forwards it to the
`grocerygenius-bridge` container.

- **Why:** the bridge runs owner jobs on the Claude subscription and public jobs on the
  Claude API credits, and stops serving public jobs once those credits run out.
- **402 handling:** a new `AIPausedError` (`ai-bridge.ts`) is caught in `handleAIError` and
  returned as HTTP 402 with the message "Public AI access is paused for now because this
  month's usage budget is used up. Please check back later."
- Same `bridge-requester.ts` pattern (verbatim except the `OWNER_EMAILS` default) shared
  with `runeval`/`shopper`; the engine that actually runs public jobs on the API lives in
  the bridge containers, not this repo.

## Post-Deploy Verification: Additional Checks

Extends the Post-Deploy Verification steps above (from `agentGuidance/guidance/deployment.md`):

- **Confirm the restart actually cycled the process.** `pm2 restart grocerygenius` (including the one inside `deploy.sh`) can exit 0 without restarting anything when PM2's name-to-id metadata is stale, leaving the old server running. "Uptime climbing" does not catch this, since a process that never restarted also has climbing uptime. Compare `restart_time` / PID before and after and confirm the uptime is small (then allow for the ~2 minute cold-start bind described above). If PM2 reports `Process <id> not found`, recover with `pm2 delete grocerygenius`, then start it again from its PM2 ecosystem config on the server, then `pm2 save`.
- **The production domain sits behind a CDN edge cache.** HTML can be served from the edge for about 60s and static `.js`/`.css` for up to 4 hours, so a post-deploy curl can validate the OLD deploy. Read the `cf-cache-status` header (want `MISS`, `DYNAMIC`, or `EXPIRED`) before trusting the result, and fetch assets without a cache-busting query string, because that is how browsers request them.
- **UI change: screenshot before and after.** For any deploy with a visual change, run the `project-screenshots` `shoot.sh` tool with `--before <urls>` before deploying and with `--commit <sha> --note "<what changed>" <urls>` after. Read the after shots yourself: an error page or login wall in a shot is a failed deploy. Skip for changes with no UI.

## Testing: Per-Item Gates, LIKE Escaping, and Serving Builds

Additional rules from the Rule Digest in `agentGuidance/guidance/testing.md` that apply directly to this codebase:

- **Test a per-item gate with a MIXED list.** The trip planner's AI fallback once checked membership in the set of already-matched product names instead of re-testing the current list entry, so as soon as any entry matched deterministically the gate read "nothing left to match" for the whole list and `smartMatch` never ran. An all-match or all-miss test list cannot catch this. Any test of `unmatchedNames`, `smartMatch`, or a similar per-item filter must use a list with at least one deterministic hit and one miss, and assert the fallback still runs on the miss.
- **The `LIKE ... ESCAPE` helper must escape the escape character itself.** `server/lib/escape-like.ts` correctly uses the class `[\\%_]`. Do not narrow it to `[%_]`: a live `\` in user input then consumes the next character, turning a literal search into a false negative or re-enabling a `%` wildcard. Every `ILIKE` built from user input (`server/storage.ts` store and item search) must go through this helper, and a regression test should search for a term containing `\`, `%`, and `_` literally.
- **Do not browser-check a build served from inside `.claude/worktrees/`.** Express's `res.sendFile` (used for the SPA fallback in `server/vite.ts`) ignores dotfile path segments by default, so a build run from a worktree path serves `/` and every `/assets/*` file fine but 404s every client-side deep link. That looks exactly like a broken catch-all route. Copy `dist/` to a plain path outside any dot-directory before serving it, and do not debug the fallback route first.

## Failed Loads and Error Responses

From the Rule Digest in `agentGuidance/guidance/code-review.md`:

- **A failed load is its own UI state, never the empty state.** A `useQuery` call that reads only `data` and `isLoading` renders a 5xx or network failure as "No receipts yet", "No price data reported here yet", or "No matching stores" (`my-receipts.tsx`, `price-directory.tsx`), which is a false claim about the data. Read `isError` too, gate the empty state on it, and offer a retry via `refetch`. The shared `queryClient` sets `retry: false`, so a single transient failure is enough to trigger this.
- **Do not turn a failed response into an empty result inside `queryFn`.** `if (!res.ok) return []` (`price-comparison.tsx`) hides the failure from `isError` as well. Throw instead. Test each list with a 500, a genuinely empty 200, and a retry that succeeds.
- **Do not send raw exception text in a 5xx body.** `error.message` from the database driver, the geocoder, or the pipeline can carry internal paths, hostnames, or query text. Log the detail server-side and return a fixed message. Applies to route `catch` blocks in `server/routes.ts` and the final error handler in `server/index.ts`; intentional 4xx validation messages can stay specific.

## Request array limits
Before adding or changing an array in a request schema, read `docs/claude/validation.md` (use `boundedArray`, not `z.array().max()`).
