import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";
import { Effect, Layer, Schema } from "effect";

import { toPersistenceSqlError } from "../Errors.ts";
import {
  ProjectionPrWatcher,
  ProjectionPrWatcherRepository,
  UpdateLastSeenInput,
  type ProjectionPrWatcherRepositoryShape,
} from "../Services/ProjectionPrWatchers.ts";

const GetByThreadIdInput = Schema.Struct({ threadId: Schema.String });
const DeleteByThreadIdInput = Schema.Struct({ threadId: Schema.String });
const SetEnabledInput = Schema.Struct({
  threadId: Schema.String,
  enabled: Schema.Number,
});
const ListEnabledInput = Schema.Struct({});

const makeProjectionPrWatcherRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const upsertRow = SqlSchema.void({
    Request: ProjectionPrWatcher,
    execute: (row) =>
      sql`
        INSERT INTO projection_pr_watchers (
          thread_id,
          pr_number,
          pr_url,
          repo_owner,
          repo_name,
          cwd,
          last_seen_comment_id,
          last_seen_review_id,
          last_seen_issue_comment_id,
          last_polled_at,
          enabled,
          created_at
        )
        VALUES (
          ${row.threadId},
          ${row.prNumber},
          ${row.prUrl},
          ${row.repoOwner},
          ${row.repoName},
          ${row.cwd},
          ${row.lastSeenCommentId},
          ${row.lastSeenReviewId},
          ${row.lastSeenIssueCommentId},
          ${row.lastPolledAt},
          ${row.enabled},
          ${row.createdAt}
        )
        ON CONFLICT (thread_id)
        DO UPDATE SET
          pr_number = excluded.pr_number,
          pr_url = excluded.pr_url,
          repo_owner = excluded.repo_owner,
          repo_name = excluded.repo_name,
          cwd = excluded.cwd,
          last_seen_comment_id = excluded.last_seen_comment_id,
          last_seen_review_id = excluded.last_seen_review_id,
          last_seen_issue_comment_id = excluded.last_seen_issue_comment_id,
          last_polled_at = excluded.last_polled_at,
          enabled = excluded.enabled,
          created_at = excluded.created_at
      `,
  });

  const getByThreadIdRow = SqlSchema.findOneOption({
    Request: GetByThreadIdInput,
    Result: ProjectionPrWatcher,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          pr_number AS "prNumber",
          pr_url AS "prUrl",
          repo_owner AS "repoOwner",
          repo_name AS "repoName",
          cwd,
          last_seen_comment_id AS "lastSeenCommentId",
          last_seen_review_id AS "lastSeenReviewId",
          last_seen_issue_comment_id AS "lastSeenIssueCommentId",
          last_polled_at AS "lastPolledAt",
          enabled,
          created_at AS "createdAt"
        FROM projection_pr_watchers
        WHERE thread_id = ${threadId}
      `,
  });

  const listEnabledRows = SqlSchema.findAll({
    Request: ListEnabledInput,
    Result: ProjectionPrWatcher,
    execute: (_) =>
      sql`
        SELECT
          thread_id AS "threadId",
          pr_number AS "prNumber",
          pr_url AS "prUrl",
          repo_owner AS "repoOwner",
          repo_name AS "repoName",
          cwd,
          last_seen_comment_id AS "lastSeenCommentId",
          last_seen_review_id AS "lastSeenReviewId",
          last_seen_issue_comment_id AS "lastSeenIssueCommentId",
          last_polled_at AS "lastPolledAt",
          enabled,
          created_at AS "createdAt"
        FROM projection_pr_watchers
        WHERE enabled = 1
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const deleteByThreadIdRow = SqlSchema.void({
    Request: DeleteByThreadIdInput,
    execute: ({ threadId }) =>
      sql`
        DELETE FROM projection_pr_watchers
        WHERE thread_id = ${threadId}
      `,
  });

  const updateLastSeenRow = SqlSchema.void({
    Request: UpdateLastSeenInput,
    execute: (row) =>
      sql`
        UPDATE projection_pr_watchers
        SET
          last_seen_comment_id = ${row.lastSeenCommentId},
          last_seen_review_id = ${row.lastSeenReviewId},
          last_seen_issue_comment_id = ${row.lastSeenIssueCommentId},
          last_polled_at = ${row.lastPolledAt}
        WHERE thread_id = ${row.threadId}
      `,
  });

  const setEnabledRow = SqlSchema.void({
    Request: SetEnabledInput,
    execute: ({ threadId, enabled }) =>
      sql`
        UPDATE projection_pr_watchers
        SET enabled = ${enabled}
        WHERE thread_id = ${threadId}
      `,
  });

  const upsert: ProjectionPrWatcherRepositoryShape["upsert"] = (watcher) =>
    upsertRow(watcher).pipe(
      Effect.mapError(toPersistenceSqlError("ProjectionPrWatcherRepository.upsert:query")),
    );

  const getByThreadId: ProjectionPrWatcherRepositoryShape["getByThreadId"] = (threadId) =>
    getByThreadIdRow({ threadId }).pipe(
      Effect.map((option) => (option._tag === "Some" ? option.value : null)),
      Effect.mapError(toPersistenceSqlError("ProjectionPrWatcherRepository.getByThreadId:query")),
    );

  const listEnabled: ProjectionPrWatcherRepositoryShape["listEnabled"] = () =>
    listEnabledRows({}).pipe(
      Effect.mapError(toPersistenceSqlError("ProjectionPrWatcherRepository.listEnabled:query")),
    );

  const deleteByThreadId: ProjectionPrWatcherRepositoryShape["deleteByThreadId"] = (threadId) =>
    deleteByThreadIdRow({ threadId }).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionPrWatcherRepository.deleteByThreadId:query"),
      ),
    );

  const updateLastSeen: ProjectionPrWatcherRepositoryShape["updateLastSeen"] = (input) =>
    updateLastSeenRow(input).pipe(
      Effect.mapError(toPersistenceSqlError("ProjectionPrWatcherRepository.updateLastSeen:query")),
    );

  const setEnabled: ProjectionPrWatcherRepositoryShape["setEnabled"] = (threadId, enabled) =>
    setEnabledRow({ threadId, enabled: enabled ? 1 : 0 }).pipe(
      Effect.mapError(toPersistenceSqlError("ProjectionPrWatcherRepository.setEnabled:query")),
    );

  return {
    upsert,
    getByThreadId,
    listEnabled,
    deleteByThreadId,
    updateLastSeen,
    setEnabled,
  } satisfies ProjectionPrWatcherRepositoryShape;
});

export const ProjectionPrWatcherRepositoryLive = Layer.effect(
  ProjectionPrWatcherRepository,
  makeProjectionPrWatcherRepository,
);
