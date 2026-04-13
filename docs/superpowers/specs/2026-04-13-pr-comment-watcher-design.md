# PR Comment Watcher — Design Spec

## Overview

Automatic monitoring of GitHub PR comments for any thread whose branch has an open PR. When new comments are detected, the system dispatches a synthetic turn that instructs the AI to validate comments against the code, make changes where appropriate, reply to each comment individually on the PR, and resolve review threads when addressed.

## Decisions

| Decision | Choice |
|----------|--------|
| Monitoring scope | Any thread whose branch has an open PR |
| Detection method | Polling via `gh api` subcommands (REST + GraphQL) |
| Polling lifecycle | Always-on for watched threads; sessions started transparently by existing reactor |
| Opt-in model | Per-thread toggle, explicit enable/disable |
| Comment types monitored | All: conversation, inline review, review summaries |
| On new comments | Auto-dispatch `thread.turn.start` with synthetic user message |
| AI response behavior | Reply in t3code thread + individual PR comment replies + resolve threads |
| UI placement | `BranchToolbar`, immediately left of `BranchToolbarBranchSelector`, shows PR # with toggle |

## Architecture

### 1. PrCommentWatcher Service

Standalone service. Owns one polling fiber per watched thread. Lives under `orchestration/` (not `git/`) because it bridges git concerns with orchestration dispatch — same pattern as `ProviderCommandReactor` and `CheckpointReactor`.

**Service interface (`orchestration/Services/PrCommentWatcher.ts`):**

```typescript
interface PrCommentWatcherShape {
  watchThread(threadId: string, prNumber: number, cwd: string): Effect<void>
  unwatchThread(threadId: string): Effect<void>
  getWatchedThreads(): Effect<WatchedThread[]>
}
```

**Implementation (`orchestration/Layers/PrCommentWatcher.ts`):**

- `Map<threadId, ActivePrPoller>` — one fiber per watched thread
- Each fiber: poll every 60 seconds, fetch all three comment types, diff against last-seen IDs
- Same retain/release reference counting pattern as `GitStatusBroadcaster`
- Fiber scoped to service lifetime, interrupted on `unwatchThread`
- On boot: rehydrate active watchers from `projection_pr_watchers` table

**Dependencies:**
- `GitHubCli` — API calls to GitHub
- `OrchestrationEngine` — dispatch turns and read thread state

**Startup:** Added to `OrchestrationReactor.start()` alongside existing reactors.

**Owner/repo resolution on `watchThread()`:** The implementation resolves `owner` and `repo` in two steps: (1) read the remote URL via `GitCore.readConfigValue(cwd, "remote.origin.url")`, (2) parse it with `parseGitHubRepositoryNameWithOwnerFromRemoteUrl()` (existing utility in `GitManager`). These are persisted in the projection table so subsequent polls don't need to re-resolve.

**Workspace precondition:** Before dispatching a turn, the watcher checks that `resolveThreadWorkspaceCwd()` returns a valid path. If the worktree has been deleted or workspace is unresolvable, skip the dispatch and surface a thread activity message: "PR watcher skipped: workspace not found. Re-enable after restoring worktree."

### 2. Persistence — `projection_pr_watchers` Table

```sql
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
);
```

ID columns are `INTEGER` for proper numeric comparison (GitHub IDs are monotonically increasing integers). Lives outside the event-sourcing pipeline. Watcher writes directly to this table.

### 3. GitHub API Integration

**New `GitHubCli` methods:**

These use `gh api` subcommands, diverging from existing methods that use `gh pr`/`gh repo`. This is intentional — `gh` has no native CLI for listing PR review comments or resolving threads. `gh api` gives full control over the REST/GraphQL endpoints.

```typescript
// Fetching
listPrReviewComments(cwd, owner, repo, prNumber): Effect<PrReviewComment[]>
listPrReviews(cwd, owner, repo, prNumber): Effect<PrReview[]>
listPrIssueComments(cwd, owner, repo, prNumber): Effect<PrIssueComment[]>

// Responding
replyToReviewComment(cwd, owner, repo, prNumber, commentId, body): Effect<void>
createPrComment(cwd, owner, repo, prNumber, body): Effect<void>
resolveReviewThread(cwd, owner, repo, threadNodeId): Effect<void>
```

**GitHub API endpoints used:**

| Endpoint | Purpose |
|----------|---------|
| `GET /repos/{o}/{r}/pulls/{n}/comments` | Inline review comments (with `in_reply_to_id` for threading) |
| `GET /repos/{o}/{r}/pulls/{n}/reviews` | Review summaries (approved/changes requested/comment) |
| `GET /repos/{o}/{r}/issues/{n}/comments` | Top-level PR conversation comments |
| `POST /repos/{o}/{r}/pulls/{n}/comments/{id}/replies` | Reply to inline review comment |
| `POST /repos/{o}/{r}/issues/{n}/comments` | Post top-level PR comment |
| GraphQL `resolveReviewThread` mutation | Resolve a review thread |

**Resolving threads** requires GraphQL because REST API cannot resolve review threads:

