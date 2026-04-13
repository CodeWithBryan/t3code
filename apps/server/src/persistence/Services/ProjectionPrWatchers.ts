/**
 * ProjectionPrWatcherRepository - Projection repository interface for PR watchers.
 *
 * Owns persistence operations for projected PR watcher records used by
 * the PR comment watcher feature.
 *
 * @module ProjectionPrWatcherRepository
 */
import { Schema, Context } from "effect";
import type { Effect } from "effect";

import type { ProjectionRepositoryError } from "../Errors.ts";

export const ProjectionPrWatcher = Schema.Struct({
  threadId: Schema.String,
  prNumber: Schema.Number,
  prUrl: Schema.String,
  repoOwner: Schema.String,
  repoName: Schema.String,
  cwd: Schema.String,
  lastSeenCommentId: Schema.NullOr(Schema.Number),
  lastSeenReviewId: Schema.NullOr(Schema.Number),
  lastSeenIssueCommentId: Schema.NullOr(Schema.Number),
  lastPolledAt: Schema.NullOr(Schema.String),
  enabled: Schema.Number,
  createdAt: Schema.String,
});
export type ProjectionPrWatcher = typeof ProjectionPrWatcher.Type;

export const UpdateLastSeenInput = Schema.Struct({
  threadId: Schema.String,
  lastSeenCommentId: Schema.NullOr(Schema.Number),
  lastSeenReviewId: Schema.NullOr(Schema.Number),
  lastSeenIssueCommentId: Schema.NullOr(Schema.Number),
  lastPolledAt: Schema.NullOr(Schema.String),
});
export type UpdateLastSeenInput = typeof UpdateLastSeenInput.Type;

/**
 * ProjectionPrWatcherRepositoryShape - Service API for projected PR watcher records.
 */
export interface ProjectionPrWatcherRepositoryShape {
  /**
   * Insert or replace a projected PR watcher row.
   *
   * Upserts by `threadId`.
   */
  readonly upsert: (
    watcher: ProjectionPrWatcher,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Read a projected PR watcher row by thread id.
   *
   * Returns null if no watcher exists for the given thread id.
   */
  readonly getByThreadId: (
    threadId: string,
  ) => Effect.Effect<ProjectionPrWatcher | null, ProjectionRepositoryError>;

  /**
   * List all enabled projected PR watcher rows.
   */
  readonly listEnabled: () => Effect.Effect<
    ReadonlyArray<ProjectionPrWatcher>,
    ProjectionRepositoryError
  >;

  /**
   * Delete a projected PR watcher row by thread id.
   */
  readonly deleteByThreadId: (
    threadId: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Update the last seen comment/review/issue-comment ids and poll timestamp.
   */
  readonly updateLastSeen: (
    input: UpdateLastSeenInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Enable or disable a PR watcher by thread id.
   */
  readonly setEnabled: (
    threadId: string,
    enabled: boolean,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

/**
 * ProjectionPrWatcherRepository - Service tag for PR watcher projection persistence.
 */
export class ProjectionPrWatcherRepository extends Context.Service<
  ProjectionPrWatcherRepository,
  ProjectionPrWatcherRepositoryShape
>()("t3/persistence/Services/ProjectionPrWatchers/ProjectionPrWatcherRepository") {}
