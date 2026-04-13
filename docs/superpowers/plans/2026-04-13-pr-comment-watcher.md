# PR Comment Watcher Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Auto-monitor GitHub PR comments for threads with open PRs, dispatch AI turns to address reviewer feedback, and post replies back to GitHub with thread resolution.

**Architecture:** Standalone `PrCommentWatcher` service under `orchestration/` with per-thread polling fibers (60s interval). `PrResponseReactor` listens on provider runtime event stream for turn completion, parses structured AI response, posts individual replies to GitHub, and resolves threads. UI toggle in `BranchToolbar` shows detected PR # with enable/disable.

**Tech Stack:** Effect (services, layers, streams, fibers), SQLite (projection table), `gh api` CLI (GitHub REST + GraphQL), React (UI toggle component)

**Spec:** `docs/superpowers/specs/2026-04-13-pr-comment-watcher-design.md`

---

## File Map

### New Files

| File | Responsibility |
|------|---------------|
| `packages/contracts/src/prCommentWatcher.ts` | PR comment types, WS method schemas, RPC definitions |
| `apps/server/src/persistence/Migrations/024_ProjectionPrWatchers.ts` | Migration: `projection_pr_watchers` table |
| `apps/server/src/persistence/Services/ProjectionPrWatchers.ts` | Projection service interface + schemas |
| `apps/server/src/persistence/Layers/ProjectionPrWatchers.ts` | Projection SQL implementation |
| `apps/server/src/orchestration/Services/PrCommentWatcher.ts` | Watcher service interface + Context.Service tag |
| `apps/server/src/orchestration/Layers/PrCommentWatcher.ts` | Polling implementation, turn dispatch, coalescing |
| `apps/server/src/orchestration/Services/PrResponseReactor.ts` | Response reactor service interface |
| `apps/server/src/orchestration/Layers/PrResponseReactor.ts` | Parse AI response, post to GitHub, resolve threads |
| `apps/web/src/components/PrWatchToggle.tsx` | UI toggle component |

### Modified Files

| File | Change |
|------|--------|
| `packages/contracts/src/git.ts` | Add PR comment/review types |
| `packages/contracts/src/rpc.ts` | Add `prWatchToggle`, `subscribePrWatchStatus` to WS_METHODS + RPC defs |
| `apps/server/src/persistence/Migrations.ts` | Register migration 024 |
| `apps/server/src/git/Services/GitHubCli.ts` | Add 6 new method signatures |
| `apps/server/src/git/Layers/GitHubCli.ts` | Implement 6 new `gh api` methods |
| `apps/server/src/orchestration/Services/ProviderRuntimeIngestion.ts` | Add `streamRuntimeEvents` to shape |
| `apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts` | Expose PubSub-backed runtime event stream |
| `apps/server/src/orchestration/Layers/OrchestrationReactor.ts` | Start PrCommentWatcher + PrResponseReactor |
| `apps/server/src/git/Services/GitCore.ts` | Dependency — `PrCommentWatcher` uses `readConfigValue` (no changes needed, just a dependency) |
| `apps/server/src/server.ts` | Wire new layers into dependency graph |
| `apps/server/src/ws.ts` | Add `prWatchToggle` + `subscribePrWatchStatus` handlers |
| `apps/web/src/components/BranchToolbar.tsx` | Add PrWatchToggle left of BranchToolbarBranchSelector |

---

## Task 1: Contract Types — PR Comment Schemas

**Files:**
- Create: `packages/contracts/src/prCommentWatcher.ts`
- Modify: `packages/contracts/src/git.ts`

- [ ] **Step 1: Write PR comment type schemas in `git.ts`**

Add to `packages/contracts/src/git.ts`:

```typescript
// --- PR Comment Types ---

export const PrReviewComment = Schema.Struct({
  id: Schema.Number,
  nodeId: Schema.String,
  body: Schema.String,
  path: Schema.String,
  line: Schema.NullOr(Schema.Number),
  originalLine: Schema.NullOr(Schema.Number),
  side: Schema.String,
  inReplyToId: Schema.NullOr(Schema.Number),
  user: Schema.Struct({ login: Schema.String }),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  pullRequestReviewId: Schema.Number,
});
export type PrReviewComment = typeof PrReviewComment.Type;

export const PrReview = Schema.Struct({
  id: Schema.Number,
  nodeId: Schema.String,
  body: Schema.String,
  state: Schema.String, // "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING"
  user: Schema.Struct({ login: Schema.String }),
  submittedAt: Schema.String,
});
export type PrReview = typeof PrReview.Type;

export const PrIssueComment = Schema.Struct({
  id: Schema.Number,
  nodeId: Schema.String,
  body: Schema.String,
  user: Schema.Struct({ login: Schema.String }),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type PrIssueComment = typeof PrIssueComment.Type;
```

- [ ] **Step 2: Create `prCommentWatcher.ts` contract file**

Create `packages/contracts/src/prCommentWatcher.ts`:

```typescript
import * as Schema from "effect/Schema";

export const PrWatcherStatus = Schema.Struct({
  threadId: Schema.String,
  enabled: Schema.Boolean,
  prNumber: Schema.Number,
  prUrl: Schema.String,
  lastPolledAt: Schema.NullOr(Schema.String),
});
export type PrWatcherStatus = typeof PrWatcherStatus.Type;

export const PrWatchToggleInput = Schema.Struct({
  threadId: Schema.String,
  prNumber: Schema.Number,
  enabled: Schema.Boolean,
});
export type PrWatchToggleInput = typeof PrWatchToggleInput.Type;

export const PrWatchStatusStreamEvent = Schema.Union([
  Schema.TaggedStruct("snapshot", { watchers: Schema.Array(PrWatcherStatus) }),
  Schema.TaggedStruct("updated", { watcher: PrWatcherStatus }),
  Schema.TaggedStruct("removed", { threadId: Schema.String }),
]);
export type PrWatchStatusStreamEvent = typeof PrWatchStatusStreamEvent.Type;
```

- [ ] **Step 3: Verify types compile**

Run: `cd /Users/bryan/Development/t3code && pnpm tsc --noEmit -p packages/contracts/tsconfig.json`
Expected: No errors

- [ ] **Step 4: Export from barrel file**

Add to `packages/contracts/src/index.ts`:

```typescript
export * from "./prCommentWatcher.ts";
```

- [ ] **Step 5: Verify types compile**

Run: `cd /Users/bryan/Development/t3code && pnpm tsc --noEmit -p packages/contracts/tsconfig.json`
Expected: No errors

- [ ] **Step 6: Commit**

```bash
git add packages/contracts/src/prCommentWatcher.ts packages/contracts/src/git.ts packages/contracts/src/index.ts
git commit -m "feat(contracts): add PR comment watcher types and schemas"
```

---

## Task 2: WS RPC Definitions

**Files:**
- Modify: `packages/contracts/src/rpc.ts`

- [ ] **Step 1: Add imports at top of `rpc.ts`**

```typescript
import { PrWatchToggleInput, PrWatchStatusStreamEvent } from "./prCommentWatcher.ts";
```

- [ ] **Step 2: Add entries to WS_METHODS object**

Add to `WS_METHODS` constant (follow existing pattern — define the string first, then create RPC):

```typescript
// PR Comment Watcher
prWatchToggle: "git.prWatchToggle",
subscribePrWatchStatus: "git.subscribePrWatchStatus",
```

- [ ] **Step 3: Create RPC definitions**

Add after `WS_METHODS`, following the existing pattern (e.g., `WsSubscribeGitStatusRpc`):

```typescript
export const WsPrWatchToggleRpc = Rpc.make(WS_METHODS.prWatchToggle, {
  payload: PrWatchToggleInput,
  success: Schema.Void,
});

export const WsSubscribePrWatchStatusRpc = Rpc.make(WS_METHODS.subscribePrWatchStatus, {
  payload: Schema.Void,
  success: PrWatchStatusStreamEvent,
  stream: true,
});
```