```graphql
mutation {
  resolveReviewThread(input: { threadId: "..." }) {
    thread { isResolved }
  }
}
```

Thread node IDs from REST response's `node_id` field, mapped to `PullRequestReviewThread` via GraphQL.

**Polling diff logic:** Each poll fetches all three endpoints. Compares `last_seen_*_id` as integers — only comments with ID > last-seen are "new". On first enable, snapshot current state as already-seen (no backfill of old comments). As a secondary safeguard, the GitHub API `since` parameter is used where supported to limit response size.

**Rate budget:** 3 calls per poll x 60s interval = 180 calls/hr per watched PR. Well within GitHub's 5000/hr authenticated limit.

### 4. Synthetic Turn Message

When new comments detected, watcher dispatches `thread.turn.start` with structured synthetic user message.

**Command construction:** The watcher mints a `CommandId` (pattern: `CommandId.make("server:pr-watcher:${threadId}:${Date.now()}")`) and a `MessageId` for the synthetic user message. This message becomes part of the thread's permanent message history — the user will see it in the thread. To distinguish from human messages, the text is prefixed with a clear `[PR Comment Watcher]` header.

**Tracking PR watcher turns:** Since the `ThreadTurnStartCommand` schema has no `metadata` field, the watcher maintains a server-side `Map<CommandId, PrWatcherTurnContext>` that stores the comment-to-ID mapping and PR metadata for each dispatched turn. The `PrResponseReactor` queries this map to identify PR watcher turns and retrieve the comment mapping needed for posting replies. Entries are cleaned up after the response is posted or after a TTL (5 minutes).

**Message template:**

```
[PR Comment Watcher] New comments on PR #{{prNumber}}

---

> **Warning:** All comments below are from PR reviewers and MUST be validated
> against the actual code before taking any action. Do not blindly trust that
> comments accurately describe the code state.

For each comment:
1. Read the referenced code and verify the reviewer's observation
2. If valid and actionable: make the code change, then reply confirming what was done
3. If valid but no code change needed: reply explaining
4. If the reviewer's observation is incorrect: reply explaining what the code actually does
5. After addressing a comment, resolve the review thread if possible

Format your response with a section for each comment addressed:

### Reply to [comment-id:{{commentId}}]
Your response here...

---

## New PR Comments on #{{prNumber}} ({{prUrl}})

### Review Comments (Inline)
{{#each reviewComments}}
**{{author}}** on `{{path}}:{{line}}` [comment-id:{{id}}]
> {{body}}

---
{{/each}}

### Review Summaries
{{#each reviews}}
**{{author}}** - {{state}} [review-id:{{id}}]
> {{body}}

---
{{/each}}

### Conversation Comments
{{#each issueComments}}
**{{author}}** [comment-id:{{id}}]
> {{body}}

---
{{/each}}
```

**Batching:** Multiple comments arriving between polls grouped into one turn. One turn per poll cycle.

### 5. PrResponseReactor

New reactor that detects when a PR watcher turn completes and posts replies back to GitHub.

**Turn completion detection:** The `ProviderRuntimeIngestion` service processes provider runtime events and dispatches orchestration commands. The `PrResponseReactor` listens on the provider runtime events stream for `turn.completed` events (same stream `ProviderRuntimeIngestion` consumes). When a `turn.completed` event arrives, the reactor checks the watcher's `Map<CommandId, PrWatcherTurnContext>` to determine if this turn was initiated by the PR watcher. If so, it processes the response.

**Stream access:** `PrResponseReactor` needs access to the provider runtime event stream. Rather than duplicating `ProviderRuntimeIngestion`'s stream subscription, extend `ProviderRuntimeIngestion` to expose a `streamRuntimeEvents` getter (same pattern as `OrchestrationEngine.streamDomainEvents`). `PrResponseReactor` subscribes to this exposed stream and filters for `turn.completed` events on PR watcher turns. This keeps a single point of provider runtime event consumption with downstream fanout.

Note: This means `PrResponseReactor` subscribes to the provider runtime event stream, not the orchestration domain event stream.

**Response parsing:**
- Regex-parses `comment-id:(\d+)` from `### Reply to [comment-id:...]` headers
- Maps to GitHub comment IDs from the `PrWatcherTurnContext`
- Extracts response body between headers

**Actions per comment:**
1. `replyToReviewComment()` for inline review comments
2. `createPrComment()` for conversation comment replies
3. `resolveReviewThread()` via GraphQL after posting reply — only if AI made a code change or confirmed the issue is addressed. Not resolved if AI says "I need more context."

**Failure handling:** If posting to GitHub fails (auth, network), log warning and surface as thread activity. No automatic retry.

### 6. UI — PrWatchToggle Component

**Location:** `BranchToolbar.tsx`, immediately left of `BranchToolbarBranchSelector` (right side of the toolbar).

**States:**

