# PR Comment Watcher — Design Spec

## Overview

Automatic monitoring of GitHub PR comments for any thread whose branch has an open PR. When new comments are detected, the system dispatches a synthetic turn that instructs the AI to validate comments against the code, make changes where appropriate, reply to each comment individually on the PR, and resolve review threads when addressed.

## Decisions

| Decision | Choice |
|----------|--------|
| Monitoring scope | Any thread whose branch has an open PR |
| Detection method | Polling via `gh api` (REST + GraphQL) |
| Polling lifecycle | Always-on for watched threads; starts session if needed |
| Opt-in model | Per-thread toggle, explicit enable/disable |
| Comment types monitored | All: conversation, inline review, review summaries |
| On new comments | Auto-dispatch `thread.turn.start` with synthetic user message |
| AI response behavior | Reply in t3code thread + individual PR comment replies + resolve threads |
| UI placement | `BranchToolbar`, left of branch dropdown, shows PR # with toggle |

## Architecture

### 1. PrCommentWatcher Service

Standalone service following the `GitStatusBroadcaster` pattern. Owns one polling fiber per watched thread.

**Service interface (`Services/PrCommentWatcher.ts`):**

```typescript
interface PrCommentWatcherShape {
  watchThread(threadId: string, prNumber: number, cwd: string): Effect<void>
  unwatchThread(threadId: string): Effect<void>
  getWatchedThreads(): Effect<WatchedThread[]>
}
```

**Implementation (`Layers/PrCommentWatcher.ts`):**

- `Map<threadId, ActivePrPoller>` — one fiber per watched thread
- Each fiber: poll every 60 seconds, fetch all three comment types, diff against last-seen IDs
- Same retain/release reference counting pattern as `GitStatusBroadcaster`
- Fiber scoped to service lifetime, interrupted on `unwatchThread`
- On boot: rehydrate active watchers from `projection_pr_watchers` table

**Dependencies:**
- `GitHubCli` — API calls to GitHub
- `OrchestrationEngine` — dispatch turns and read thread state

**Startup:** Added to `OrchestrationReactor.start()` alongside existing reactors.

### 2. Persistence — `projection_pr_watchers` Table

```sql
CREATE TABLE IF NOT EXISTS projection_pr_watchers (
  thread_id TEXT PRIMARY KEY,
  pr_number INTEGER NOT NULL,
  pr_url TEXT NOT NULL,
  repo_owner TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  cwd TEXT NOT NULL,
  last_seen_comment_id TEXT,
  last_seen_review_id TEXT,
  last_seen_issue_comment_id TEXT,
  last_polled_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
```

Lives outside the event-sourcing pipeline. Watcher writes directly to this table. No new orchestration event types needed.

### 3. GitHub API Integration

**New `GitHubCli` methods:**

```typescript
// Fetching
listPrComments(cwd, owner, repo, prNumber): Effect<PrReviewComment[]>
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

**Polling diff logic:** Each poll fetches all three endpoints. Compares against `last_seen_*_id` (monotonically increasing GitHub IDs). Only comments with ID > last-seen are "new". On first enable, snapshot current state as already-seen (no backfill).

**Rate budget:** 3 calls per poll x 60s interval = 180 calls/hr per watched PR. Well within GitHub's 5000/hr authenticated limit.

### 4. Synthetic Turn Message

When new comments detected, watcher dispatches `thread.turn.start` with structured synthetic user message:

```
:warning: PR COMMENT REVIEW INSTRUCTIONS:
All comments below are from PR reviewers and MUST be validated against
the actual code before taking any action. Do not blindly trust that
comments accurately describe the code state.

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

**Turn metadata:** Dispatched command includes `{ source: "pr-comment-watcher", prNumber }` metadata flag for downstream identification.

### 5. PrResponseReactor

New reactor listening for `thread.turn-completed` events (or provider runtime `turn.completed` events). Checks turn metadata for `source: "pr-comment-watcher"`.

**Response parsing:**
- Regex-parses `comment-id:(\d+)` from `### Reply to [comment-id:...]` headers
- Maps to GitHub comment IDs stored from the poll
- Extracts response body between headers

