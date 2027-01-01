import { describe, it, expect } from "vitest";
import { z } from "zod";
import { boundedArray } from "../lib/bounded-array";

describe("boundedArray", () => {
  it("rejects an oversized array without validating its elements", () => {
    let elementChecks = 0;
    const item = z.string().refine((s) => {
      elementChecks++;
      return s.length > 0;
    });
    const schema = z.object({ items: boundedArray(item, 200, 1) });

    const result = schema.safeParse({ items: new Array(100_000).fill("") });

    expect(result.success).toBe(false);
    expect(elementChecks).toBe(0);
    expect(result.error!.issues).toHaveLength(1);
    expect(result.error!.issues[0].code).toBe("too_big");
    expect(result.error!.issues[0].path).toEqual(["items"]);
  });

  it("validates each element of an array within the limit", () => {
    const schema = boundedArray(z.string().min(1), 200);
    expect(schema.parse(["milk", "eggs"])).toEqual(["milk", "eggs"]);
    expect(schema.safeParse(["milk", ""]).success).toBe(false);
  });

  it("accepts exactly max elements", () => {
    const schema = boundedArray(z.string(), 3);
    expect(schema.parse(["a", "b", "c"])).toHaveLength(3);
    expect(schema.safeParse(["a", "b", "c", "d"]).success).toBe(false);
  });

  it("enforces the minimum length", () => {
    const schema = boundedArray(z.string(), 10, 1);
    expect(schema.safeParse([]).success).toBe(false);
  });

  it("rejects a non-array and works with .optional()", () => {
    const schema = z.object({ items: boundedArray(z.string(), 10).optional() });
    expect(schema.safeParse({ items: "milk" }).success).toBe(false);
    expect(schema.parse({})).toEqual({});
  });
});
