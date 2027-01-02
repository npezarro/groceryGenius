# Request array limits

- **Use `boundedArray(item, max, min = 0)` from `server/lib/bounded-array.ts` for arrays in request schemas**, not `z.array(item).max(max)`. On zod 3 the latter still validates every element and records an issue for each bad one, so memory grows with the length the client sends. `boundedArray` rejects an oversized array before looking at any element.
- Limits in `server/routes.ts`: shopping list `items` 500, `/api/trip-plans` `items` 500, `/api/ai/organize-list` `items` 200, receipt `parsedItems` 200.