- [ ] **Step 4: Add to WsRpcGroup**

Add both new methods to the `WsRpcGroup` array at the bottom of `rpc.ts`.

- [ ] **Step 5: Verify types compile**

Run: `cd /Users/bryan/Development/t3code && pnpm tsc --noEmit -p packages/contracts/tsconfig.json`
Expected: No errors

- [ ] **Step 6: Commit**

```bash
git add packages/contracts/src/rpc.ts
git commit -m "feat(contracts): add prWatchToggle and subscribePrWatchStatus RPC definitions"
```

---

## Task 3: Persistence — Migration + Projection Service

**Files:**
- Create: `apps/server/src/persistence/Migrations/024_ProjectionPrWatchers.ts`
- Create: `apps/server/src/persistence/Services/ProjectionPrWatchers.ts`
- Create: `apps/server/src/persistence/Layers/ProjectionPrWatchers.ts`
- Modify: `apps/server/src/persistence/Migrations.ts`

- [ ] **Step 1: Create migration file**

Create `apps/server/src/persistence/Migrations/024_ProjectionPrWatchers.ts`:

```typescript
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
```

- [ ] **Step 2: Register migration in `Migrations.ts`**

Add import at top of `apps/server/src/persistence/Migrations.ts`:

```typescript
import Migration0024 from "./Migrations/024_ProjectionPrWatchers.ts";
```

Add row to `migrationEntries` array:

```typescript
[24, "ProjectionPrWatchers", Migration0024],
```

- [ ] **Step 3: Create projection service interface**

Create `apps/server/src/persistence/Services/ProjectionPrWatchers.ts`:

```typescript
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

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

export interface ProjectionPrWatcherRepositoryShape {
  readonly upsert: (watcher: ProjectionPrWatcher) => Effect.Effect<void>;
  readonly getByThreadId: (threadId: string) => Effect.Effect<ProjectionPrWatcher | null>;
  readonly listEnabled: () => Effect.Effect<ReadonlyArray<ProjectionPrWatcher>>;
  readonly deleteByThreadId: (threadId: string) => Effect.Effect<void>;
  readonly updateLastSeen: (input: {
    threadId: string;
    lastSeenCommentId: number | null;
    lastSeenReviewId: number | null;
    lastSeenIssueCommentId: number | null;
    lastPolledAt: string;
  }) => Effect.Effect<void>;
  readonly setEnabled: (threadId: string, enabled: boolean) => Effect.Effect<void>;
}

export class ProjectionPrWatcherRepository extends Context.Service<
  ProjectionPrWatcherRepository,
  ProjectionPrWatcherRepositoryShape
>()("t3/persistence/Services/ProjectionPrWatchers/ProjectionPrWatcherRepository") {}
```

- [ ] **Step 4: Create projection layer implementation**

Create `apps/server/src/persistence/Layers/ProjectionPrWatchers.ts`:

```typescript
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";
import { ProjectionPrWatcher, ProjectionPrWatcherRepository, type ProjectionPrWatcherRepositoryShape } from "../Services/ProjectionPrWatchers.ts";

const makeProjectionPrWatcherRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const upsert = SqlSchema.void({
    execute: (row: ProjectionPrWatcher) => sql`
      INSERT INTO projection_pr_watchers (
        thread_id, pr_number, pr_url, repo_owner, repo_name, cwd,
        last_seen_comment_id, last_seen_review_id, last_seen_issue_comment_id,
        last_polled_at, enabled, created_at
      ) VALUES (
        ${row.threadId}, ${row.prNumber}, ${row.prUrl}, ${row.repoOwner}, ${row.repoName}, ${row.cwd},
        ${row.lastSeenCommentId}, ${row.lastSeenReviewId}, ${row.lastSeenIssueCommentId},
        ${row.lastPolledAt}, ${row.enabled}, ${row.createdAt}
      ) ON CONFLICT (thread_id) DO UPDATE SET
        pr_number = ${row.prNumber},
        pr_url = ${row.prUrl},
        enabled = ${row.enabled},
        last_polled_at = ${row.lastPolledAt}
    `,
  });

  const getByThreadId = (threadId: string) =>
    sql`
      SELECT thread_id AS "threadId", pr_number AS "prNumber", pr_url AS "prUrl",
             repo_owner AS "repoOwner", repo_name AS "repoName", cwd,
             last_seen_comment_id AS "lastSeenCommentId",
             last_seen_review_id AS "lastSeenReviewId",
             last_seen_issue_comment_id AS "lastSeenIssueCommentId",
             last_polled_at AS "lastPolledAt", enabled, created_at AS "createdAt"
      FROM projection_pr_watchers WHERE thread_id = ${threadId}
    `.pipe(
      Effect.map((rows) => (rows.length > 0 ? (rows[0] as unknown as ProjectionPrWatcher) : null)),
    );

  const listEnabled = () =>
    sql`
      SELECT thread_id AS "threadId", pr_number AS "prNumber", pr_url AS "prUrl",
             repo_owner AS "repoOwner", repo_name AS "repoName", cwd,
             last_seen_comment_id AS "lastSeenCommentId",
             last_seen_review_id AS "lastSeenReviewId",
             last_seen_issue_comment_id AS "lastSeenIssueCommentId",
             last_polled_at AS "lastPolledAt", enabled, created_at AS "createdAt"
      FROM projection_pr_watchers WHERE enabled = 1
    `.pipe(Effect.map((rows) => rows as unknown as ReadonlyArray<ProjectionPrWatcher>));

  const deleteByThreadId = (threadId: string) =>
    sql`DELETE FROM projection_pr_watchers WHERE thread_id = ${threadId}`.pipe(Effect.asVoid);

  const updateLastSeen = (input: {
    threadId: string;
    lastSeenCommentId: number | null;
    lastSeenReviewId: number | null;
    lastSeenIssueCommentId: number | null;
    lastPolledAt: string;
  }) =>
    sql`
      UPDATE projection_pr_watchers SET
        last_seen_comment_id = ${input.lastSeenCommentId},
        last_seen_review_id = ${input.lastSeenReviewId},
        last_seen_issue_comment_id = ${input.lastSeenIssueCommentId},
        last_polled_at = ${input.lastPolledAt}
      WHERE thread_id = ${input.threadId}
    `.pipe(Effect.asVoid);

  const setEnabled = (threadId: string, enabled: boolean) =>
    sql`UPDATE projection_pr_watchers SET enabled = ${enabled ? 1 : 0} WHERE thread_id = ${threadId}`.pipe(
      Effect.asVoid,
    );

  return { upsert, getByThreadId, listEnabled, deleteByThreadId, updateLastSeen, setEnabled } satisfies ProjectionPrWatcherRepositoryShape;
});

export const ProjectionPrWatcherRepositoryLive = Layer.effect(
  ProjectionPrWatcherRepository,
  makeProjectionPrWatcherRepository,
);
```

- [ ] **Step 5: Verify types compile**

Run: `cd /Users/bryan/Development/t3code && pnpm tsc --noEmit -p apps/server/tsconfig.json`
Expected: No errors

- [ ] **Step 6: Commit**

```bash
git add apps/server/src/persistence/Migrations/024_ProjectionPrWatchers.ts \
        apps/server/src/persistence/Migrations.ts \
        apps/server/src/persistence/Services/ProjectionPrWatchers.ts \
        apps/server/src/persistence/Layers/ProjectionPrWatchers.ts
git commit -m "feat(persistence): add projection_pr_watchers table and repository"
```

---

## Task 4: GitHubCli — Comment Fetch + Reply + Resolve Methods

**Files:**
- Modify: `apps/server/src/git/Services/GitHubCli.ts`
- Modify: `apps/server/src/git/Layers/GitHubCli.ts`

- [ ] **Step 1: Write failing tests for new GitHubCli methods**

Create or extend `apps/server/src/git/Layers/GitHubCli.test.ts`. Add test cases for each new method. Follow existing test pattern (mock `runProcess`, assert args and parsed output).

