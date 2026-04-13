/**
 * PrCommentWatcher - Service interface for PR comment polling and dispatch.
 *
 * Manages per-thread polling fibers that watch GitHub pull requests for new
 * comments and dispatch synthetic `thread.turn.start` commands into the
 * orchestration engine.
 *
 * @module PrCommentWatcher
 */
import { Context } from "effect";
import type { Effect, Scope, Stream } from "effect";
import type { PrWatcherStatus, PrWatchStatusStreamEvent } from "@t3tools/contracts";

/**
 * PrWatcherTurnContext - Metadata attached to a dispatched PR-comment turn.
 *
 * Stored in memory keyed by `threadId` so that the downstream
 * `PrResponseReactor` can match completed turns back to the originating
 * PR and reply to the correct comments.
 */
export interface PrWatcherTurnContext {
  readonly threadId: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly cwd: string;
  readonly commentMap: Map<number, { type: "review" | "issue"; commentNodeId?: string }>;
}

/**
 * PrCommentWatcherShape - Service API for PR comment watching.
 */
export interface PrCommentWatcherShape {
  /**
   * Start the watcher: rehydrate persisted watchers and subscribe to
   * domain events for cleanup. Must be run in a scope so worker fibers
   * are finalized on shutdown.
   */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;

  /**
   * Resolves when the internal processing queue is empty and idle.
   * Intended for test use to replace timing-sensitive sleeps.
   */
  readonly drain: Effect.Effect<void>;

  /**
   * Begin watching a PR for a given thread. Creates the projection entry,
   * snapshots current comments, and starts the polling fiber.
   */
  readonly watchThread: (input: {
    threadId: string;
    prNumber: number;
    cwd: string;
  }) => Effect.Effect<void>;

  /**
   * Stop watching a thread. Interrupts the polling fiber, disables the
   * projection entry, and publishes a removal event.
   */
  readonly unwatchThread: (threadId: string) => Effect.Effect<void>;

  /**
   * List all currently watched threads with their status.
   */
  readonly getWatchedThreads: () => Effect.Effect<ReadonlyArray<PrWatcherStatus>>;

  /**
   * Stream watcher status updates (snapshot on connect, then deltas).
   */
  readonly streamStatus: Stream.Stream<PrWatchStatusStreamEvent>;

  /**
   * Retrieve the turn context for a thread that has an active PR-comment turn.
   * Returns undefined if no turn is in progress for the thread.
   */
  readonly getTurnContextByThreadId: (threadId: string) => PrWatcherTurnContext | undefined;

  /**
   * Remove the turn context for a thread (typically after response is posted).
   */
  readonly clearTurnContextByThreadId: (threadId: string) => void;

  /**
   * Mark a PR-comment turn as complete for a thread. Clears the
   * `turnsInProgress` flag so the next poll can dispatch again.
   */
  readonly markTurnComplete: (threadId: string) => Effect.Effect<void>;
}

/**
 * PrCommentWatcher - Service tag for PR comment watcher access.
 */
export class PrCommentWatcher extends Context.Service<
  PrCommentWatcher,
  PrCommentWatcherShape
>()("t3/orchestration/Services/PrCommentWatcher") {}
