import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { memo, useCallback, useEffect, useMemo, useState } from "react";

import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import { readEnvironmentConnection } from "../environments/runtime";
import { useGitStatus } from "../lib/gitStatusState";
import { useStore } from "../store";
import { createProjectSelectorByRef, createThreadSelectorByRef } from "../storeSelectors";
import {
  type EnvMode,
  type EnvironmentOption,
  resolveEffectiveEnvMode,
} from "./BranchToolbar.logic";
import { BranchToolbarBranchSelector } from "./BranchToolbarBranchSelector";
import { BranchToolbarEnvironmentSelector } from "./BranchToolbarEnvironmentSelector";
import { BranchToolbarEnvModeSelector } from "./BranchToolbarEnvModeSelector";
import { PrWatchToggle } from "./PrWatchToggle";
import { Separator } from "./ui/separator";

interface BranchToolbarProps {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  draftId?: DraftId;
  onEnvModeChange: (mode: EnvMode) => void;
  envLocked: boolean;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest?: () => void;
  availableEnvironments?: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
}

export const BranchToolbar = memo(function BranchToolbar({
  environmentId,
  threadId,
  draftId,
  onEnvModeChange,
  envLocked,
  onCheckoutPullRequestRequest,
  onComposerFocusRequest,
  availableEnvironments,
  onEnvironmentChange,
}: BranchToolbarProps) {
  const threadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const serverThreadSelector = useMemo(() => createThreadSelectorByRef(threadRef), [threadRef]);
  const serverThread = useStore(serverThreadSelector);
  const draftThread = useComposerDraftStore((store) =>
    draftId ? store.getDraftSession(draftId) : store.getDraftThreadByRef(threadRef),
  );
  const activeProjectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const activeProjectSelector = useMemo(
    () => createProjectSelectorByRef(activeProjectRef),
    [activeProjectRef],
  );
  const activeProject = useStore(activeProjectSelector);
  const hasActiveThread = serverThread !== undefined || draftThread !== null;
  const activeWorktreePath = serverThread?.worktreePath ?? draftThread?.worktreePath ?? null;
  const effectiveEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: serverThread !== undefined,
    draftThreadEnvMode: draftThread?.envMode,
  });
  const envModeLocked = envLocked || (serverThread !== undefined && activeWorktreePath !== null);

  const showEnvironmentPicker =
    availableEnvironments && availableEnvironments.length > 1 && onEnvironmentChange;

  const branchCwd = activeWorktreePath ?? activeProject?.cwd ?? null;
  const gitStatus = useGitStatus({ environmentId, cwd: branchCwd });
  const prInfo = gitStatus.data?.pr ?? null;

  const [watcherEnabled, setWatcherEnabled] = useState(false);

  useEffect(() => {
    const connection = readEnvironmentConnection(environmentId);
    if (!connection) return;
    const unsubscribe = connection.client.git.onPrWatchStatus((event) => {
      if (event._tag === "snapshot") {
        const match = event.watchers.find((w) => w.threadId === threadId);
        setWatcherEnabled(match?.enabled ?? false);
      } else if (event._tag === "updated" && event.watcher.threadId === threadId) {
        setWatcherEnabled(event.watcher.enabled);
      } else if (event._tag === "removed" && event.threadId === threadId) {
        setWatcherEnabled(false);
      }
    });
    return unsubscribe;
  }, [environmentId, threadId]);

  const handlePrWatchToggle = useCallback(
    (enabled: boolean) => {
      if (!prInfo) return;
      const connection = readEnvironmentConnection(environmentId);
      connection?.client.git.prWatchToggle({
        threadId,
        prNumber: prInfo.number,
        enabled,
      });
      setWatcherEnabled(enabled);
    },
    [environmentId, threadId, prInfo],
  );

  if (!hasActiveThread || !activeProject) return null;

  return (
    <div className="mx-auto flex w-full max-w-208 items-center justify-between px-2.5 pb-3 pt-1 sm:px-3">
      <div className="flex items-center gap-1">
        {showEnvironmentPicker && (
          <>
            <BranchToolbarEnvironmentSelector
              envLocked={envLocked}
              environmentId={environmentId}
              availableEnvironments={availableEnvironments}
              onEnvironmentChange={onEnvironmentChange}
            />
            <Separator orientation="vertical" className="mx-0.5 h-3.5!" />
          </>
        )}
        <BranchToolbarEnvModeSelector
          envLocked={envModeLocked}
          effectiveEnvMode={effectiveEnvMode}
          activeWorktreePath={activeWorktreePath}
          onEnvModeChange={onEnvModeChange}
        />
      </div>

      <div className="flex items-center gap-1">
        <PrWatchToggle
          prNumber={prInfo?.number ?? null}
          isWatching={watcherEnabled}
          onToggle={handlePrWatchToggle}
        />
        <BranchToolbarBranchSelector
          environmentId={environmentId}
          threadId={threadId}
          {...(draftId ? { draftId } : {})}
          envLocked={envLocked}
          {...(onCheckoutPullRequestRequest ? { onCheckoutPullRequestRequest } : {})}
          {...(onComposerFocusRequest ? { onComposerFocusRequest } : {})}
        />
      </div>
    </div>
  );
});
