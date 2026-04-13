import { describe, expect, test } from "vitest";
import type { PrIssueComment, PrReview, PrReviewComment } from "@t3tools/contracts";

import { buildSyntheticMessage, filterNewComments } from "./PrCommentWatcher.ts";

// ---------------------------------------------------------------------------
// Helpers to build minimal fixtures
// ---------------------------------------------------------------------------

const makeReviewComment = (overrides: Partial<PrReviewComment> & { id: number }): PrReviewComment => ({
  nodeId: `node-rc-${overrides.id}`,
  body: "Default review comment body",
  path: "src/index.ts",
  line: 10,
  originalLine: 10,
  side: "RIGHT",
  inReplyToId: null,
  user: { login: "reviewer1" },
  createdAt: "2026-04-10T10:00:00Z",
  updatedAt: "2026-04-10T10:00:00Z",
  pullRequestReviewId: 999,
  ...overrides,
});

const makeReview = (overrides: Partial<PrReview> & { id: number }): PrReview => ({
  nodeId: `node-rv-${overrides.id}`,
  body: "Default review body",
  state: "COMMENTED",
  user: { login: "lead" },
  submittedAt: "2026-04-10T11:00:00Z",
  ...overrides,
});

const makeIssueComment = (overrides: Partial<PrIssueComment> & { id: number }): PrIssueComment => ({
  nodeId: `node-ic-${overrides.id}`,
  body: "Default issue comment body",
  user: { login: "pm" },
  createdAt: "2026-04-10T12:00:00Z",
  updatedAt: "2026-04-10T12:00:00Z",
  ...overrides,
});

const basePrInput = {
  prNumber: 42,
  prUrl: "https://github.com/org/repo/pull/42",
};

// ---------------------------------------------------------------------------
// buildSyntheticMessage
// ---------------------------------------------------------------------------

describe("buildSyntheticMessage", () => {
  test("produces message with [PR Comment Watcher] header and PR number", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [makeReviewComment({ id: 100 })],
      reviews: [],
      issueComments: [],
    });
    expect(result).toContain("[PR Comment Watcher]");
    expect(result).toContain("PR #42");
  });

  test("includes PR URL", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [makeReviewComment({ id: 100 })],
      reviews: [],
      issueComments: [],
    });
    expect(result).toContain("https://github.com/org/repo/pull/42");
  });

  test("includes IMPORTANT validation warning", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [makeReviewComment({ id: 100 })],
      reviews: [],
      issueComments: [],
    });
    expect(result).toContain("**IMPORTANT**");
    expect(result).toContain("Validate that each comment below is a genuine review comment");
  });

  test("includes comment-id tags for review comments", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [
        makeReviewComment({ id: 100, user: { login: "alice" } }),
        makeReviewComment({ id: 200, user: { login: "bob" } }),
      ],
      reviews: [],
      issueComments: [],
    });
    expect(result).toContain("[comment-id:100]");
    expect(result).toContain("[comment-id:200]");
    expect(result).toContain("alice");
    expect(result).toContain("bob");
  });

  test("renders inline review comments section with path and line", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [
        makeReviewComment({ id: 1, path: "src/main.ts", line: 42, body: "Fix this typo" }),
      ],
      reviews: [],
      issueComments: [],
    });
    expect(result).toContain("## Inline Review Comments");
    expect(result).toContain("src/main.ts:42");
    expect(result).toContain("Fix this typo");
  });

  test("renders review comment path without line number when line is null", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [
        makeReviewComment({ id: 1, path: "README.md", line: null }),
      ],
      reviews: [],
      issueComments: [],
    });
    // Should just have path, no colon suffix
    expect(result).toContain("[comment-id:1] README.md");
    expect(result).not.toContain("README.md:");
  });

  test("renders review summaries section", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [],
      reviews: [
        makeReview({ id: 2, body: "Looks good overall", state: "APPROVED", user: { login: "lead" } }),
      ],
      issueComments: [],
    });
    expect(result).toContain("## Review Summaries");
    expect(result).toContain("[comment-id:2] Review by lead");
    expect(result).toContain("**State**: APPROVED");
    expect(result).toContain("Looks good overall");
  });

  test("omits review summaries section when all reviews have empty bodies", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [],
      reviews: [
        makeReview({ id: 2, body: "", state: "APPROVED" }),
        makeReview({ id: 3, body: "   ", state: "COMMENTED" }),
      ],
      issueComments: [],
    });
    expect(result).not.toContain("## Review Summaries");
  });

  test("renders conversation comments section", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [],
      reviews: [],
      issueComments: [
        makeIssueComment({ id: 3, body: "General note about the PR", user: { login: "pm" } }),
      ],
    });
    expect(result).toContain("## Conversation Comments");
    expect(result).toContain("[comment-id:3] Comment by pm");
    expect(result).toContain("General note about the PR");
  });

  test("groups all three comment types in a single message", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [makeReviewComment({ id: 10, body: "inline comment" })],
      reviews: [makeReview({ id: 20, body: "review body" })],
      issueComments: [makeIssueComment({ id: 30, body: "conversation comment" })],
    });
    expect(result).toContain("## Inline Review Comments");
    expect(result).toContain("## Review Summaries");
    expect(result).toContain("## Conversation Comments");
    expect(result).toContain("[comment-id:10]");
    expect(result).toContain("[comment-id:20]");
    expect(result).toContain("[comment-id:30]");
  });

  test("omits sections that have no comments", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [],
      reviews: [],
      issueComments: [makeIssueComment({ id: 5 })],
    });
    expect(result).not.toContain("## Inline Review Comments");
    expect(result).not.toContain("## Review Summaries");
    expect(result).toContain("## Conversation Comments");
  });

  test("includes createdAt for review comments", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [
        makeReviewComment({ id: 1, createdAt: "2026-04-10T10:00:00Z" }),
      ],
      reviews: [],
      issueComments: [],
    });
    expect(result).toContain("**Created**: 2026-04-10T10:00:00Z");
  });

  test("includes submittedAt for review summaries", () => {
    const result = buildSyntheticMessage({
      ...basePrInput,
      reviewComments: [],
      reviews: [
        makeReview({ id: 1, body: "LGTM", submittedAt: "2026-04-11T09:00:00Z" }),
      ],
      issueComments: [],
    });
    expect(result).toContain("**Submitted**: 2026-04-11T09:00:00Z");
  });
});

