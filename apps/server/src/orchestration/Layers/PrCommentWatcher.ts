/**
 * PrCommentWatcherLive - Layer implementation for PR comment polling.
 *
 * Manages per-thread polling fibers using the SynchronizedRef + forkIn(scope)
 * pattern from GitStatusBroadcaster. Polls GitHub for new PR comments via
 * GitHubCli and dispatches synthetic `thread.turn.start` commands into the
 * orchestration engine.
 *
 * @module PrCommentWatcherLive
 */
import { existsSync } from "node:fs";

import {
  Cause,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  PubSub,
  Ref,
  Scope,
  Stream,
  SynchronizedRef,
} from "effect";
import {
  CommandId,
  MessageId,
  type OrchestrationEvent,
  type PrIssueComment,
  type PrReview,
  type PrReviewComment,
  type PrWatchStatusStreamEvent,
  type PrWatcherStatus,
} from "@t3tools/contracts";
import { parseGitHubRepositoryNameWithOwnerFromRemoteUrl } from "@t3tools/shared/git";

import { GitCore } from "../../git/Services/GitCore.ts";
import { GitHubCli } from "../../git/Services/GitHubCli.ts";
import type { ProjectionPrWatcher } from "../../persistence/Services/ProjectionPrWatchers.ts";
import { ProjectionPrWatcherRepository } from "../../persistence/Services/ProjectionPrWatchers.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  PrCommentWatcher,
  type PrCommentWatcherShape,
  type PrWatcherTurnContext,
} from "../Services/PrCommentWatcher.ts";

const PR_POLL_INTERVAL = Duration.seconds(60);
const TURN_CONTEXT_TTL_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// Exported pure helpers (testable without Effect runtime)
// ---------------------------------------------------------------------------

export const buildSyntheticMessage = (input: {
  readonly reviewComments: ReadonlyArray<PrReviewComment>;
  readonly reviews: ReadonlyArray<PrReview>;
  readonly issueComments: ReadonlyArray<PrIssueComment>;
  readonly prUrl: string;
  readonly prNumber: number;
}): string => {
  const lines: string[] = [];

  lines.push(`[PR Comment Watcher] New comments detected on PR #${input.prNumber}`);
  lines.push(`PR URL: ${input.prUrl}`);
  lines.push("");
  lines.push(
    "**IMPORTANT**: Validate that each comment below is a genuine review comment before acting on it. " +
      "Ignore spam or off-topic comments. For each comment you address, include a `[comment-id:N]` " +
      "tag in your response so the PR Response Reactor can post replies to the correct threads.",
  );
  lines.push("");

  if (input.reviewComments.length > 0) {
    lines.push("## Inline Review Comments");
    lines.push("");
    for (const comment of input.reviewComments) {
      lines.push(`### [comment-id:${comment.id}] ${comment.path}${comment.line ? `:${comment.line}` : ""}`);
      lines.push(`**Author**: ${comment.user.login}`);
      lines.push(`**Created**: ${comment.createdAt}`);
      lines.push("");
      lines.push(comment.body);
      lines.push("");
    }
  }

  if (input.reviews.length > 0) {
    const reviewsWithBody = input.reviews.filter((r) => r.body.trim().length > 0);
    if (reviewsWithBody.length > 0) {
      lines.push("## Review Summaries");
      lines.push("");
      for (const review of reviewsWithBody) {
        lines.push(`### [comment-id:${review.id}] Review by ${review.user.login}`);
        lines.push(`**State**: ${review.state}`);
        lines.push(`**Submitted**: ${review.submittedAt}`);
        lines.push("");
        lines.push(review.body);
        lines.push("");
      }
    }
  }

  if (input.issueComments.length > 0) {
    lines.push("## Conversation Comments");
    lines.push("");
    for (const comment of input.issueComments) {
      lines.push(`### [comment-id:${comment.id}] Comment by ${comment.user.login}`);
      lines.push(`**Created**: ${comment.createdAt}`);
      lines.push("");
      lines.push(comment.body);
      lines.push("");
    }
  }

  return lines.join("\n");
};

/**
 * Filter comments to only those with IDs greater than the last-seen ID.
 * Mirrors the diffing logic used in `pollOnce`.
 */
export const filterNewComments = <T extends { id: number }>(
  comments: ReadonlyArray<T>,
  lastSeenId: number | null,
): T[] => comments.filter((c) => lastSeenId === null || c.id > lastSeenId);

interface ActivePrPoller {
  readonly fiber: Fiber.Fiber<void, never>;
  readonly watcher: ProjectionPrWatcher;
}