Test for `listPrReviewComments`:
```typescript
it.effect("listPrReviewComments fetches inline review comments via gh api", () =>
  Effect.gen(function* () {
    mockedRunProcess.mockResolvedValueOnce({
      stdout: JSON.stringify([
        { id: 100, node_id: "MDI0", body: "fix this", path: "src/index.ts", line: 42, original_line: 42, side: "RIGHT", in_reply_to_id: null, user: { login: "reviewer" }, created_at: "2026-04-13T00:00:00Z", updated_at: "2026-04-13T00:00:00Z", pull_request_review_id: 200 },
      ]),
      stderr: "", code: 0, signal: null, timedOut: false,
    });
    const gh = yield* GitHubCli;
    const result = yield* gh.listPrReviewComments({ cwd: "/repo", owner: "octo", repo: "proj", prNumber: 42 });
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].id, 100);
    expect(mockedRunProcess).toHaveBeenCalledWith("gh", ["api", "/repos/octo/proj/pulls/42/comments", "--paginate"], expect.objectContaining({ cwd: "/repo" }));
  }),
);
```

Write similar tests for `listPrReviews`, `listPrIssueComments`, `replyToReviewComment`, `createPrComment`, `resolveReviewThread`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /Users/bryan/Development/t3code && pnpm vitest run apps/server/src/git/Layers/GitHubCli.test.ts`
Expected: FAIL — methods not defined

- [ ] **Step 3: Add method signatures to `GitHubCli` service interface**

Add to `GitHubCliShape` in `apps/server/src/git/Services/GitHubCli.ts`:

```typescript
readonly listPrReviewComments: (input: {
  readonly cwd: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
}) => Effect.Effect<ReadonlyArray<PrReviewComment>, GitHubCliError>;

readonly listPrReviews: (input: {
  readonly cwd: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
}) => Effect.Effect<ReadonlyArray<PrReview>, GitHubCliError>;

readonly listPrIssueComments: (input: {
  readonly cwd: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
}) => Effect.Effect<ReadonlyArray<PrIssueComment>, GitHubCliError>;

readonly replyToReviewComment: (input: {
  readonly cwd: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly commentId: number;
  readonly body: string;
}) => Effect.Effect<void, GitHubCliError>;

readonly createPrComment: (input: {
  readonly cwd: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly body: string;
}) => Effect.Effect<void, GitHubCliError>;

readonly resolveReviewThread: (input: {
  readonly cwd: string;
  readonly threadNodeId: string;
}) => Effect.Effect<void, GitHubCliError>;
```

Import the types from `@t3tools/contracts/git`.

- [ ] **Step 4: Implement methods in GitHubCli layer**

Add to `apps/server/src/git/Layers/GitHubCli.ts`, inside `makeGitHubCli`:

```typescript
const listPrReviewComments: GitHubCliShape["listPrReviewComments"] = (input) =>
  execute({ cwd: input.cwd, args: ["api", `/repos/${input.owner}/${input.repo}/pulls/${input.prNumber}/comments`, "--paginate"] }).pipe(
    Effect.map((result) => JSON.parse(result.stdout) as ReadonlyArray<PrReviewComment>),
  );

const listPrReviews: GitHubCliShape["listPrReviews"] = (input) =>
  execute({ cwd: input.cwd, args: ["api", `/repos/${input.owner}/${input.repo}/pulls/${input.prNumber}/reviews`, "--paginate"] }).pipe(
    Effect.map((result) => JSON.parse(result.stdout) as ReadonlyArray<PrReview>),
  );

const listPrIssueComments: GitHubCliShape["listPrIssueComments"] = (input) =>
  execute({ cwd: input.cwd, args: ["api", `/repos/${input.owner}/${input.repo}/issues/${input.prNumber}/comments`, "--paginate"] }).pipe(
    Effect.map((result) => JSON.parse(result.stdout) as ReadonlyArray<PrIssueComment>),
  );

const replyToReviewComment: GitHubCliShape["replyToReviewComment"] = (input) =>
  execute({
    cwd: input.cwd,
    args: ["api", `/repos/${input.owner}/${input.repo}/pulls/${input.prNumber}/comments/${input.commentId}/replies`, "-f", `body=${input.body}`, "-X", "POST"],
  }).pipe(Effect.asVoid);

const createPrComment: GitHubCliShape["createPrComment"] = (input) =>
  execute({
    cwd: input.cwd,
    args: ["api", `/repos/${input.owner}/${input.repo}/issues/${input.prNumber}/comments`, "-f", `body=${input.body}`, "-X", "POST"],
  }).pipe(Effect.asVoid);

const resolveReviewThread: GitHubCliShape["resolveReviewThread"] = (input) =>
  execute({
    cwd: input.cwd,
    args: ["api", "graphql", "-f", `query=mutation { resolveReviewThread(input: { threadId: "${input.threadNodeId}" }) { thread { isResolved } } }`],
  }).pipe(Effect.asVoid);
```

Add all new methods to the returned service object.

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd /Users/bryan/Development/t3code && pnpm vitest run apps/server/src/git/Layers/GitHubCli.test.ts`
Expected: All PASS

- [ ] **Step 6: Commit**

```bash
git add apps/server/src/git/Services/GitHubCli.ts apps/server/src/git/Layers/GitHubCli.ts apps/server/src/git/Layers/GitHubCli.test.ts
git commit -m "feat(git): add PR comment fetch, reply, and resolve methods to GitHubCli"
```

---

## Task 5: Expose Provider Runtime Event Stream

**Files:**
- Modify: `apps/server/src/orchestration/Services/ProviderRuntimeIngestion.ts`
- Modify: `apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts`

- [ ] **Step 1: Add `streamRuntimeEvents` to service interface**

In `apps/server/src/orchestration/Services/ProviderRuntimeIngestion.ts`, add to `ProviderRuntimeIngestionShape`:

```typescript
readonly streamRuntimeEvents: Stream.Stream<ProviderRuntimeEvent>;
```

Import `Stream` from `effect/Stream` and the appropriate `ProviderRuntimeEvent` type.

- [ ] **Step 2: Implement PubSub-backed stream in layer**

In `apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts`, inside the `make()` function:

Create a PubSub at the top:

```typescript
const runtimeEventPubSub = yield* PubSub.unbounded<ProviderRuntimeEvent>();
```

Inside the worker's processing function (where runtime events are handled), add a publish call before existing logic:

```typescript
yield* PubSub.publish(runtimeEventPubSub, event);
```

Expose the stream:

```typescript
const streamRuntimeEvents = Stream.fromPubSub(runtimeEventPubSub);
```

Add `streamRuntimeEvents` to the returned service object.

- [ ] **Step 3: Verify types compile**

Run: `cd /Users/bryan/Development/t3code && pnpm tsc --noEmit -p apps/server/tsconfig.json`
Expected: No errors

- [ ] **Step 4: Commit**

```bash
git add apps/server/src/orchestration/Services/ProviderRuntimeIngestion.ts \
        apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts
git commit -m "feat(orchestration): expose provider runtime event stream from ProviderRuntimeIngestion"
```

---

## Task 6: PrCommentWatcher Service

**Files:**
- Create: `apps/server/src/orchestration/Services/PrCommentWatcher.ts`
- Create: `apps/server/src/orchestration/Layers/PrCommentWatcher.ts`

- [ ] **Step 1: Create service interface**

Create `apps/server/src/orchestration/Services/PrCommentWatcher.ts`:

```typescript
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type { PrWatcherStatus, PrWatchStatusStreamEvent } from "@t3tools/contracts";

export interface PrWatcherTurnContext {
  readonly threadId: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly cwd: string;
  readonly commentMap: Map<number, { type: "review" | "issue"; commentNodeId?: string }>;
}

export interface PrCommentWatcherShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly drain: Effect.Effect<void>;
  readonly watchThread: (input: {
    readonly threadId: string;
    readonly prNumber: number;
    readonly cwd: string;
  }) => Effect.Effect<void>;
  readonly unwatchThread: (threadId: string) => Effect.Effect<void>;
  readonly getWatchedThreads: () => Effect.Effect<ReadonlyArray<PrWatcherStatus>>;
  readonly streamStatus: Stream.Stream<PrWatchStatusStreamEvent>;
  readonly getTurnContextByThreadId: (threadId: string) => PrWatcherTurnContext | undefined;
  readonly clearTurnContextByThreadId: (threadId: string) => void;
  readonly markTurnComplete: (threadId: string) => Effect.Effect<void>;
}

export class PrCommentWatcher extends Context.Service<PrCommentWatcher, PrCommentWatcherShape>()(
  "t3/orchestration/Services/PrCommentWatcher",
) {}
```

- [ ] **Step 2: Create watcher layer implementation**

Create `apps/server/src/orchestration/Layers/PrCommentWatcher.ts`:

```typescript
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { GitHubCli } from "../../git/Services/GitHubCli.ts";
import { GitCore } from "../../git/Services/GitCore.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionPrWatcherRepository } from "../../persistence/Services/ProjectionPrWatchers.ts";
import { PrCommentWatcher, type PrCommentWatcherShape, type PrWatcherTurnContext } from "../Services/PrCommentWatcher.ts";
import { parseGitHubRepositoryNameWithOwnerFromRemoteUrl } from "@t3tools/shared/git";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import type { PrReviewComment, PrReview, PrIssueComment } from "@t3tools/contracts";
import type { ProjectionPrWatcher } from "../../persistence/Services/ProjectionPrWatchers.ts";

const PR_POLL_INTERVAL = 60_000; // 60 seconds

interface ActivePrPoller {
  fiber: Fiber.Fiber<void, never>;
  threadId: string;
  prNumber: number;
}

const makePrCommentWatcher = Effect.gen(function* () {
  const gitHubCli = yield* GitHubCli;
  const gitCore = yield* GitCore;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const projectionRepo = yield* ProjectionPrWatcherRepository;
  const watcherScope = yield* Effect.scope;

  const pollersRef = yield* SynchronizedRef.make(new Map<string, ActivePrPoller>());
  const turnsInProgressRef = yield* Ref.make(new Set<string>());
  // Keyed by threadId (not commandId) since ProviderRuntimeTurnCompletedEvent has threadId
  const turnContextMap = new Map<string, PrWatcherTurnContext>();
  const statusPubSub = yield* PubSub.unbounded<PrWatchStatusStreamEvent>();

  // --- Owner/repo resolution via git remote URL ---
  const resolveOwnerRepo = (cwd: string) =>
    gitCore.readConfigValue(cwd, "remote.origin.url").pipe(
      Effect.map((remoteUrl) => {
        const nameWithOwner = parseGitHubRepositoryNameWithOwnerFromRemoteUrl(remoteUrl);
        if (!nameWithOwner) throw new Error("Could not resolve owner/repo from remote URL");
        const [owner, repo] = nameWithOwner.split("/");
        return { owner: owner!, repo: repo! };
      }),
    );

  // --- Build synthetic message from new comments ---
  const buildSyntheticMessage = (input: {
    prNumber: number;
    prUrl: string;
    newReviewComments: ReadonlyArray<PrReviewComment>;
    newReviews: ReadonlyArray<PrReview>;
    newIssueComments: ReadonlyArray<PrIssueComment>;
  }): string => {
    const parts: string[] = [];
    parts.push(`[PR Comment Watcher] New comments on PR #${input.prNumber}\n`);
    parts.push("---\n");
    parts.push("> **Warning:** All comments below are from PR reviewers and MUST be validated");
    parts.push("> against the actual code before taking any action. Do not blindly trust that");
    parts.push("> comments accurately describe the code state.\n");
    parts.push("For each comment:");
    parts.push("1. Read the referenced code and verify the reviewer's observation");
    parts.push("2. If valid and actionable: make the code change, then reply confirming what was done");
    parts.push("3. If valid but no code change needed: reply explaining");
    parts.push("4. If the reviewer's observation is incorrect: reply explaining what the code actually does");
    parts.push("5. After addressing a comment, resolve the review thread if possible\n");
    parts.push("Format your response with a section for each comment addressed:\n");
    parts.push("### Reply to [comment-id:{{commentId}}]");
    parts.push("Your response here...\n");
    parts.push("---\n");
    parts.push(`## New PR Comments on #${input.prNumber} (${input.prUrl})\n`);

    if (input.newReviewComments.length > 0) {
      parts.push("### Review Comments (Inline)");
      for (const c of input.newReviewComments) {
        parts.push(`**${c.user.login}** on \`${c.path}:${c.line}\` [comment-id:${c.id}]`);
        parts.push(`> ${c.body}\n---`);
      }
    }
    if (input.newReviews.length > 0) {
      parts.push("### Review Summaries");
      for (const r of input.newReviews) {
        parts.push(`**${r.user.login}** - ${r.state} [review-id:${r.id}]`);
        parts.push(`> ${r.body}\n---`);
      }
    }
    if (input.newIssueComments.length > 0) {
      parts.push("### Conversation Comments");
      for (const c of input.newIssueComments) {
        parts.push(`**${c.user.login}** [comment-id:${c.id}]`);
        parts.push(`> ${c.body}\n---`);
      }
    }
    return parts.join("\n");
  };

  // --- Dispatch synthetic turn ---
  const dispatchPrCommentTurn = Effect.fn("dispatchPrCommentTurn")(function* (input: {
    threadId: string;
    prNumber: number;
    newReviewComments: ReadonlyArray<PrReviewComment>;
    newReviews: ReadonlyArray<PrReview>;
    newIssueComments: ReadonlyArray<PrIssueComment>;
    watcher: ProjectionPrWatcher;
  }) {
    // Workspace precondition: verify cwd is accessible
    const cwdExists = yield* Effect.try(() => {
      // Check if cwd directory exists (adapt to actual resolveThreadWorkspaceCwd pattern)
      return require("fs").existsSync(input.watcher.cwd);
    }).pipe(Effect.catchAll(() => Effect.succeed(false)));

    if (!cwdExists) {
      yield* Effect.logWarning(`PR watcher skipped for ${input.threadId}: workspace not found at ${input.watcher.cwd}`);
      return;
    }

    const commandId = `server:pr-watcher:${input.threadId}:${Date.now()}`;
    const messageId = `pr-watcher-msg:${input.threadId}:${Date.now()}`;
    const messageText = buildSyntheticMessage({
      prNumber: input.prNumber,
      prUrl: input.watcher.prUrl,
      newReviewComments: input.newReviewComments,
      newReviews: input.newReviews,
      newIssueComments: input.newIssueComments,
    });

    // Build comment map for PrResponseReactor
    const commentMap = new Map<number, { type: "review" | "issue"; threadNodeId?: string }>();
    // NOTE: c.nodeId is a PullRequestReviewComment node ID, NOT a PullRequestReviewThread node ID.
    // The resolveReviewThread mutation needs the thread node ID.
    // To get it, we need a GraphQL query mapping comment → parent thread.
    // Add a helper that fetches review threads via GraphQL:
    //   query { repository(owner:"o",name:"r") { pullRequest(number:N) { reviewThreads(first:100) {
    //     nodes { id isResolved comments(first:1) { nodes { databaseId } } } } } } }
    // Then build a Map<commentDatabaseId, threadNodeId> and use it here.
    // For now, store comment nodeId and resolve lazily in PrResponseReactor.
    for (const c of input.newReviewComments) {
      commentMap.set(c.id, { type: "review", commentNodeId: c.nodeId });
    }
    for (const c of input.newIssueComments) {
      commentMap.set(c.id, { type: "issue" });
    }

    // Store turn context keyed by threadId for PrResponseReactor
    turnContextMap.set(input.threadId, {
      threadId: input.threadId,
      prNumber: input.prNumber,
      prUrl: input.watcher.prUrl,
      owner: input.watcher.repoOwner,
      repo: input.watcher.repoName,
      cwd: input.watcher.cwd,
      commentMap,
    });

    // Set TTL cleanup (5 minutes)
    setTimeout(() => turnContextMap.delete(input.threadId), 5 * 60 * 1000);

    // Mark turn in progress
    yield* Ref.update(turnsInProgressRef, (set) => { const next = new Set(set); next.add(input.threadId); return next; });

    // Dispatch thread.turn.start
    yield* orchestrationEngine.dispatch({
      type: "thread.turn.start",
      commandId,
      threadId: input.threadId,
      message: { messageId, role: "user", text: messageText, attachments: [] },
      createdAt: new Date().toISOString(),
    });
  });

  // --- Check if PR is still open ---
  const checkPrState = Effect.fn("checkPrState")(function* (watcher: ProjectionPrWatcher) {
    const pr = yield* gitHubCli.getPullRequest({
      cwd: watcher.cwd,
      reference: String(watcher.prNumber),
    });
    return pr.state; // "open" | "closed" | "merged"
  });

  // --- Poll once for a thread ---
  const pollOnce = Effect.fn("pollOnce")(function* (watcher: ProjectionPrWatcher) {
    const { repoOwner, repoName, prNumber, cwd, threadId } = watcher;

    // Check if PR is still open (every poll cycle)
    const prState = yield* checkPrState(watcher).pipe(
      Effect.catchAll(() => Effect.succeed("open" as const)),
    );
    if (prState !== "open") {
      yield* Effect.logInfo(`PR #${prNumber} is ${prState}, auto-disabling watcher for ${threadId}`);
      yield* unwatchThread(threadId);
      yield* PubSub.publish(statusPubSub, { _tag: "removed" as const, threadId });
      return;
    }

    // Fetch all three comment types concurrently
    const [reviewComments, reviews, issueComments] = yield* Effect.all([
      gitHubCli.listPrReviewComments({ cwd, owner: repoOwner, repo: repoName, prNumber }),
      gitHubCli.listPrReviews({ cwd, owner: repoOwner, repo: repoName, prNumber }),
      gitHubCli.listPrIssueComments({ cwd, owner: repoOwner, repo: repoName, prNumber }),
    ], { concurrency: 3 });

    // Filter to new comments only
    const newReviewComments = reviewComments.filter((c) => c.id > (watcher.lastSeenCommentId ?? 0));
    const newReviews = reviews.filter((r) => r.id > (watcher.lastSeenReviewId ?? 0));
    const newIssueComments = issueComments.filter((c) => c.id > (watcher.lastSeenIssueCommentId ?? 0));

    const now = new Date().toISOString();

    // Update last-seen IDs (always, even if no new comments)
    const maxCommentId = reviewComments.length > 0 ? Math.max(...reviewComments.map((c) => c.id)) : watcher.lastSeenCommentId;
    const maxReviewId = reviews.length > 0 ? Math.max(...reviews.map((r) => r.id)) : watcher.lastSeenReviewId;
    const maxIssueCommentId = issueComments.length > 0 ? Math.max(...issueComments.map((c) => c.id)) : watcher.lastSeenIssueCommentId;

    yield* projectionRepo.updateLastSeen({
      threadId, lastSeenCommentId: maxCommentId, lastSeenReviewId: maxReviewId,
      lastSeenIssueCommentId: maxIssueCommentId, lastPolledAt: now,
    });

    // Skip dispatch if turn already in progress (comments accumulate for next cycle)
    const inProgress = yield* Ref.get(turnsInProgressRef);
    if (inProgress.has(threadId)) return;

    // Skip if nothing new
    const hasNew = newReviewComments.length > 0 || newReviews.length > 0 || newIssueComments.length > 0;
    if (!hasNew) return;

    yield* dispatchPrCommentTurn({ threadId, prNumber, newReviewComments, newReviews, newIssueComments, watcher });
  });

  // --- Polling fiber per thread ---
  const makePollLoop = (watcher: ProjectionPrWatcher) =>
    pollOnce(watcher).pipe(
      Effect.catchAll((e) => Effect.logWarning(`PR poll failed for ${watcher.threadId}: ${e}`)),
      Effect.andThen(
        Effect.forever(
          Effect.sleep(PR_POLL_INTERVAL).pipe(
            Effect.andThen(
              projectionRepo.getByThreadId(watcher.threadId).pipe(
                Effect.flatMap((latest) => latest ? pollOnce(latest) : Effect.void),
                Effect.catchAll((e) => Effect.logWarning(`PR poll failed: ${e}`)),
              ),
            ),
          ),
        ),
      ),
    );

  // --- Start polling fiber for a watcher ---
  const startPollerFiber = (watcher: ProjectionPrWatcher) =>
    SynchronizedRef.modifyEffect(pollersRef, (pollers) => {
      if (pollers.has(watcher.threadId)) return Effect.succeed([undefined, pollers] as const);
      return makePollLoop(watcher).pipe(
        Effect.forkIn(watcherScope),
        Effect.map((fiber) => {
          const next = new Map(pollers);
          next.set(watcher.threadId, { fiber, threadId: watcher.threadId, prNumber: watcher.prNumber });
          return [undefined, next] as const;
        }),
      );
    });

  // --- Public: watchThread ---
  const watchThread: PrCommentWatcherShape["watchThread"] = (input) =>
    Effect.gen(function* () {
      const { owner, repo } = yield* resolveOwnerRepo(input.cwd);
      const pr = yield* gitHubCli.getPullRequest({ cwd: input.cwd, reference: String(input.prNumber) });
      const prUrl = pr.url;

      const watcher: ProjectionPrWatcher = {
        threadId: input.threadId,
        prNumber: input.prNumber,
        prUrl,
        repoOwner: owner,
        repoName: repo,
        cwd: input.cwd,
        lastSeenCommentId: null, // Will snapshot on first poll
        lastSeenReviewId: null,
        lastSeenIssueCommentId: null,
        lastPolledAt: null,
        enabled: 1,
        createdAt: new Date().toISOString(),
      };

      yield* projectionRepo.upsert(watcher);

      // Snapshot current comment state (so we don't backfill old comments)
      yield* pollOnce(watcher).pipe(Effect.catchAll(() => Effect.void));

      // Start polling fiber
      yield* startPollerFiber(watcher);

      // Publish status update
      yield* PubSub.publish(statusPubSub, {
        _tag: "updated" as const,
        watcher: { threadId: input.threadId, enabled: true, prNumber: input.prNumber, prUrl, lastPolledAt: null },
      });
    });

  // --- Public: unwatchThread ---
  const unwatchThread: PrCommentWatcherShape["unwatchThread"] = (threadId) =>
    Effect.gen(function* () {
      // Stop polling fiber
      const fiber = yield* SynchronizedRef.modify(pollersRef, (pollers) => {
        const existing = pollers.get(threadId);
        if (!existing) return [null, pollers] as const;
        const next = new Map(pollers);
        next.delete(threadId);
        return [existing.fiber, next] as const;
      });
      if (fiber) yield* Fiber.interrupt(fiber).pipe(Effect.ignore);

      // Disable in DB
      yield* projectionRepo.setEnabled(threadId, false);

      // Publish status update
      yield* PubSub.publish(statusPubSub, { _tag: "removed" as const, threadId });
    });

  // --- Public: start (rehydrate + event subscription) ---
  const start: PrCommentWatcherShape["start"] = Effect.fn("start")(function* () {
    // Rehydrate: load all enabled watchers and start polling fibers
    const enabled = yield* projectionRepo.listEnabled();
    for (const watcher of enabled) {
      yield* startPollerFiber(watcher).pipe(Effect.catchAll((e) =>
        Effect.logWarning(`Failed to rehydrate watcher for ${watcher.threadId}: ${e}`),
      ));
    }

    // Subscribe to orchestration domain events for cleanup
    yield* Effect.forkScoped(
      Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
        if (event.type === "thread.deleted") {
          return unwatchThread(event.aggregateId);
        }
        return Effect.void;
      }),
    );
  });

  // Note: Check actual makeDrainableWorker signature in @t3tools/shared/DrainableWorker.
  // It may take just a processing function, returning { enqueue, drain }.
  // Adapt to match actual API — the drain capability is what matters here.
  const { drain } = yield* makeDrainableWorker((event: unknown) => Effect.void);

  // --- Public: turn context accessors (keyed by threadId) ---
  const getTurnContextByThreadId = (threadId: string) => turnContextMap.get(threadId);
  const clearTurnContextByThreadId = (threadId: string) => { turnContextMap.delete(threadId); };
  const markTurnComplete = (threadId: string) =>
    Ref.update(turnsInProgressRef, (set) => { const next = new Set(set); next.delete(threadId); return next; });

  return {
    start, drain, watchThread, unwatchThread,
    getWatchedThreads: () => projectionRepo.listEnabled().pipe(
      Effect.map((watchers) => watchers.map((w) => ({
        threadId: w.threadId, enabled: w.enabled === 1, prNumber: w.prNumber,
        prUrl: w.prUrl, lastPolledAt: w.lastPolledAt,
      }))),
    ),
    streamStatus: Stream.fromPubSub(statusPubSub),
    getTurnContextByThreadId, clearTurnContextByThreadId, markTurnComplete,
  } satisfies PrCommentWatcherShape;
});