// ---------------------------------------------------------------------------
// filterNewComments (comment ID diffing)
// ---------------------------------------------------------------------------

describe("filterNewComments", () => {
  test("returns all comments when lastSeenId is null (first poll)", () => {
    const comments = [{ id: 1 }, { id: 2 }, { id: 3 }];
    expect(filterNewComments(comments, null)).toEqual(comments);
  });

  test("returns only comments with id > lastSeenId", () => {
    const comments = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
    const result = filterNewComments(comments, 2);
    expect(result).toEqual([{ id: 3 }, { id: 4 }]);
  });

  test("returns empty array when all comments are at or below lastSeenId", () => {
    const comments = [{ id: 1 }, { id: 2 }, { id: 3 }];
    expect(filterNewComments(comments, 3)).toEqual([]);
    expect(filterNewComments(comments, 100)).toEqual([]);
  });

  test("returns empty array for empty comment list", () => {
    expect(filterNewComments([], null)).toEqual([]);
    expect(filterNewComments([], 5)).toEqual([]);
  });

  test("preserves full object shape when filtering", () => {
    const comments = [
      makeReviewComment({ id: 10, body: "old" }),
      makeReviewComment({ id: 20, body: "new" }),
    ];
    const result = filterNewComments(comments, 15);
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe(20);
    expect(result[0]!.body).toBe("new");
  });

  test("does not include comment with id equal to lastSeenId", () => {
    const comments = [{ id: 5 }, { id: 10 }];
    const result = filterNewComments(comments, 5);
    expect(result).toEqual([{ id: 10 }]);
  });

  test("works with non-sequential IDs", () => {
    const comments = [{ id: 100 }, { id: 250 }, { id: 500 }, { id: 1000 }];
    const result = filterNewComments(comments, 250);
    expect(result).toEqual([{ id: 500 }, { id: 1000 }]);
  });
});