**Actions per comment:**
1. `replyToReviewComment()` for inline review comments
2. `createPrComment()` for conversation comment replies
3. `resolveReviewThread()` via GraphQL after posting reply — only if AI made a code change or confirmed the issue is addressed. Not resolved if AI says "I need more context."

**Failure handling:** If posting to GitHub fails (auth, network), log warning and surface as thread activity. No automatic retry.

### 6. UI — PrWatchToggle Component

**Location:** `BranchToolbar.tsx`, left of branch dropdown.

**States:**

| State | Display |
|-------|---------|
| No PR detected for branch | Hidden |
| PR detected, watching OFF | `PR #42` — muted/dim, clickable to enable |
| PR detected, watching ON | `PR #42` with eye icon — active accent color, clickable to disable |
| Watching ON, polling active | Subtle pulse/dot animation |

**Data flow:**
1. `GitStatusBroadcaster` already detects open PRs per branch via `remoteStatus` — no new polling for PR detection
2. Component reads PR info from existing git status stream
3. Toggle click calls WebSocket RPC `prWatchToggle(threadId, prNumber, enabled)`
4. Server: `PrCommentWatcher.watchThread()` / `unwatchThread()`
5. Watch state streamed back via `prWatchStatus` WebSocket subscription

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
  -> Is thread session active?
    -> YES: dispatch thread.turn.start directly
    -> NO: dispatch thread.session.start first, then thread.turn.start
```

`ProviderCommandReactor` already handles `thread.session.start` → `providerService.startSession`. Same flow as a user opening a thread and sending a message.

**Session teardown:** After AI completes PR turn, session stays alive. Existing session timeout/idle logic applies. If another comment batch arrives while session warm — no restart needed.

**Edge cases:**

| Scenario | Behavior |
|----------|----------|
| User sending message while PR turn in progress | Queued — `OrchestrationEngine` serializes all commands. PR turn completes first. |
| Multiple comment batches during session startup | Coalesced — watcher holds pending comments until current turn completes |
| Thread deleted while watcher active | Watcher subscribes to `thread.deleted` events, calls `unwatchThread` |
| Branch changes on thread | Watcher subscribes to `thread.meta.update`, stops old watch, UI re-detects new PR |
| PR closed/merged | Next poll detects state change, auto-disables watcher, surfaces thread activity message |
| Concurrency | One in-flight PR turn per thread max. `turnInProgress` flag. New comments queue for next cycle. |

## Files to Create

| File | Purpose |
|------|---------|
| `apps/server/src/git/Services/PrCommentWatcher.ts` | Service interface + Context.Service tag |
| `apps/server/src/git/Layers/PrCommentWatcher.ts` | Polling implementation |
| `apps/server/src/orchestration/Layers/PrResponseReactor.ts` | Parse AI response, post to GitHub |
| `apps/server/src/persistence/Migrations/NNN_ProjectionPrWatchers.ts` | New projection table |
| `apps/server/src/persistence/Services/ProjectionPrWatchers.ts` | Projection service interface |
| `apps/server/src/persistence/Layers/ProjectionPrWatchers.ts` | Projection SQL implementation |
| `apps/web/src/components/PrWatchToggle.tsx` | UI toggle component |

## Files to Modify

| File | Change |
|------|--------|
| `apps/server/src/git/Layers/GitHubCli.ts` | Add comment fetch/reply/resolve methods |
| `apps/server/src/git/Services/GitHubCli.ts` | Add method signatures to interface |
| `apps/server/src/orchestration/Layers/OrchestrationReactor.ts` | Start `PrCommentWatcher` + `PrResponseReactor` |
| `apps/server/src/server.ts` | Wire new layers into dependency graph |
| `apps/server/src/ws.ts` | Add `prWatchToggle` + `prWatchStatus` WS methods |
| `apps/web/src/components/BranchToolbar.tsx` | Add `PrWatchToggle` left of branch dropdown |
| `packages/contracts/src/server.ts` | Add new WS method types to `WS_METHODS` |
| `packages/contracts/src/git.ts` | Add PR comment types |
