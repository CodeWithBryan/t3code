/**
 * PrResponseReactor - Service interface for posting AI replies back to GitHub.
 *
 * Listens for provider runtime `turn.completed` events, matches them against
 * active PR comment turn contexts from PrCommentWatcher, and posts structured
 * replies as GitHub PR comments or review replies.
 *
 * @module PrResponseReactor
 */
import { Context } from "effect";
import type { Effect, Scope } from "effect";

/**
 * PrResponseReactorShape - Service API for PR response reactor lifecycle.
 */
export interface PrResponseReactorShape {
  /**
   * Start the PR response reactor.
   *
   * The returned effect must be run in a scope so all worker fibers can be
   * finalized on shutdown.
   *
   * Subscribes to provider runtime events and processes turn completions
   * that have a matching PrWatcherTurnContext.
   */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;

  /**
   * Resolves when the internal processing queue is empty and idle.
   * Intended for test use to replace timing-sensitive sleeps.
   */
  readonly drain: Effect.Effect<void>;
}

/**
 * PrResponseReactor - Service tag for PR response reactor workers.
 */
export class PrResponseReactor extends Context.Service<
  PrResponseReactor,
  PrResponseReactorShape
>()("t3/orchestration/Services/PrResponseReactor") {}