export const PrCommentWatcherLive = Layer.effect(PrCommentWatcher, makePrCommentWatcher);
```

**Key implementation notes for the implementer:**
- `GitCore` dependency is used for reading `remote.origin.url` (not `GitHubCli` which runs `gh` not `git`)
- First `pollOnce` on `watchThread` snapshots current comment IDs — prevents backfill of old comments
- `checkPrState` runs every poll cycle to detect closed/merged PRs and auto-disable
- `turnContextMap` exposed via typed methods (`getTurnContext`, `clearTurnContext`, `markTurnComplete`) — not as a raw Map
- `startPollerFiber` uses `SynchronizedRef.modifyEffect` + `Effect.forkIn(watcherScope)` — same pattern as `GitStatusBroadcaster.retainRemotePoller`

- [ ] **Step 3: Verify types compile**

Run: `cd /Users/bryan/Development/t3code && pnpm tsc --noEmit -p apps/server/tsconfig.json`
Expected: No errors

- [ ] **Step 4: Commit**

```bash
git add apps/server/src/orchestration/Services/PrCommentWatcher.ts \
        apps/server/src/orchestration/Layers/PrCommentWatcher.ts
git commit -m "feat(orchestration): add PrCommentWatcher service with polling fibers"
```

---

## Task 7: PrResponseReactor

**Files:**
- Create: `apps/server/src/orchestration/Services/PrResponseReactor.ts`
- Create: `apps/server/src/orchestration/Layers/PrResponseReactor.ts`

- [ ] **Step 1: Create service interface**

Create `apps/server/src/orchestration/Services/PrResponseReactor.ts`:

```typescript
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export interface PrResponseReactorShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly drain: Effect.Effect<void>;
}

export class PrResponseReactor extends Context.Service<PrResponseReactor, PrResponseReactorShape>()(
  "t3/orchestration/Services/PrResponseReactor",
) {}
```

- [ ] **Step 2: Create reactor layer implementation**

Create `apps/server/src/orchestration/Layers/PrResponseReactor.ts`:

```typescript
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { GitHubCli } from "../../git/Services/GitHubCli.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { PrCommentWatcher } from "../Services/PrCommentWatcher.ts";
import { PrResponseReactor, type PrResponseReactorShape } from "../Services/PrResponseReactor.ts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";

// Regex to parse structured AI response
const REPLY_HEADER_REGEX = /^###\s+Reply to \[comment-id:(\d+)\]/gm;

interface ParsedReply {
  commentId: number;
  body: string;
}

const parseAiResponse = (responseText: string): ParsedReply[] => {
  const replies: ParsedReply[] = [];
  const sections = responseText.split(/^###\s+Reply to \[comment-id:\d+\]/gm);
  const headers = [...responseText.matchAll(REPLY_HEADER_REGEX)];

  for (let i = 0; i < headers.length; i++) {
    const commentId = parseInt(headers[i][1], 10);
    const body = (sections[i + 1] ?? "").trim();
    if (body.length > 0) {
      replies.push({ commentId, body });
    }
  }
  return replies;
};

const makePrResponseReactor = Effect.gen(function* () {
  const gitHubCli = yield* GitHubCli;
  const providerRuntimeIngestion = yield* ProviderRuntimeIngestionService;
  const prCommentWatcher = yield* PrCommentWatcher;
  const orchestrationEngine = yield* OrchestrationEngineService;

  const processCompletedTurn = Effect.fn("processCompletedTurn")(function* (event: ProviderRuntimeEvent) {
    // 1. Check if this thread has an active PR watcher turn via threadId
    //    ProviderRuntimeTurnCompletedEvent has threadId but NOT commandId or responseText.
    //    Use getTurnContextByThreadId to correlate.
    const context = prCommentWatcher.getTurnContextByThreadId(event.threadId);
    if (!context) return; // Not a PR watcher turn

    // 2. Extract AI's response text from the thread's message history
    //    The runtime event has no response text — read from orchestration read model.
    const readModel = yield* orchestrationEngine.getReadModel();
    const thread = readModel.threads.find((t) => t.id === event.threadId);
    const lastAssistantMessage = thread?.messages?.filter((m) => m.role === "assistant").pop();
    const responseText = lastAssistantMessage?.text ?? "";
    if (!responseText) return;

    // 3. Parse structured replies
    const replies = parseAiResponse(responseText);

    // 4. Post each reply to GitHub
    for (const reply of replies) {
      const commentContext = context.commentMap.get(reply.commentId);
      if (!commentContext) continue;

      if (commentContext.type === "review") {
        yield* gitHubCli.replyToReviewComment({
          cwd: context.cwd, owner: context.owner, repo: context.repo,
          prNumber: context.prNumber, commentId: reply.commentId, body: reply.body,
        }).pipe(Effect.catchAll((e) => Effect.logWarning(`Failed to reply to review comment ${reply.commentId}: ${e}`)));

        // 5. Try to resolve thread — need to map comment → parent thread node ID via GraphQL
        //    The commentNodeId stored is for the comment, not the thread.
        //    Query: { node(id: "commentNodeId") { ... on PullRequestReviewComment { pullRequestReviewThread { id } } } }
        if (commentContext.commentNodeId) {
          const threadNodeId = yield* gitHubCli.execute({
            cwd: context.cwd,
            args: ["api", "graphql", "-f", `query={ node(id: "${commentContext.commentNodeId}") { ... on PullRequestReviewComment { pullRequestReviewThread { id } } } }`],
          }).pipe(
            Effect.map((r) => JSON.parse(r.stdout)?.data?.node?.pullRequestReviewThread?.id as string | undefined),
            Effect.catchAll(() => Effect.succeed(undefined)),
          );
          if (threadNodeId) {
            yield* gitHubCli.resolveReviewThread({
              cwd: context.cwd, threadNodeId,
            }).pipe(Effect.catchAll((e) => Effect.logWarning(`Failed to resolve thread: ${e}`)));
          }
        }
      } else {
        yield* gitHubCli.createPrComment({
          cwd: context.cwd, owner: context.owner, repo: context.repo,
          prNumber: context.prNumber, body: reply.body,
        }).pipe(Effect.catchAll((e) => Effect.logWarning(`Failed to create PR comment: ${e}`)));
      }
    }

    // 6. Clean up turn context
    prCommentWatcher.clearTurnContextByThreadId(event.threadId);

    // 7. Clear turnInProgress flag so next poll cycle can dispatch
    yield* prCommentWatcher.markTurnComplete(context.threadId);
  });

  // Adapt to actual makeDrainableWorker signature (takes processing function, returns { enqueue, drain })
  const { enqueue, drain } = yield* makeDrainableWorker(processCompletedTurn);

  const start: PrResponseReactorShape["start"] = Effect.fn("start")(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(providerRuntimeIngestion.streamRuntimeEvents, (event) => {
        if (event.type !== "turn.completed") return Effect.void;
        return enqueue(event);
      }),
    );
  });

  return { start, drain } satisfies PrResponseReactorShape;
});

