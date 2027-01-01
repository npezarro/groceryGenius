import { z } from "zod";

/**
 * An array schema whose length limit is checked before any element is validated.
 *
 * `z.array(item).max(n)` on zod 3 still validates every element and records an
 * issue for each bad one, so memory grows with the length of the array the
 * client sends, not with `n`. This rejects an oversized array in O(1) first,
 * then validates the elements of an array that is within the limit.
 */
export function boundedArray<T extends z.ZodTypeAny>(item: T, max: number, min = 0) {
  return z
    .unknown()
    .superRefine((value, ctx) => {
      if (Array.isArray(value) && value.length > max) {
        ctx.addIssue({
          code: z.ZodIssueCode.too_big,
          maximum: max,
          type: "array",
          inclusive: true,
          message: `Array must contain at most ${max} element(s)`,
          fatal: true,
        });
      }
    })
    .pipe(z.array(item).min(min).max(max));
}
