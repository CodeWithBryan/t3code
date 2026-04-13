/**
 * PrResponseReactorLive - Layer implementation for posting AI replies to GitHub.
 *
 * Subscribes to provider runtime events via ProviderRuntimeIngestionService,
 * filters for `turn.completed`, and processes each turn that has an active
 * PrWatcherTurnContext. Parses structured `### Reply to [comment-id:N]`
 * headers from the AI response and posts each reply to the appropriate
 * GitHub endpoint (inline review reply or issue comment). For review
 * comments, also resolves the associated review thread via GraphQL.
 *
 * @module PrResponseReactorLive
 */
import { Cause, Effect, Layer, Stream } from "effect";
import type { ProviderRuntimeEvent } from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";

import { GitHubCli } from "../../git/Services/GitHubCli.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { PrCommentWatcher } from "../Services/PrCommentWatcher.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import {
  PrResponseReactor,
  type PrResponseReactorShape,
} from "../Services/PrResponseReactor.ts";

// ---------------------------------------------------------------------------
// Response parser
// ---------------------------------------------------------------------------

export interface ParsedReply {
  readonly commentId: number;
  readonly body: string;
}

/**
 * Parse structured replies from an AI response.
 *
 * Splits on `### Reply to [comment-id:N]` headers and extracts the comment
 * ID and body for each section. Returns an empty array when the response
 * contains no structured reply headers.
 */
export const parseAiResponse = (responseText: string): ParsedReply[] => {
  const headerPattern = /^###\s+Reply\s+to\s+\[comment-id:(\d+)\]/gm;
  const replies: ParsedReply[] = [];

  const matches: Array<{ index: number; commentId: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = headerPattern.exec(responseText)) !== null) {
    matches.push({ index: match.index, commentId: Number(match[1]) });
  }

  for (let i = 0; i < matches.length; i++) {
    const current = matches[i]!;
    // Find the end of the header line
    const headerLineEnd = responseText.indexOf("\n", current.index);
    const bodyStart = headerLineEnd === -1 ? responseText.length : headerLineEnd + 1;
    const bodyEnd = i + 1 < matches.length ? matches[i + 1]!.index : responseText.length;
    const body = responseText.slice(bodyStart, bodyEnd).trim();

    replies.push({ commentId: current.commentId, body });
  }

  return replies;
};

// ---------------------------------------------------------------------------
// Reactor implementation
// ---------------------------------------------------------------------------

const make = Effect.gen(function* () {
  const orchestrationEngine = yield* OrchestrationEngineService;
  const prCommentWatcher = yield* PrCommentWatcher;
  const providerRuntimeIngestion = yield* ProviderRuntimeIngestionService;
  const gitHubCli = yield* GitHubCli;

  /**
   * Look up the review thread node ID for a review comment via GraphQL,
   * then resolve that thread.
   */
  const resolveReviewThreadForComment = Effect.fn("resolveReviewThreadForComment")(function* (
    cwd: string,
    commentNodeId: string,
  ) {
    // Query the review thread ID from the comment's node ID.
    const result = yield* gitHubCli.execute({
      cwd,
      args: [
        "api",
        "graphql",
        "-f",
        `query=query { node(id: "${commentNodeId}") { ... on PullRequestReviewComment { pullRequestReviewThread { id } } } }`,
      ],
    });

    const parsed = JSON.parse(result.stdout) as {
      data?: {
        node?: {
          pullRequestReviewThread?: { id?: string };
        };
      };
    };
    const threadNodeId = parsed?.data?.node?.pullRequestReviewThread?.id;
    if (!threadNodeId) {
      yield* Effect.logWarning("could not resolve review thread node ID from comment", {
        commentNodeId,
      });
      return;
    }

    yield* gitHubCli.resolveReviewThread({ cwd, threadNodeId });
  });

  const processCompletedTurn = Effect.fn("processCompletedTurn")(function* (
    event: Extract<ProviderRuntimeEvent, { type: "turn.completed" }>,
  ) {
    const context = prCommentWatcher.getTurnContextByThreadId(event.threadId);
    if (!context) {
      // Not a PR watcher turn — nothing to do.
      return;
    }

    // Read the latest assistant message from the orchestration read model.
    const readModel = yield* orchestrationEngine.getReadModel();
    const thread = readModel.threads.find((t) => t.id === event.threadId);
    if (!thread) {
      yield* Effect.logWarning("PrResponseReactor: thread not found in read model", {
        threadId: event.threadId,
      });
      return;
    }

    const latestAssistantMessage = thread.messages
      .toReversed()
      .find((m) => m.role === "assistant");
    if (!latestAssistantMessage || !latestAssistantMessage.text) {
      yield* Effect.logWarning("PrResponseReactor: no assistant message found for thread", {
        threadId: event.threadId,
      });
      return;
    }

    const replies = parseAiResponse(latestAssistantMessage.text);

    for (const reply of replies) {
      const commentMeta = context.commentMap.get(reply.commentId);
      if (!commentMeta) {
        yield* Effect.logWarning("PrResponseReactor: comment ID not found in turn context", {
          threadId: event.threadId,
          commentId: reply.commentId,
        });
        continue;
      }

      if (commentMeta.type === "review") {
        // Post inline review reply.
        yield* gitHubCli
          .replyToReviewComment({
            cwd: context.cwd,
            owner: context.owner,
            repo: context.repo,
            prNumber: context.prNumber,
            commentId: reply.commentId,
            body: reply.body,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("PrResponseReactor: failed to reply to review comment", {
                threadId: event.threadId,
                commentId: reply.commentId,
                detail: error.message,
              }),
            ),
          );

        // Resolve the review thread if we have the node ID.
        if (commentMeta.commentNodeId) {
          yield* resolveReviewThreadForComment(context.cwd, commentMeta.commentNodeId).pipe(
            Effect.catch((error) =>
              Effect.logWarning("PrResponseReactor: failed to resolve review thread", {
                threadId: event.threadId,
                commentId: reply.commentId,
                detail: error.message,
              }),
            ),
          );
        }
      } else {
        // Post issue-style PR comment.
        yield* gitHubCli
          .createPrComment({
            cwd: context.cwd,
            owner: context.owner,
            repo: context.repo,
            prNumber: context.prNumber,
            body: reply.body,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("PrResponseReactor: failed to create PR comment", {
                threadId: event.threadId,
                commentId: reply.commentId,
                detail: error.message,
              }),
            ),
          );
      }
    }

    // Clean up turn context and mark turn complete.
    prCommentWatcher.clearTurnContextByThreadId(event.threadId);
    yield* prCommentWatcher.markTurnComplete(event.threadId);
  });

  const processEvent = (event: ProviderRuntimeEvent) =>
    event.type === "turn.completed"
      ? processCompletedTurn(event).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.failCause(cause);
            }
            return Effect.logWarning("PrResponseReactor: failed to process turn completion", {
              threadId: event.threadId,
              turnId: event.turnId ?? null,
              cause: Cause.pretty(cause),
            });
          }),
        )
      : Effect.void;

  const worker = yield* makeDrainableWorker(processEvent);

  const start: PrResponseReactorShape["start"] = Effect.fn("start")(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(providerRuntimeIngestion.streamRuntimeEvents, (event) => {
        if (event.type !== "turn.completed") {
          return Effect.void;
        }
        return worker.enqueue(event);
      }),
    );
  });

  return {
    start,
    drain: worker.drain,
  } satisfies PrResponseReactorShape;
});

export const PrResponseReactorLive = Layer.effect(PrResponseReactor, make);