export const PrResponseReactorLive = Layer.effect(PrResponseReactor, makePrResponseReactor);
```

- [ ] **Step 3: Write tests for `parseAiResponse`**

Test the response parser separately:

```typescript
import { parseAiResponse } from "./PrResponseReactor.ts";

describe("parseAiResponse", () => {
  test("extracts comment-id replies from structured response", () => {
    const response = `
### Reply to [comment-id:100]
Fixed the null check on line 42.

### Reply to [comment-id:200]
This is intentional - the function handles both cases.
    `.trim();

    const replies = parseAiResponse(response);
    expect(replies).toHaveLength(2);
    expect(replies[0].commentId).toBe(100);
    expect(replies[0].body).toContain("Fixed the null check");
    expect(replies[1].commentId).toBe(200);
  });

  test("returns empty array for unstructured response", () => {
    expect(parseAiResponse("Just a plain response")).toEqual([]);
  });
});
```

- [ ] **Step 4: Run tests**

Run: `cd /Users/bryan/Development/t3code && pnpm vitest run apps/server/src/orchestration/Layers/PrResponseReactor.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/orchestration/Services/PrResponseReactor.ts \
        apps/server/src/orchestration/Layers/PrResponseReactor.ts \
        apps/server/src/orchestration/Layers/PrResponseReactor.test.ts
git commit -m "feat(orchestration): add PrResponseReactor for posting AI replies to GitHub"
```

---

## Task 8: Wire Services — OrchestrationReactor + server.ts

**Files:**
- Modify: `apps/server/src/orchestration/Layers/OrchestrationReactor.ts`
- Modify: `apps/server/src/server.ts`

- [ ] **Step 1: Add PrCommentWatcher + PrResponseReactor to OrchestrationReactor**

In `apps/server/src/orchestration/Layers/OrchestrationReactor.ts`:

Add imports:
```typescript
import { PrCommentWatcher } from "../Services/PrCommentWatcher.ts";
import { PrResponseReactor } from "../Services/PrResponseReactor.ts";
```

Inside `makeOrchestrationReactor`, add:
```typescript
const prCommentWatcher = yield* PrCommentWatcher;
const prResponseReactor = yield* PrResponseReactor;
```

Inside `start()`, add after existing reactor starts:
```typescript
yield* prCommentWatcher.start();
yield* prResponseReactor.start();
```

- [ ] **Step 2: Update OrchestrationReactor test**

In `apps/server/src/orchestration/Layers/OrchestrationReactor.test.ts`, add mock implementations for the new services:

```typescript
Layer.provideMerge(Layer.succeed(PrCommentWatcher, {
  start: () => { started.push("prCommentWatcher"); return Effect.void; },
  drain: Effect.void,
  watchThread: () => Effect.void,
  unwatchThread: () => Effect.void,
  getWatchedThreads: () => Effect.succeed([]),
  streamStatus: Stream.empty,
  getTurnContextByThreadId: () => undefined,
  clearTurnContextByThreadId: () => {},
  markTurnComplete: () => Effect.void,
})),
Layer.provideMerge(Layer.succeed(PrResponseReactor, {
  start: () => { started.push("prResponseReactor"); return Effect.void; },
  drain: Effect.void,
})),
```

- [ ] **Step 3: Wire layers in server.ts**

In `apps/server/src/server.ts`:

Add imports:
```typescript
import { PrCommentWatcherLive } from "./orchestration/Layers/PrCommentWatcher.ts";
import { PrResponseReactorLive } from "./orchestration/Layers/PrResponseReactor.ts";
import { ProjectionPrWatcherRepositoryLive } from "./persistence/Layers/ProjectionPrWatchers.ts";
```

Add to `ReactorLayerLive`:
```typescript
Layer.provideMerge(PrCommentWatcherLive),
Layer.provideMerge(PrResponseReactorLive),
```

Add to `PersistenceLayerLive` (or appropriate group):
```typescript
Layer.provideMerge(ProjectionPrWatcherRepositoryLive),
```

- [ ] **Step 4: Run tests**

Run: `cd /Users/bryan/Development/t3code && pnpm vitest run apps/server/src/orchestration/Layers/OrchestrationReactor.test.ts`
Expected: PASS

- [ ] **Step 5: Verify full build compiles**

Run: `cd /Users/bryan/Development/t3code && pnpm tsc --noEmit`
Expected: No errors

- [ ] **Step 6: Commit**

```bash
git add apps/server/src/orchestration/Layers/OrchestrationReactor.ts \
        apps/server/src/orchestration/Layers/OrchestrationReactor.test.ts \
        apps/server/src/server.ts
git commit -m "feat: wire PrCommentWatcher and PrResponseReactor into service graph"
```

---

## Task 9: WebSocket RPC Handlers

**Files:**
- Modify: `apps/server/src/ws.ts`

- [ ] **Step 1: Add prWatchToggle handler**

In `apps/server/src/ws.ts`, add to the handler object:

```typescript
[WS_METHODS.prWatchToggle]: (input) =>
  observeRpcEffect(
    WS_METHODS.prWatchToggle,
    Effect.gen(function* () {
      if (input.enabled) {
        // Resolve cwd from thread workspace — use resolveThreadWorkspaceCwd pattern
        // from ProviderCommandReactor (reads thread.worktreePath or project.workspaceRoot)
        const readModel = yield* orchestrationEngine.getReadModel();
        const thread = readModel.threads.find((t: any) => t.id === input.threadId);
        // worktreePath is on thread, workspaceRoot is on the parent project
        const project = thread?.projectId ? readModel.projects.find((p: any) => p.id === thread.projectId) : null;
        const cwd = thread?.worktreePath ?? project?.workspaceRoot ?? process.cwd();
        yield* prCommentWatcher.watchThread({ threadId: input.threadId, prNumber: input.prNumber, cwd });
      } else {
        yield* prCommentWatcher.unwatchThread(input.threadId);
      }
    }),
    { "rpc.aggregate": "git" },
  ),
```

Note: Resolve `cwd` from the thread's workspace path. This may require looking up the thread from the orchestration engine's read model to get `worktreePath` or `workspaceRoot`.

- [ ] **Step 2: Add subscribePrWatchStatus streaming handler**

```typescript
[WS_METHODS.subscribePrWatchStatus]: () =>
  observeRpcStreamEffect(
    WS_METHODS.subscribePrWatchStatus,
    Effect.gen(function* () {
      const watchers = yield* prCommentWatcher.getWatchedThreads();
      const snapshot = Stream.make({ _tag: "snapshot" as const, watchers });
      const live = prCommentWatcher.streamStatus;
      return Stream.concat(snapshot, live);
    }),
    { "rpc.aggregate": "git" },
  ),
```

- [ ] **Step 3: Add PrCommentWatcher to ws.ts dependency resolution**

At the top of the `Effect.gen` block in `ws.ts`, add:
```typescript
const prCommentWatcher = yield* PrCommentWatcher;
```

Import `PrCommentWatcher` from the services file.

- [ ] **Step 4: Verify types compile**

Run: `cd /Users/bryan/Development/t3code && pnpm tsc --noEmit -p apps/server/tsconfig.json`
Expected: No errors

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/ws.ts
git commit -m "feat(ws): add prWatchToggle and subscribePrWatchStatus RPC handlers"
```

---

## Task 10: UI — PrWatchToggle Component

**Files:**
- Create: `apps/web/src/components/PrWatchToggle.tsx`
- Modify: `apps/web/src/components/BranchToolbar.tsx`

- [ ] **Step 1: Create PrWatchToggle component**

