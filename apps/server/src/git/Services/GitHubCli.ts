/**
 * GitHubCli - Effect service contract for `gh` process interactions.
 *
 * Provides thin command execution helpers used by Git workflow orchestration.
 *
 * @module GitHubCli
 */
import { Context } from "effect";
import type { Effect } from "effect";

import type { ProcessRunResult } from "../../processRunner";
import type { GitHubCliError, PrIssueComment, PrReview, PrReviewComment } from "@t3tools/contracts";

export interface GitHubPullRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly state?: "open" | "closed" | "merged";
  readonly isCrossRepository?: boolean;
  readonly headRepositoryNameWithOwner?: string | null;
  readonly headRepositoryOwnerLogin?: string | null;
}

export interface GitHubRepositoryCloneUrls {
  readonly nameWithOwner: string;
  readonly url: string;
  readonly sshUrl: string;
}

/**
 * GitHubCliShape - Service API for executing GitHub CLI commands.
 */
export interface GitHubCliShape {
  /**
   * Execute a GitHub CLI command and return full process output.
   */
  readonly execute: (input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly timeoutMs?: number;
  }) => Effect.Effect<ProcessRunResult, GitHubCliError>;

  /**
   * List open pull requests for a head branch.
   */
  readonly listOpenPullRequests: (input: {
    readonly cwd: string;
    readonly headSelector: string;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<GitHubPullRequestSummary>, GitHubCliError>;

  /**
   * Resolve a pull request by URL, number, or branch-ish identifier.
   */
  readonly getPullRequest: (input: {
    readonly cwd: string;
    readonly reference: string;
  }) => Effect.Effect<GitHubPullRequestSummary, GitHubCliError>;

  /**
   * Resolve clone URLs for a GitHub repository.
   */
  readonly getRepositoryCloneUrls: (input: {
    readonly cwd: string;
    readonly repository: string;
  }) => Effect.Effect<GitHubRepositoryCloneUrls, GitHubCliError>;

  /**
   * Create a pull request from branch context and body file.
   */
  readonly createPullRequest: (input: {
    readonly cwd: string;
    readonly baseBranch: string;
    readonly headSelector: string;
    readonly title: string;
    readonly bodyFile: string;
  }) => Effect.Effect<void, GitHubCliError>;

  /**
   * Resolve repository default branch through GitHub metadata.
   */
  readonly getDefaultBranch: (input: {
    readonly cwd: string;
  }) => Effect.Effect<string | null, GitHubCliError>;

  /**
   * Checkout a pull request into the current repository worktree.
   */
  readonly checkoutPullRequest: (input: {
    readonly cwd: string;
    readonly reference: string;
    readonly force?: boolean;
  }) => Effect.Effect<void, GitHubCliError>;

  /**
   * List all inline review comments on a pull request.
   */
  readonly listPrReviewComments: (input: {
    readonly cwd: string;
    readonly owner: string;
    readonly repo: string;
    readonly prNumber: number;
  }) => Effect.Effect<ReadonlyArray<PrReviewComment>, GitHubCliError>;

  /**
   * List all reviews on a pull request.
   */
  readonly listPrReviews: (input: {
    readonly cwd: string;
    readonly owner: string;
    readonly repo: string;
    readonly prNumber: number;
  }) => Effect.Effect<ReadonlyArray<PrReview>, GitHubCliError>;

  /**
   * List all issue-style comments on a pull request.
   */
  readonly listPrIssueComments: (input: {
    readonly cwd: string;
    readonly owner: string;
    readonly repo: string;
    readonly prNumber: number;
  }) => Effect.Effect<ReadonlyArray<PrIssueComment>, GitHubCliError>;

  /**
   * Reply to an existing inline review comment on a pull request.
   */
  readonly replyToReviewComment: (input: {
    readonly cwd: string;
    readonly owner: string;
    readonly repo: string;
    readonly prNumber: number;
    readonly commentId: number;
    readonly body: string;
  }) => Effect.Effect<void, GitHubCliError>;

  /**
   * Create a new issue-style comment on a pull request.
   */
  readonly createPrComment: (input: {
    readonly cwd: string;
    readonly owner: string;
    readonly repo: string;
    readonly prNumber: number;
    readonly body: string;
  }) => Effect.Effect<void, GitHubCliError>;

  /**
   * Resolve a pull request review thread via GraphQL mutation.
   */
  readonly resolveReviewThread: (input: {
    readonly cwd: string;
    readonly threadNodeId: string;
  }) => Effect.Effect<void, GitHubCliError>;
}

/**
 * GitHubCli - Service tag for GitHub CLI process execution.
 */
export class GitHubCli extends Context.Service<GitHubCli, GitHubCliShape>()(
  "t3/git/Services/GitHubCli",
) {}
