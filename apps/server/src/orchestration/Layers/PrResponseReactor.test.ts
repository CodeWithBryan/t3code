import { describe, expect, test } from "vitest";

import { parseAiResponse } from "./PrResponseReactor.ts";

describe("parseAiResponse", () => {
  test("extracts replies from structured response", () => {
    const response = `
### Reply to [comment-id:100]
Fixed the null check on line 42.

### Reply to [comment-id:200]
This is intentional - the function handles both cases.
    `.trim();
    const replies = parseAiResponse(response);
    expect(replies).toHaveLength(2);
    expect(replies[0]!.commentId).toBe(100);
    expect(replies[0]!.body).toContain("Fixed the null check");
    expect(replies[1]!.commentId).toBe(200);
    expect(replies[1]!.body).toContain("This is intentional");
  });

  test("returns empty for unstructured response", () => {
    expect(parseAiResponse("Just a plain response")).toEqual([]);
  });

  test("handles response with only one reply", () => {
    const response = "### Reply to [comment-id:42]\nDone.";
    const replies = parseAiResponse(response);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.commentId).toBe(42);
    expect(replies[0]!.body).toBe("Done.");
  });

  test("ignores text before the first reply header", () => {
    const response = `
Some preamble text here.

### Reply to [comment-id:10]
The actual reply body.
    `.trim();
    const replies = parseAiResponse(response);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.commentId).toBe(10);
    expect(replies[0]!.body).toBe("The actual reply body.");
  });

  test("handles empty body between headers", () => {
    const response = `### Reply to [comment-id:1]

### Reply to [comment-id:2]
Second reply.`;
    const replies = parseAiResponse(response);
    expect(replies).toHaveLength(2);
    expect(replies[0]!.commentId).toBe(1);
    expect(replies[0]!.body).toBe("");
    expect(replies[1]!.commentId).toBe(2);
    expect(replies[1]!.body).toBe("Second reply.");
  });

  test("handles multiline reply bodies", () => {
    const response = `### Reply to [comment-id:55]
First line.

Second paragraph with more detail.

- A bullet point
- Another bullet point`;
    const replies = parseAiResponse(response);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.commentId).toBe(55);
    expect(replies[0]!.body).toContain("First line.");
    expect(replies[0]!.body).toContain("Second paragraph");
    expect(replies[0]!.body).toContain("- A bullet point");
  });

  test("returns empty for empty string", () => {
    expect(parseAiResponse("")).toEqual([]);
  });
});