const serverCommandId = (tag: string): CommandId =>
  CommandId.make(`server:pr-watcher:${tag}:${crypto.randomUUID()}`);

const serverMessageId = (): MessageId =>
  MessageId.make(`pr-watcher:${crypto.randomUUID()}`);

const make = Effect.gen(function* () {
  const gitCore = yield* GitCore;
  const gitHubCli = yield* GitHubCli;
  const projection = yield* ProjectionPrWatcherRepository;
  const orchestrationEngine = yield* OrchestrationEngineService;

  const watcherScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );

  const pollersRef = yield* SynchronizedRef.make(new Map<string, ActivePrPoller>());
  const turnsInProgressRef = yield* Ref.make(new Set<string>());
  const turnContextMap = new Map<string, PrWatcherTurnContext>();

  const statusPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<PrWatchStatusStreamEvent>(),
    (pubsub) => PubSub.shutdown(pubsub),
  );

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  const resolveOwnerRepo = Effect.fn("resolveOwnerRepo")(function* (cwd: string) {
    const remoteUrl = yield* gitCore.readConfigValue(cwd, "remote.origin.url");
    const nameWithOwner = parseGitHubRepositoryNameWithOwnerFromRemoteUrl(remoteUrl);
    if (!nameWithOwner) {
      return yield* Effect.die(
        new Error(`Could not resolve GitHub owner/repo from remote.origin.url in ${cwd}`),
      );
    }
    const [owner, repo] = nameWithOwner.split("/") as [string, string];
    return { owner, repo };
  });

  const projectionToStatus = (w: ProjectionPrWatcher): PrWatcherStatus => ({
    threadId: w.threadId,
    enabled: w.enabled === 1,
    prNumber: w.prNumber,
    prUrl: w.prUrl,
    lastPolledAt: w.lastPolledAt,
  });

  // ---------------------------------------------------------------------------
  // Turn dispatch
  // ---------------------------------------------------------------------------

  const dispatchPrCommentTurn = Effect.fn("dispatchPrCommentTurn")(function* (input: {
    readonly threadId: string;
    readonly prNumber: number;
    readonly prUrl: string;
    readonly owner: string;
    readonly repo: string;
    readonly cwd: string;
    readonly reviewComments: ReadonlyArray<PrReviewComment>;
    readonly reviews: ReadonlyArray<PrReview>;
    readonly issueComments: ReadonlyArray<PrIssueComment>;
  }) {
    if (!existsSync(input.cwd)) {
      yield* Effect.logWarning("pr comment watcher skipping dispatch: workspace cwd not found", {
        threadId: input.threadId,
        cwd: input.cwd,
      });
      return;
    }

    const commandId = serverCommandId("turn-start");
    const messageId = serverMessageId();

    // Build comment map for PrResponseReactor
    const commentMap = new Map<number, { type: "review" | "issue"; commentNodeId?: string }>();
    for (const rc of input.reviewComments) {
      commentMap.set(rc.id, { type: "review", commentNodeId: rc.nodeId });
    }
    for (const review of input.reviews) {
      if (review.body.trim().length > 0) {
        commentMap.set(review.id, { type: "review", commentNodeId: review.nodeId });
      }
    }
    for (const ic of input.issueComments) {
      commentMap.set(ic.id, { type: "issue", commentNodeId: ic.nodeId });
    }

    const turnContext: PrWatcherTurnContext = {
      threadId: input.threadId,
      prNumber: input.prNumber,
      prUrl: input.prUrl,
      owner: input.owner,
      repo: input.repo,
      cwd: input.cwd,
      commentMap,
    };
    turnContextMap.set(input.threadId, turnContext);

    // TTL cleanup for stale turn context
    setTimeout(() => {
      if (turnContextMap.get(input.threadId) === turnContext) {
        turnContextMap.delete(input.threadId);
      }
    }, TURN_CONTEXT_TTL_MS);

    // Mark turn in progress
    yield* Ref.update(turnsInProgressRef, (set) => {
      const next = new Set(set);
      next.add(input.threadId);
      return next;
    });

    const messageText = buildSyntheticMessage({
      reviewComments: input.reviewComments,
      reviews: input.reviews,
      issueComments: input.issueComments,
      prUrl: input.prUrl,
      prNumber: input.prNumber,
    });

    const now = new Date().toISOString();
    yield* orchestrationEngine.dispatch({
      type: "thread.turn.start",
      commandId,
      threadId: input.threadId as any,
      message: {
        messageId,
        role: "user",
        text: messageText,
        attachments: [],
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: now,
    });

    yield* Effect.logInfo("pr comment watcher dispatched turn", {
      threadId: input.threadId,
      prNumber: input.prNumber,
      newComments: commentMap.size,
    });
  });

  // ---------------------------------------------------------------------------
  // PR state check
  // ---------------------------------------------------------------------------

  const checkPrState = Effect.fn("checkPrState")(function* (watcher: ProjectionPrWatcher) {
    const pr = yield* gitHubCli.getPullRequest({
      cwd: watcher.cwd,
      reference: String(watcher.prNumber),
    });
    return pr.state ?? "open";
  });

  // ---------------------------------------------------------------------------
  // Status helpers
  // ---------------------------------------------------------------------------

  const publishStatusUpdate = Effect.fn("publishStatusUpdate")(function* (threadId: string) {
    const watcher = yield* projection.getByThreadId(threadId).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (watcher) {
      yield* PubSub.publish(statusPubSub, {
        _tag: "updated",
        watcher: projectionToStatus(watcher),
      });
    } else {
      yield* PubSub.publish(statusPubSub, {
        _tag: "removed",
        threadId,
      });
    }
  });

  // ---------------------------------------------------------------------------
  // Poll once
  // ---------------------------------------------------------------------------

  const pollOnce = Effect.fn("pollOnce")(function* (watcher: ProjectionPrWatcher) {
    // Check PR state - auto-disable if closed/merged
    const prState = yield* checkPrState(watcher).pipe(
      Effect.catch(() => Effect.succeed("open" as const)),
    );
    if (prState === "closed" || prState === "merged") {
      yield* Effect.logInfo("pr comment watcher auto-disabling: PR is " + prState, {
        threadId: watcher.threadId,
        prNumber: watcher.prNumber,
      });
      yield* projection.setEnabled(watcher.threadId, false);
      yield* publishStatusUpdate(watcher.threadId);
      return "auto-disabled" as const;
    }

    // Fetch all 3 comment types concurrently
    const fetchInput = {
      cwd: watcher.cwd,
      owner: watcher.repoOwner,
      repo: watcher.repoName,
      prNumber: watcher.prNumber,
    };

    const [reviewComments, reviews, issueComments] = yield* Effect.all([
      gitHubCli.listPrReviewComments(fetchInput),
      gitHubCli.listPrReviews(fetchInput),
      gitHubCli.listPrIssueComments(fetchInput),
    ]);

    // Filter new comments (id > last_seen)
    const newReviewComments = reviewComments.filter(
      (c) => watcher.lastSeenCommentId === null || c.id > watcher.lastSeenCommentId,
    );
    const newReviews = reviews.filter(
      (r) => watcher.lastSeenReviewId === null || r.id > watcher.lastSeenReviewId,
    );
    const newIssueComments = issueComments.filter(
      (c) => watcher.lastSeenIssueCommentId === null || c.id > watcher.lastSeenIssueCommentId,
    );

    // Update last-seen IDs in projection
    const maxReviewCommentId =
      reviewComments.length > 0
        ? Math.max(...reviewComments.map((c) => c.id))
        : watcher.lastSeenCommentId;
    const maxReviewId =
      reviews.length > 0
        ? Math.max(...reviews.map((r) => r.id))
        : watcher.lastSeenReviewId;
    const maxIssueCommentId =
      issueComments.length > 0
        ? Math.max(...issueComments.map((c) => c.id))
        : watcher.lastSeenIssueCommentId;

    const now = new Date().toISOString();
    yield* projection.updateLastSeen({
      threadId: watcher.threadId,
      lastSeenCommentId: maxReviewCommentId,
      lastSeenReviewId: maxReviewId,
      lastSeenIssueCommentId: maxIssueCommentId,
      lastPolledAt: now,
    });

    const totalNew = newReviewComments.length + newReviews.length + newIssueComments.length;
    if (totalNew === 0) {
      return "no-new-comments" as const;
    }

    // Check if a turn is already in progress - skip dispatch (next poll picks up)
    const turnsInProgress = yield* Ref.get(turnsInProgressRef);
    if (turnsInProgress.has(watcher.threadId)) {
      yield* Effect.logDebug("pr comment watcher skipping dispatch: turn in progress", {
        threadId: watcher.threadId,
      });
      return "turn-in-progress" as const;
    }

    // Dispatch synthetic turn
    yield* dispatchPrCommentTurn({
      threadId: watcher.threadId,
      prNumber: watcher.prNumber,
      prUrl: watcher.prUrl,
      owner: watcher.repoOwner,
      repo: watcher.repoName,
      cwd: watcher.cwd,
      reviewComments: newReviewComments,
      reviews: newReviews,
      issueComments: newIssueComments,
    });

    return "dispatched" as const;
  });

  // ---------------------------------------------------------------------------
  // Poll loop
  // ---------------------------------------------------------------------------

  const makePollLoop = (threadId: string) => {
    const logPollFailure = (error: unknown) =>
      Effect.logWarning("pr comment watcher poll failed", {
        threadId,
        detail: String(error),
      });

    const runPoll = Effect.gen(function* () {
      // Re-read watcher from projection each cycle to pick up updated last-seen IDs
      const watcher = yield* projection.getByThreadId(threadId);
      if (!watcher || watcher.enabled !== 1) {
        return;
      }
      yield* pollOnce(watcher);
    }).pipe(Effect.catch(logPollFailure));

    return runPoll.pipe(
      Effect.andThen(
        Effect.forever(
          Effect.sleep(PR_POLL_INTERVAL).pipe(Effect.andThen(runPoll)),
        ),
      ),
    );
  };

  // ---------------------------------------------------------------------------
  // watchThread
  // ---------------------------------------------------------------------------

  const watchThread: PrCommentWatcherShape["watchThread"] = (input) =>
    Effect.gen(function* () {
      const { owner, repo } = yield* resolveOwnerRepo(input.cwd);

      // Resolve PR URL
      const pr = yield* gitHubCli.getPullRequest({
        cwd: input.cwd,
        reference: String(input.prNumber),
      });

      const now = new Date().toISOString();
      const watcherRow: ProjectionPrWatcher = {
        threadId: input.threadId,
        prNumber: input.prNumber,
        prUrl: pr.url,
        repoOwner: owner,
        repoName: repo,
        cwd: input.cwd,
        lastSeenCommentId: null,
        lastSeenReviewId: null,
        lastSeenIssueCommentId: null,
        lastPolledAt: null,
        enabled: 1,
        createdAt: now,
      };

      yield* projection.upsert(watcherRow);

      // Snapshot current comments (first pollOnce sets last-seen IDs without dispatching)
      yield* pollOnce(watcherRow).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.failCause(cause);
          }
          return Effect.logWarning("pr comment watcher initial snapshot failed", {
            threadId: input.threadId,
            cause: Cause.pretty(cause),
          });
        }),
      );

      // Start polling fiber
      yield* SynchronizedRef.modifyEffect(pollersRef, (pollers) => {
        const existing = pollers.get(input.threadId);
        if (existing) {
          // Already watching - interrupt old fiber first
          return Fiber.interrupt(existing.fiber).pipe(
            Effect.ignore,
            Effect.andThen(
              makePollLoop(input.threadId).pipe(
                Effect.forkIn(watcherScope),
                Effect.map((fiber) => {
                  const nextPollers = new Map(pollers);
                  nextPollers.set(input.threadId, { fiber, watcher: watcherRow });
                  return [undefined, nextPollers] as const;
                }),
              ),
            ),
          );
        }

        return makePollLoop(input.threadId).pipe(
          Effect.forkIn(watcherScope),
          Effect.map((fiber) => {
            const nextPollers = new Map(pollers);
            nextPollers.set(input.threadId, { fiber, watcher: watcherRow });
            return [undefined, nextPollers] as const;
          }),
        );
      });

      yield* publishStatusUpdate(input.threadId);

      yield* Effect.logInfo("pr comment watcher started watching thread", {
        threadId: input.threadId,
        prNumber: input.prNumber,
        owner,
        repo,
      });
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning("pr comment watcher failed to watch thread", {
          threadId: input.threadId,
          prNumber: input.prNumber,
        }),
      ),
    );

  // ---------------------------------------------------------------------------
  // unwatchThread
  // ---------------------------------------------------------------------------

  const unwatchThread: PrCommentWatcherShape["unwatchThread"] = (threadId) =>
    Effect.gen(function* () {
      // Stop fiber
      const fiberToInterrupt = yield* SynchronizedRef.modify(pollersRef, (pollers) => {
        const existing = pollers.get(threadId);
        if (!existing) {
          return [null, pollers] as const;
        }
        const nextPollers = new Map(pollers);
        nextPollers.delete(threadId);
        return [existing.fiber, nextPollers] as const;
      });

      if (fiberToInterrupt) {
        yield* Fiber.interrupt(fiberToInterrupt).pipe(Effect.ignore);
      }

      // Disable in projection
      yield* projection.setEnabled(threadId, false).pipe(Effect.ignore);

      // Clean up turn state
      turnContextMap.delete(threadId);
      yield* Ref.update(turnsInProgressRef, (set) => {
        const next = new Set(set);
        next.delete(threadId);
        return next;
      });

      // Publish removal
      yield* PubSub.publish(statusPubSub, { _tag: "removed", threadId });

      yield* Effect.logInfo("pr comment watcher stopped watching thread", { threadId });
    });

  // ---------------------------------------------------------------------------
  // getWatchedThreads
  // ---------------------------------------------------------------------------

  const getWatchedThreads: PrCommentWatcherShape["getWatchedThreads"] = () =>
    projection.listEnabled().pipe(
      Effect.map((enabled) => enabled.map(projectionToStatus)),
      Effect.catch(() => Effect.succeed([] as ReadonlyArray<PrWatcherStatus>)),
    );

  // ---------------------------------------------------------------------------
  // streamStatus
  // ---------------------------------------------------------------------------

  const streamStatus: PrCommentWatcherShape["streamStatus"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(statusPubSub);
      const enabledWatchers = yield* projection.listEnabled().pipe(
        Effect.catch(() => Effect.succeed([] as ReadonlyArray<ProjectionPrWatcher>)),
      );
      const snapshot: PrWatchStatusStreamEvent = {
        _tag: "snapshot",
        watchers: enabledWatchers.map(projectionToStatus),
      };

      return Stream.concat(
        Stream.make(snapshot),
        Stream.fromSubscription(subscription),
      );
    }),
  );

  // ---------------------------------------------------------------------------
  // Turn context accessors
  // ---------------------------------------------------------------------------

  const getTurnContextByThreadId: PrCommentWatcherShape["getTurnContextByThreadId"] = (
    threadId,
  ) => {
    return turnContextMap.get(threadId);
  };

  const clearTurnContextByThreadId: PrCommentWatcherShape["clearTurnContextByThreadId"] = (
    threadId,
  ) => {
    turnContextMap.delete(threadId);
  };

  const markTurnComplete: PrCommentWatcherShape["markTurnComplete"] = (threadId) =>
    Effect.gen(function* () {
      yield* Ref.update(turnsInProgressRef, (set) => {
        const next = new Set(set);
        next.delete(threadId);
        return next;
      });
      yield* Effect.logDebug("pr comment watcher turn marked complete", { threadId });
    });

  // ---------------------------------------------------------------------------
  // start
  // ---------------------------------------------------------------------------

  const start: PrCommentWatcherShape["start"] = () =>
    Effect.gen(function* () {
      // Rehydrate enabled watchers from projection
      const enabledWatchers = yield* projection.listEnabled().pipe(
        Effect.catch(() =>
          Effect.logWarning("pr comment watcher failed to load persisted watchers").pipe(
            Effect.as([] as ReadonlyArray<ProjectionPrWatcher>),
          ),
        ),
      );

      for (const watcher of enabledWatchers) {
        yield* SynchronizedRef.modifyEffect(pollersRef, (pollers) =>
          makePollLoop(watcher.threadId).pipe(
            Effect.forkIn(watcherScope),
            Effect.map((fiber) => {
              const nextPollers = new Map(pollers);
              nextPollers.set(watcher.threadId, { fiber, watcher });
              return [undefined, nextPollers] as const;
            }),
          ),
        );
      }

      if (enabledWatchers.length > 0) {
        yield* Effect.logInfo("pr comment watcher rehydrated polling fibers", {
          count: enabledWatchers.length,
        });
      }

      // Subscribe to domain events for cleanup (thread.deleted -> unwatchThread)
      yield* Effect.forkScoped(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, (event: OrchestrationEvent) =>
          Effect.gen(function* () {
            if (event.type === "thread.deleted") {
              const threadId = event.payload.threadId;
              const pollers = yield* SynchronizedRef.get(pollersRef);
              if (pollers.has(threadId)) {
                yield* unwatchThread(threadId);
              }
            }
          }).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) {
                return Effect.failCause(cause);
              }
              return Effect.logWarning("pr comment watcher failed to process domain event", {
                eventType: event.type,
                cause: Cause.pretty(cause),
              });
            }),
          ),
        ),
      );
    });

  // ---------------------------------------------------------------------------
  // drain (for tests)
  // ---------------------------------------------------------------------------

  const drain: PrCommentWatcherShape["drain"] = Effect.void;

  return {
    start,
    drain,
    watchThread,
    unwatchThread,
    getWatchedThreads,
    streamStatus,
    getTurnContextByThreadId,
    clearTurnContextByThreadId,
    markTurnComplete,
  } satisfies PrCommentWatcherShape;
});

export const PrCommentWatcherLive = Layer.effect(PrCommentWatcher, make);
