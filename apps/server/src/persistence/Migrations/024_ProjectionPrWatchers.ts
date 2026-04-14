import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Effect from "effect/Effect";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS projection_pr_watchers (
      thread_id TEXT PRIMARY KEY,
      pr_number INTEGER NOT NULL,
      pr_url TEXT NOT NULL,
      repo_owner TEXT NOT NULL,
      repo_name TEXT NOT NULL,
      cwd TEXT NOT NULL,
      last_seen_comment_id INTEGER,
      last_seen_review_id INTEGER,
      last_seen_issue_comment_id INTEGER,
      last_polled_at TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    )
  `;
});
