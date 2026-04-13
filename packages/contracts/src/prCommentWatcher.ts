import { Schema } from "effect";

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