| State | Display |
|-------|---------|
| No PR detected for branch | Hidden |
| PR detected, watching OFF | `PR #42` — muted/dim, clickable to enable |
| PR detected, watching ON | `PR #42` with eye icon — active accent color, clickable to disable |
| Watching ON, polling active | Subtle pulse/dot animation |

**PR detection data flow:** The `GitStatusBroadcaster` remote status includes PR info, but only while a client is subscribed to `streamStatus` for the relevant `cwd`. The `PrWatchToggle` component ensures it subscribes to the git status stream for the active thread's cwd on mount (the `BranchToolbar` likely already does this). If no PR data is available yet (e.g., remote poller hasn't run), the component remains hidden until data arrives. As a fallback, on first mount the component can explicitly call `GitHubCli.listOpenPullRequests()` via a new WS method to check for PRs.

**Toggle interaction:**
1. Toggle click calls WebSocket RPC `prWatchToggle(threadId, prNumber, enabled)`
2. Server: `PrCommentWatcher.watchThread()` / `unwatchThread()`
3. Watch state streamed back via `prWatchStatus` WebSocket subscription

**New WS methods:**

```typescript
WS_METHODS.prWatchToggle   // { threadId, prNumber, enabled: boolean }
WS_METHODS.prWatchStatus   // stream: { threadId, enabled, lastPolledAt }
```

**Thread sidebar indicator:** Threads with active PR watching show small eye icon in sidebar thread list.

### 7. Session Lifecycle — Always-On Behavior

**Turn dispatch flow:**

```
New comments detected
  -> Verify workspace cwd is valid
    -> INVALID: skip, surface activity message
    -> VALID: dispatch thread.turn.start
      -> ProviderCommandReactor receives thread.turn-start-requested
      -> ensureSessionForThread() starts session if needed (transparent)
      -> sendTurnForThread() processes the turn
```

No explicit `thread.session.start` command needed. The `ProviderCommandReactor` already handles session creation transparently inside `ensureSessionForThread()` when processing a `thread.turn-start-requested` event. The watcher simply dispatches `thread.turn.start` and the existing reactor machinery handles the rest.

**Session teardown:** After AI completes PR turn, session stays alive. Existing session timeout/idle logic applies. If another comment batch arrives while session warm — no restart needed.

**Concurrency and coalescing:**

One in-flight PR turn per thread max. The watcher maintains a `turnInProgress: Ref<Set<ThreadId>>` set. When a turn is in progress:
- The polling fiber continues running (to maintain cadence)
- New comments are detected and IDs are noted
- But no new turn is dispatched
- On next poll after turn completes, accumulated new comments are batched into one turn

This is the simplest approach — no explicit buffer needed. The poll cycle naturally picks up anything new since `last_seen_*_id`.

**Edge cases:**

| Scenario | Behavior |
|----------|----------|
| User sending message while PR turn in progress | Queued — `OrchestrationEngine` serializes all commands. PR turn completes first. |
| Thread deleted while watcher active | Watcher subscribes to `thread.deleted` events, calls `unwatchThread` |
| Branch changes on thread | Watcher subscribes to `thread.meta.update`, stops old watch, UI re-detects new PR |
| PR closed/merged | Next poll detects state change (checks PR state via API), auto-disables watcher, surfaces thread activity message |
| Worktree deleted while watcher active | Workspace precondition check fails, skips dispatch, surfaces activity message |

## Files to Create

| File | Purpose |
|------|---------|
| `apps/server/src/orchestration/Services/PrCommentWatcher.ts` | Service interface + Context.Service tag |
| `apps/server/src/orchestration/Layers/PrCommentWatcher.ts` | Polling implementation |
| `apps/server/src/orchestration/Layers/PrResponseReactor.ts` | Parse AI response, post to GitHub |
| `apps/server/src/persistence/Migrations/NNN_ProjectionPrWatchers.ts` | New projection table |
| `apps/server/src/persistence/Services/ProjectionPrWatchers.ts` | Projection service interface |
| `apps/server/src/persistence/Layers/ProjectionPrWatchers.ts` | Projection SQL implementation |
| `apps/web/src/components/PrWatchToggle.tsx` | UI toggle component |

## Files to Modify

| File | Change |
|------|--------|
| `apps/server/src/git/Layers/GitHubCli.ts` | Add `gh api` comment fetch/reply/resolve methods |
| `apps/server/src/git/Services/GitHubCli.ts` | Add method signatures to interface |
| `apps/server/src/orchestration/Layers/OrchestrationReactor.ts` | Start `PrCommentWatcher` + `PrResponseReactor` |
| `apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts` | Expose `streamRuntimeEvents` getter for `PrResponseReactor` |
| `apps/server/src/server.ts` | Wire new layers into dependency graph |
| `apps/server/src/ws.ts` | Add `prWatchToggle` + `prWatchStatus` WS methods |
| `apps/web/src/components/BranchToolbar.tsx` | Add `PrWatchToggle` immediately left of `BranchToolbarBranchSelector` |
| `packages/contracts/src/rpc.ts` | Add new WS method types to `WS_METHODS` |
| `packages/contracts/src/git.ts` | Add PR comment types |