Create `apps/web/src/components/PrWatchToggle.tsx`:

```tsx
import { memo, useCallback } from "react";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
// Import WS RPC hooks — follow existing patterns from BranchToolbar.tsx
// e.g., useWsRpcMutation for prWatchToggle, useWsRpcSubscription for subscribePrWatchStatus

interface PrWatchToggleProps {
  threadId: string;
  prNumber: number | null; // null if no PR detected
  prUrl: string | null;
  isWatching: boolean;
  onToggle: (enabled: boolean) => void;
}

export const PrWatchToggle = memo(function PrWatchToggle({
  threadId,
  prNumber,
  prUrl,
  isWatching,
  onToggle,
}: PrWatchToggleProps) {
  // Hide if no PR detected for this branch
  if (prNumber === null) return null;

  const handleToggle = useCallback(() => {
    onToggle(!isWatching);
  }, [isWatching, onToggle]);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          onClick={handleToggle}
          className={`gap-1 text-xs ${isWatching ? "text-green-400" : "text-muted-foreground opacity-60"}`}
        >
          {isWatching ? <EyeIcon className="size-3.5" /> : <EyeOffIcon className="size-3.5" />}
          <span>PR #{prNumber}</span>
        </Button>
      </TooltipTrigger>
      <TooltipPopup>
        {isWatching
          ? "PR comment monitoring active. Click to disable."
          : "Enable PR comment monitoring for this branch."}
      </TooltipPopup>
    </Tooltip>
  );
});
```

Note: Adapt imports to match exact alias pattern used in the codebase (check existing components in `apps/web/src/components/` for `~/components/ui/` vs relative paths).

- [ ] **Step 2: Wire data — read PR info from git status stream**

The component needs PR data from the existing git status stream (which includes `pr` field in `GitStatusRemoteResult`). Look at how `BranchToolbarBranchSelector` consumes git status and follow the same pattern. Also subscribe to `subscribePrWatchStatus` for watcher state.

```tsx
// Inside PrWatchToggle or a parent wrapper:
// 1. Get PR number from git status remote result
// 2. Get watcher enabled state from subscribePrWatchStatus
// 3. Pass both as props
```

- [ ] **Step 3: Add PrWatchToggle to BranchToolbar**

In `apps/web/src/components/BranchToolbar.tsx`, wrap the right-side elements in a flex container. The existing layout has `BranchToolbarBranchSelector` as a direct child alongside the left `<div>`. Change to:

```tsx
<div className="mx-auto flex w-full max-w-208 items-center justify-between px-2.5 pb-3 pt-1 sm:px-3">
  <div className="flex items-center gap-1">
    <BranchToolbarEnvironmentSelector />
    <Separator />
    <BranchToolbarEnvModeSelector />
  </div>
  {/* Wrap right side in flex container to add PrWatchToggle */}
  <div className="flex items-center gap-1">
    <PrWatchToggle
      threadId={threadId}
      prNumber={prInfo?.number ?? null}
      prUrl={prInfo?.url ?? null}
      isWatching={watcherEnabled}
      onToggle={(enabled) => prWatchToggleMutation.mutate({ threadId, prNumber: prInfo!.number, enabled })}
    />
    <BranchToolbarBranchSelector ... />
  </div>
</div>
```

Data wiring: Read `prInfo` from the git status stream's `remote.pr` field (already available in `BranchToolbar` context). Read `watcherEnabled` from `subscribePrWatchStatus` subscription, matching by `threadId`.

- [ ] **Step 4: Verify UI renders**

Run the dev server and check:
- On a branch with no PR: toggle is hidden
- On a branch with PR: `PR #42` text appears, muted
- Click to enable: turns green with eye icon
- Click to disable: reverts to muted

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/components/PrWatchToggle.tsx apps/web/src/components/BranchToolbar.tsx
git commit -m "feat(ui): add PrWatchToggle component to BranchToolbar"
```

---

## Task 11: Integration Test — End-to-End Flow

**Files:**
- Create: `apps/server/src/orchestration/Layers/PrCommentWatcher.test.ts`

- [ ] **Step 1: Write integration test for the full flow**

Test the complete cycle:
1. Enable watcher for a thread
2. Mock `gh api` to return new comments
3. Verify `thread.turn.start` is dispatched with correct synthetic message
4. Verify message contains the comment template with correct comment-ids
5. Verify `turnInProgress` flag prevents duplicate dispatches

```typescript
describe("PrCommentWatcher", () => {
  test("dispatches synthetic turn when new PR comments detected", async () => {
    // Setup: create test thread with branch, mock GitHubCli responses
    // Action: trigger poll cycle
    // Assert: OrchestrationEngine.dispatch called with thread.turn.start
    // Assert: synthetic message contains [PR Comment Watcher] header
    // Assert: message contains comment-id:100
  });

  test("skips dispatch when turn already in progress", async () => {
    // Setup: set turnInProgress for thread
    // Action: trigger poll cycle with new comments
    // Assert: no dispatch
  });

  test("rehydrates watchers on start", async () => {
    // Setup: insert enabled watcher in projection table
    // Action: call start()
    // Assert: polling fiber started for that thread
  });

  test("stops watcher on thread.deleted event", async () => {
    // Setup: active watcher
    // Action: emit thread.deleted event
    // Assert: watcher removed, fiber interrupted
  });
});
```

- [ ] **Step 2: Write integration test for PrResponseReactor**

```typescript
describe("PrResponseReactor", () => {
  test("posts individual replies to GitHub on turn completion", async () => {
    // Setup: populate turnContextMap with PR watcher context
    // Action: emit turn.completed event
    // Assert: replyToReviewComment called for each parsed reply
    // Assert: resolveReviewThread called for inline comments
  });

  test("ignores non-PR-watcher turns", async () => {
    // Setup: no entry in turnContextMap
    // Action: emit turn.completed
    // Assert: no GitHub API calls
  });
});
```

- [ ] **Step 3: Run all tests**

Run: `cd /Users/bryan/Development/t3code && pnpm vitest run`
Expected: All PASS

- [ ] **Step 4: Commit**

```bash
git add apps/server/src/orchestration/Layers/PrCommentWatcher.test.ts
git commit -m "test: add integration tests for PrCommentWatcher and PrResponseReactor"
```

---

## Task 12: Thread Sidebar Eye Icon

**Files:**
- Modify: `apps/web/src/components/Sidebar.tsx`

- [ ] **Step 1: Add eye icon for watched threads**

Add a small eye icon (`EyeIcon` from lucide-react, `size-3`) next to the thread title for threads with active PR watching. Read watcher state from the `subscribePrWatchStatus` stream.

- [ ] **Step 3: Verify visually**

Check sidebar shows eye icon only for threads with active PR watching.

- [ ] **Step 4: Commit**

```bash
git add <sidebar-file>
git commit -m "feat(ui): show eye icon in sidebar for threads with active PR watching"
```

---

## Task 13: Final Verification

- [ ] **Step 1: Run full test suite**

Run: `cd /Users/bryan/Development/t3code && pnpm test`
Expected: All PASS

- [ ] **Step 2: Run type check**

Run: `cd /Users/bryan/Development/t3code && pnpm tsc --noEmit`
Expected: No errors

- [ ] **Step 3: Run linter**

Run: `cd /Users/bryan/Development/t3code && pnpm lint`
Expected: No errors

- [ ] **Step 4: Manual smoke test**

1. Start dev server
2. Create thread on branch with open PR
3. Toggle PR watch on — verify `PR #42` turns green with eye
4. Have someone comment on the PR (or use `gh api` to create a test comment)
5. Wait 60s for poll
6. Verify synthetic message appears in thread
7. Verify AI processes and responds
8. Verify reply posted back to PR
9. Verify review thread resolved on GitHub
10. Toggle PR watch off — verify polling stops

- [ ] **Step 5: Final commit if any cleanup needed**

```bash
git add -A
git commit -m "chore: final cleanup for PR comment watcher feature"
```
