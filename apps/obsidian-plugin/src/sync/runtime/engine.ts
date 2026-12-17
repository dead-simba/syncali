import type { Plugin } from "obsidian";

import type { SynchErrorContextKey } from "../../i18n";
import {
  isConnectionDropError,
  isOffline as detectOffline,
  type OfflineDetector,
} from "../../http/network-status";
import type { RemoteVaultUnavailableError } from "../../remote-vault/unavailable";
import { hashBytes } from "../core/content";
import { SyncAutoLoop } from "../engine/auto-sync";
import type { SyncTokenResponse } from "../remote/client";
import { SyncEventGate } from "../engine/event-gate";
import { SyncEventRecorder } from "../engine/event-recorder";
import type { SyncFileRules } from "../core/file-rules";
import {
  shouldSyncVaultConfigPath,
  type VaultConfigSyncRules,
} from "../core/vault-config-rules";
import {
  decideVaultPathSync,
  shouldApplyRemoteVaultPath,
} from "../core/vault-path-policy";
import { decryptSyncBlob, decryptSyncMetadata } from "../core/crypto";
import {
  type ReconcileOnceResult,
  SyncLocalReconcileService,
} from "../engine/local-reconcile-service";
import { metadataContextFromMutation } from "../engine/push-mutation-shared";
import {
  adviseOnUnresolvedStale,
  describeStaleRecoveryOutcome,
  StaleMutationUnresolvedError,
  type StaleRecoveryEvent,
} from "../engine/push-stale-recovery";
import {
  ObsidianSyncVaultAdapter,
  type SyncVaultFile,
} from "../vault/obsidian-vault-adapter";
import { ObsidianVaultConfigSource } from "../vault/obsidian-vault-config-source";
import { removeVaultPathIfExists, writeVaultBytes } from "../vault/vault-writer";
import { SyncPullService } from "../engine/pull-service";
import { SyncPushService, type ReplaceServerVersionOutcome } from "../engine/push-service";
import { SyncAuthorizedRequestClient } from "../remote/request-client";
import { SyncBlobClient } from "../remote/blob-client";
import { SyncPullClient } from "../remote/pull-client";
import {
  DeviceReporter,
  type DeviceReportsSnapshot,
  type SyncHealthDeps,
} from "../health/device-reporter";
import { classifySyncError, type ProblemKind } from "../health/problem-kind";
import {
  type EntryVersion,
  type DeletedEntryPageCursor,
  type EntryVersionPageCursor,
  type SyncRealtimeSession,
  type SyncStorageStatus,
} from "../remote/realtime-client";
import type { SyncStore } from "../store/store";
import {
  getOrCreateStoredLocalVaultId,
  readStoredSyncConnection,
} from "../store/connection";
import type { UserVisibleSyncState } from "./user-visible-status";
import type { UserVisibleSyncProgress } from "./user-visible-status";
import { SyncVaultEventHandler } from "./vault-event-handler";
import {
  SyncVersionHistoryService,
  type SyncDeletedEntriesPurgeResult,
  type SyncDeletedEntriesRestoreResult,
  type SyncDeletedEntriesPage,
  type SyncEntryVersionPreview,
  type SyncEntryVersionsPage,
} from "./version-history-service";

type SyncActivityKind = "push" | "pull" | "local";

const HIDDEN_FOLDER_RECONCILE_INTERVAL_MS = 60_000;

interface ActiveSyncActivity {
  id: number;
  kind: SyncActivityKind;
}

export interface SyncEngineDeps {
  plugin: Plugin;
  getApiBaseUrl: () => string;
  getSyncToken: () => Promise<SyncTokenResponse>;
  invalidateSyncToken: () => void;
  getRemoteVaultKey: () => Uint8Array;
  getSyncFileRules: () => SyncFileRules;
  getVaultConfigSyncRules: () => VaultConfigSyncRules;
  hasActiveRemoteVaultSession: () => boolean;
  notify: (message: string, timeout?: number) => void;
  notifyError: (error: unknown, contextKey: SynchErrorContextKey) => void;
  /** Keep a line in Recent problems without showing a notice. */
  recordProblem?: (message: string) => void;
  notifySyncConflict: (event: {
    op: "upsert" | "delete";
    reason?: "local_pending_mutation" | "remote_path_collision";
    originalPath: string;
    conflictPath: string | null;
  }) => void;
  notifyRollbackDetected: (event: {
    entryId: string;
    path: string | null;
    localRevision: number;
    remoteRevision: number;
  }) => void;
  setSyncProgress: (progress: UserVisibleSyncProgress | null) => void;
  setSyncStatus: (status: UserVisibleSyncState) => void;
  setStorageStatus: (status: SyncStorageStatus | null) => void;
  onFileSizeBlockedFilesChange?: () => void;
  onStorageQuotaExceeded?: () => void | Promise<void>;
  onRemoteVaultUnavailable?: (
    error: RemoteVaultUnavailableError,
  ) => void | Promise<void>;
  isOffline?: OfflineDetector;
  /** Present when this device should report on its own sync health. */
  health?: SyncHealthDeps;
}

export class SyncEngine {
  private syncStore: SyncStore | null = null;
  private localMutationQueue: Promise<void> = Promise.resolve();
  private activeSyncActivities: ActiveSyncActivity[] = [];
  private nextSyncActivityId = 1;
  private hiddenFolderReconcileTimer: ReturnType<typeof setInterval> | null = null;
  private hiddenFolderReconcilePromise: Promise<void> | null = null;
  private readonly syncEventGate = new SyncEventGate();
  private readonly vaultAdapter = new ObsidianSyncVaultAdapter(
    this.deps.plugin,
    () => this.deps.getSyncFileRules(),
    () => this.deps.getVaultConfigSyncRules(),
  );
  private readonly vaultConfigSource = new ObsidianVaultConfigSource(
    this.deps.plugin,
    () => this.deps.getVaultConfigSyncRules(),
  );
  private readonly syncEventRecorder = new SyncEventRecorder({
    getSyncStore: () => this.syncStore,
    getRemoteVaultKey: () => this.deps.getRemoteVaultKey(),
    eventGate: this.syncEventGate,
  });
  private readonly syncRequestClient = new SyncAuthorizedRequestClient({
    getApiBaseUrl: () => this.deps.getApiBaseUrl(),
    getSyncToken: async () => await this.deps.getSyncToken(),
    invalidateSyncToken: () => this.deps.invalidateSyncToken(),
  });
  private readonly syncPullClient = new SyncPullClient(this.syncRequestClient);
  private readonly syncPushService = new SyncPushService({
    getApiBaseUrl: () => this.deps.getApiBaseUrl(),
    getSyncToken: async () => await this.deps.getSyncToken(),
    getSyncStore: () => this.syncStore,
    getRemoteVaultKey: () => this.deps.getRemoteVaultKey(),
    fileReader: this.vaultAdapter,
    conflictFileWriter: this.vaultAdapter,
    blobClient: new SyncBlobClient(this.syncRequestClient),
    onProgress: async (progress) => {
      this.reportActivityProgress(progress);
    },
    onConflict: (event) => {
      this.recordHealthProblem("conflict");
      this.deps.notifySyncConflict(event);
    },
    onFileSizeBlockedFilesChange: () => {
      this.deps.onFileSizeBlockedFilesChange?.();
    },
    onMutationQuarantined: (event) => {
      // A parked file is the one failure the user cannot infer from anything
      // else: sync carries on and reports success while that file quietly stops
      // travelling. Name it, and say what makes it try again.
      this.recordHealthProblem("set_aside");
      void this.describeQuarantinedMutation(event);
    },
    applyEntryStatesById: async (session, entryIds) =>
      await this.syncPullService.applyEntryStatesById(session, entryIds),
    onStaleRecovery: (event) => {
      this.recordHealthProblem("stale_recovered");
      void this.recordStaleRecovery(event);
    },
  });
  private readonly syncLocalReconcileService = new SyncLocalReconcileService({
    getSyncStore: () => this.syncStore,
    getRemoteVaultKey: () => this.deps.getRemoteVaultKey(),
    shouldSyncPath: (path) =>
      this.decideVaultPathSync(path).kind === "sync",
    scanner: {
      listFiles: async () => {
        const byPath = new Map<string, SyncVaultFile>();
        for (const file of await this.vaultAdapter.listFiles()) {
          byPath.set(file.path, file);
        }
        for (const file of await this.vaultConfigSource.listFiles()) {
          byPath.set(file.path, file);
        }
        return [...byPath.values()];
      },
    },
  });
  private readonly syncAutoLoop = new SyncAutoLoop({
    getApiBaseUrl: () => this.deps.getApiBaseUrl(),
    getSyncToken: async () => await this.deps.getSyncToken(),
    getSyncStore: () => this.syncStore,
    pushPendingMutations: async (session) =>
      await this.withSyncActivity("push", async () => {
        return await this.syncPushService.pushPendingMutations(session);
      }),
    unblockFileSizeBlockedMutations: async (session) =>
      await this.withSyncActivity("local", async () => {
        const unblocked = await this.syncPushService.unblockFileSizeBlockedMutations(
          session.maxFileSizeBytes,
        );
        // A parked change is excluded from the pending queue, so left alone it
        // waits for an edit the user does not know to make. A new session is a
        // real change of circumstances - new network, possibly a restarted
        // server - so it earns one more attempt.
        const retried = await this.syncPushService.retryQuarantinedMutations();
        if (unblocked + retried > 0) {
          this.deps.onFileSizeBlockedFilesChange?.();
        }
        return unblocked + retried;
      }),
    hasPendingMutations: async () => await this.hasPendingMutations(),
    pullOnce: async (session) =>
      await this.withSyncActivity("pull", async () => {
        return await this.syncPullService.pullOnce(session);
      }),
    onConnectionStateChange: (state) => {
      if (state === "reconnecting") {
        this.setOnlineSyncStatus("reconnecting");
        return;
      }

      if (state === "connecting") {
        this.setOnlineSyncStatus("syncing");
      }
    },
    onStorageStatusChange: (status) => {
      this.deps.setStorageStatus(status);
    },
    onSyncScheduled: () => {
      this.setOnlineSyncStatus("syncing");
    },
    onIdle: () => {
      this.deps.health?.tracker.recordSyncOk();
      this.deps.setSyncStatus("up_to_date");
    },
    onServerCursor: (cursor) => {
      this.deps.health?.tracker.recordServerCursor(cursor);
    },
    onError: (error) => {
      this.recordHealthProblem(classifySyncError(error, this.deps.isOffline));
      // A dropped connection is reported as the status, not as an error: the
      // next pass retries it anyway, and a notice for every Wi-Fi handover
      // buried the problems that needed the user.
      if (isConnectionDropError(error, this.deps.isOffline)) {
        this.deps.setSyncStatus("offline");
        return;
      }

      this.deps.setSyncStatus("attention_needed");
      this.deps.notifyError(error, "error.autoSync");
    },
    onRemoteVaultUnavailable: async (error) => {
      await this.deps.onRemoteVaultUnavailable?.(error);
    },
    onStorageQuotaExceeded: async () => {
      await this.deps.onStorageQuotaExceeded?.();
    },
  });
  private readonly syncVaultEventHandler = new SyncVaultEventHandler({
    plugin: this.deps.plugin,
    vaultAdapter: this.vaultAdapter,
    eventRecorder: this.syncEventRecorder,
    autoLoop: this.syncAutoLoop,
    runLocalMutationWork: async (work) => await this.runLocalMutationWork(work),
    hasActiveRemoteVaultSession: () => this.deps.hasActiveRemoteVaultSession(),
    onError: (error) => {
      this.deps.setSyncStatus("attention_needed");
      this.deps.notifyError(error, "error.syncEventHandling");
    },
  });
  private readonly syncPullService = new SyncPullService({
    getApiBaseUrl: () => this.deps.getApiBaseUrl(),
    getSyncToken: async () => await this.deps.getSyncToken(),
    getSyncStore: () => this.syncStore,
    getRemoteVaultKey: () => this.deps.getRemoteVaultKey(),
    shouldApplyRemotePath: (path) =>
      shouldApplyRemoteVaultPath(path, {
        fileRules: this.deps.getSyncFileRules(),
        vaultConfigRules: this.deps.getVaultConfigSyncRules(),
      }),
    onUndecryptableEntry: (event) => {
      void this.reportUndecryptableEntry(event);
    },
    eventGate: this.syncEventGate,
    vaultAdapter: this.vaultAdapter,
    pullClient: this.syncPullClient,
    onProgress: async (progress) => {
      this.reportActivityProgress(progress);
    },
    onConflict: (event) => {
      this.recordHealthProblem("conflict");
      this.deps.notifySyncConflict(event);
    },
    // Kept in Recent problems, without a notice: the note is fine and syncing,
    // but a passage in it may now read twice, and there is no conflict copy
    // to point at it.
    onMergeKeptBoth: (event) => {
      this.deps.recordProblem?.(
        `Merged "${event.path}" with changes from another device. ` +
          `${event.passages === 1 ? "One passage was" : `${event.passages} passages were`} ` +
          "changed on both, so both versions are kept in the note, one after the other. " +
          "Open it and delete the one you do not want.",
      );
    },
    onRollbackDetected: (event) => this.deps.notifyRollbackDetected(event),
  });
  private readonly deviceReporter = this.deps.health
    ? new DeviceReporter({
        plugin: this.deps.plugin,
        health: this.deps.health,
        getStore: () => this.syncStore,
        getRemoteVaultKey: () => this.deps.getRemoteVaultKey(),
        getSyncFileRules: () => this.deps.getSyncFileRules(),
        isSyncedHere: (path) =>
          shouldApplyRemoteVaultPath(path, {
            fileRules: this.deps.getSyncFileRules(),
            vaultConfigRules: this.deps.getVaultConfigSyncRules(),
          }),
        getLiveSession: () => this.syncAutoLoop.getLiveSession(),
        getSyncToken: async () => await this.deps.getSyncToken(),
        requestClient: this.syncRequestClient,
        listSetAsideFiles: async () => await this.listFileSizeBlockedFiles(),
        countSkippedUnreadable: () => this.reportedUndecryptableEntries.size,
      })
    : null;
  private readonly syncVersionHistoryService = new SyncVersionHistoryService({
    getApiBaseUrl: () => this.deps.getApiBaseUrl(),
    getSyncToken: async () => await this.deps.getSyncToken(),
    getStore: () => this.requireStore(),
    getRemoteVaultKey: () => this.deps.getRemoteVaultKey(),
    pullClient: this.syncPullClient,
    withRealtimeSession: async (work) => await this.withRealtimeSession(work),
    runLocalMutationWork: async (work) => await this.runLocalMutationWork(work),
    pullOnce: async (session) => {
      await this.withSyncActivity("pull", async () => {
        await this.syncPullService.pullOnce(session);
      });
    },
  });
  constructor(private readonly deps: SyncEngineDeps) {}

  /** Entries already reported as unreadable, so a backlog reports each once. */
  private readonly reportedUndecryptableEntries = new Set<string>();

  setStore(store: SyncStore): void {
    this.syncStore = store;
  }

  hasStore(): boolean {
    return this.syncStore !== null;
  }

  detachStore(): SyncStore | null {
    const store = this.syncStore;
    this.syncStore = null;
    return store;
  }

  async closeStore(): Promise<void> {
    const store = this.detachStore();
    await store?.close();
  }

  async readLocalVaultId(): Promise<string> {
    return (await readStoredSyncConnection(this.requireStore()))?.localVaultId ?? "";
  }

  async getOrCreateLocalVaultId(remoteVaultId: string): Promise<string> {
    return await getOrCreateStoredLocalVaultId(this.requireStore(), remoteVaultId);
  }

  async detachLocalVaultFromServer(): Promise<void> {
    await this.withRealtimeSession(async (session) => {
      await session.detachLocalVault();
    });
  }

  async startAutoSync(): Promise<boolean> {
    const started = await this.syncAutoLoop.start();
    this.startHiddenFolderReconcileTimer();
    if (started) {
      this.deps.health?.tracker.markActive();
      this.deviceReporter?.start();
    }
    return started;
  }

  stopAutoSync(): void {
    this.deviceReporter?.stop();
    this.stopHiddenFolderReconcileTimer();
    this.syncAutoLoop.stop();
  }

  /**
   * Replace the server's version of a set-aside note with this device's, when
   * the server's will not decrypt here. See
   * `SyncPushService.replaceUnreadableServerVersion` for what is checked.
   */
  async keepThisDevicesVersion(
    entryId: string,
  ): Promise<ReplaceServerVersionOutcome | { kind: "not_connected" }> {
    const session = this.syncAutoLoop.getLiveSession();
    if (!session) {
      return { kind: "not_connected" };
    }
    const outcome = await this.syncPushService.replaceUnreadableServerVersion(session, entryId);
    if (outcome.kind === "replaced") {
      // It no longer stands for a file that cannot be read here.
      this.reportedUndecryptableEntries.delete(entryId);
      this.deps.onFileSizeBlockedFilesChange?.();
      this.notifyLocalChange();
    }
    return outcome;
  }

  /** Every device's latest health report, or null where the server has none. */
  async listDeviceReports(): Promise<DeviceReportsSnapshot | null> {
    return (await this.deviceReporter?.fetchReports()) ?? null;
  }

  reconnectAutoSync(): void {
    this.syncAutoLoop.reconnectNow();
  }

  async resumeAutoSyncConnection(): Promise<void> {
    await this.syncAutoLoop.resumeConnection();
    this.startHiddenFolderReconcileTimer();
    this.deps.health?.tracker.markActive();
  }

  refreshHiddenFolderReconcileTimer(): void {
    if (this.hasPolledReconcileSources()) {
      this.startHiddenFolderReconcileTimer();
      return;
    }

    this.stopHiddenFolderReconcileTimer();
  }

  registerVaultEvents(): void {
    this.syncVaultEventHandler.register();
  }

  notifyLocalChange(): void {
    this.syncAutoLoop.notifyLocalChange();
  }

  setStorageStatusWatching(enabled: boolean): void {
    this.syncAutoLoop.setStorageStatusWatching(enabled);
  }

  async reconcileOnce(): Promise<ReconcileOnceResult> {
    return await this.runLocalMutationWork(async () => {
      return await this.syncLocalReconcileService.reconcileOnce();
    });
  }

  async reapplyAllowedRemoteVaultConfig(): Promise<number> {
    return await this.runLocalMutationWork(async () => {
      return await this.reapplyAllowedRemoteVaultConfigEntries();
    });
  }

  private async reapplyAllowedRemoteVaultConfigEntries(): Promise<number> {
    const store = this.requireStore();
    const rules = this.deps.getVaultConfigSyncRules();
    if (!rules.enabled) {
      return 0;
    }

    const remotes = (await store.listRemoteStates()).filter(
      (entry) => entry.path && shouldSyncVaultConfigPath(entry.path, rules),
    );
    if (remotes.length === 0) {
      return 0;
    }

    const token = await this.deps.getSyncToken();
    let applied = 0;
    await this.syncEventGate.suppressPaths(
      remotes.map((entry) => entry.path).filter((path): path is string => !!path),
      async () => {
        for (const remote of remotes) {
          if (!remote.path) {
            continue;
          }

          if (await store.getDirtyEntryMutation(remote.entryId)) {
            continue;
          }

          const local = await store.getLocalStateById(remote.entryId);
          const current = local
            ? await store.getEntryById(remote.entryId)
            : null;
          if (
            local &&
            current &&
            local.deleted === remote.deleted &&
            current.revision === remote.revision &&
            current.blobId === remote.blobId &&
            current.hash === remote.hash
          ) {
            continue;
          }

          if (remote.deleted) {
            await removeVaultPathIfExists(this.vaultAdapter, remote.path);
            await store.upsertEntry({
              entryId: remote.entryId,
              path: remote.path,
              revision: remote.revision,
              blobId: null,
              hash: remote.hash,
              deleted: true,
              updatedAt: remote.updatedAt,
              localMtime: null,
              localSize: null,
            });
            applied += 1;
            continue;
          }

          if (!remote.blobId) {
            continue;
          }

          const encryptedBytes = await this.syncPullClient.downloadBlob(
            this.deps.getApiBaseUrl(),
            token.token,
            token.vaultId,
            remote.blobId,
          );
          const bytes = await decryptSyncBlob(
            this.deps.getRemoteVaultKey(),
            encryptedBytes,
            { blobId: remote.blobId },
            { syncFormatVersion: token.syncFormatVersion },
          );
          const actualHash = await hashBytes(bytes);
          if (actualHash !== remote.hash) {
            throw new Error(
              `Remote vault config ${remote.entryId}@${remote.revision} hash does not match metadata.`,
            );
          }

          await writeVaultBytes(this.vaultAdapter, remote.path, bytes);
          await store.upsertEntry({
            entryId: remote.entryId,
            path: remote.path,
            revision: remote.revision,
            blobId: remote.blobId,
            hash: remote.hash,
            deleted: false,
            updatedAt: remote.updatedAt,
            localMtime: null,
            localSize: null,
          });
          await store.putBlob({
            blobId: remote.blobId,
            hash: remote.hash,
            encryptedBytes,
            role: "remote",
            refEntryId: remote.entryId,
            cachedAt: Date.now(),
          });
          applied += 1;
        }
      },
    );
    await store.flush();
    return applied;
  }

  async refreshSyncProgress(): Promise<void> {
    const store = this.syncStore;
    if (!store) {
      this.reportBaselineProgress({
        completedEntries: 0,
        totalEntries: 0,
      });
      return;
    }

    this.reportBaselineProgress(await store.countSyncProgress());
  }

  async hasPendingMutations(): Promise<boolean> {
    const pending = await this.syncStore?.listDirtyEntries(1);
    return (pending?.length ?? 0) > 0;
  }

  private startHiddenFolderReconcileTimer(): void {
    if (
      this.hiddenFolderReconcileTimer !== null ||
      !this.hasPolledReconcileSources()
    ) {
      return;
    }

    this.hiddenFolderReconcileTimer = setInterval(() => {
      void this.reconcileHiddenFoldersFromTimer();
    }, HIDDEN_FOLDER_RECONCILE_INTERVAL_MS);
  }

  private stopHiddenFolderReconcileTimer(): void {
    if (this.hiddenFolderReconcileTimer === null) {
      return;
    }

    clearInterval(this.hiddenFolderReconcileTimer);
    this.hiddenFolderReconcileTimer = null;
  }

  private async reconcileHiddenFoldersFromTimer(): Promise<void> {
    if (
      this.hiddenFolderReconcilePromise ||
      !this.hasPolledReconcileSources() ||
      !this.deps.hasActiveRemoteVaultSession() ||
      !this.syncStore
    ) {
      return;
    }

    this.hiddenFolderReconcilePromise = this.reconcileHiddenFoldersOnce();
    try {
      await this.hiddenFolderReconcilePromise;
    } finally {
      this.hiddenFolderReconcilePromise = null;
    }
  }

  private async reconcileHiddenFoldersOnce(): Promise<void> {
    try {
      const result = await this.reconcileOnce();
      if (result.filesQueuedForUpsert > 0 || result.filesQueuedForDelete > 0) {
        this.notifyLocalChange();
      }
    } catch (error) {
      this.deps.setSyncStatus("attention_needed");
      this.deps.notifyError(error, "error.hiddenFolderScan");
    }
  }

  private hasPolledReconcileSources(): boolean {
    return (
      this.deps.getSyncFileRules().includedHiddenFolders.length > 0 ||
      this.deps.getVaultConfigSyncRules().enabled
    );
  }

  private decideVaultPathSync(path: string) {
    return decideVaultPathSync(path, {
      fileRules: this.deps.getSyncFileRules(),
      vaultConfigRules: this.deps.getVaultConfigSyncRules(),
    });
  }

  private async describeQuarantinedMutation(event: {
    entryId: string;
    mutationId: string;
    error: unknown;
  }): Promise<void> {
    const path = await this.describeQueuedPath(event.entryId);

    if (event.error instanceof StaleMutationUnresolvedError) {
      // The generic wording below says the file "could not be synced", which
      // reads as if the edit might be gone. It is not: the change is parked
      // with the file untouched. Say that, say why, and carry the revisions so
      // the cause can be read off the device afterwards.
      const { outcome, op } = event.error.event;
      this.deps.notifyError(
        new Error(
          op === "delete"
            ? `Deleting "${path}" did not reach the server, because the server has a newer ` +
                `version that this device could not bring down. The file stays deleted here, ` +
                `but your other devices still have it. ${adviseOnUnresolvedStale(outcome, op)} ` +
                `(${event.error.message})`
            : `"${path}" was not uploaded because the server has a newer version that this ` +
                `device could not bring down. Your edit is kept on this device and has not been ` +
                `lost. ${adviseOnUnresolvedStale(outcome, op)} (${event.error.message})`,
        ),
        "error.autoSync",
      );
      this.deps.onFileSizeBlockedFilesChange?.();
      return;
    }

    const reason = event.error instanceof Error ? event.error.message : String(event.error);
    this.deps.notifyError(
      new Error(
        `"${path}" could not be synced and has been set aside so the rest of your vault keeps syncing. ` +
          `Editing or renaming it will make Syncali try again. (${reason})`,
      ),
      "error.autoSync",
    );
    this.deps.onFileSizeBlockedFilesChange?.();
  }

  /**
   * Record how a change the server kept rejecting as out of date was settled.
   *
   * Nothing is shown: a merge is what the user wanted, and a conflict copy
   * already has its own notice. But which revisions were involved and how it
   * ended is the only evidence of which fault was behind a stuck upload, so it
   * is kept in Recent problems.
   */
  private async recordStaleRecovery(event: StaleRecoveryEvent): Promise<void> {
    const path = await this.describeQueuedPath(event.entryId);
    this.deps.recordProblem?.(
      `Recovered "${path}" after the server rejected it as out of date ` +
        `(${describeStaleRecoveryOutcome(event)}).`,
    );
  }

  /**
   * The path of an entry, for a message about it.
   *
   * The queued change is the best source because it is what the user edited.
   * Falling back to the entry id is worse than a path but far better than
   * staying silent about a file that has stopped syncing.
   */
  private async describeQueuedPath(entryId: string): Promise<string> {
    const store = this.syncStore;
    if (!store) {
      return entryId;
    }

    try {
      const mutation = await store.getDirtyEntryMutation(entryId);
      if (mutation) {
        const metadata = await decryptSyncMetadata(
          this.deps.getRemoteVaultKey(),
          mutation.encryptedMetadata,
          metadataContextFromMutation(mutation),
        );
        return metadata.path;
      }
      return (await store.getEntryById(entryId))?.path ?? entryId;
    } catch {
      return entryId;
    }
  }

  /**
   * Name the file behind an entry that could not be decrypted.
   *
   * The path lives inside the metadata that will not decrypt, so the damaged
   * record cannot tell us. The local store can: if this entry ever synced to
   * this device it has a row with the path. Telling someone to "re-save that
   * file" and then handing them a UUID is not an instruction they can follow.
   */
  private async reportUndecryptableEntry(event: {
    entryId: string;
    revision: number;
    updatedAt: number;
    deleted: boolean;
    error: unknown;
  }): Promise<void> {
    // A backlog delivers every revision of an entry in turn, so one bad record
    // committed five times produced five near-identical notices in half a
    // minute. That reads like five broken files. Report each entry once.
    if (this.reportedUndecryptableEntries.has(event.entryId)) {
      return;
    }
    this.reportedUndecryptableEntries.add(event.entryId);
    this.recordHealthProblem("unreadable_entry");

    let path: string | null = null;
    try {
      path = (await this.syncStore?.getEntryById(event.entryId))?.path ?? null;
    } catch {
      // A lookup failure must not swallow the report it was decorating.
    }

    this.deps.notifyError(
      new Error(
        path
          ? `"${path}" could not be read, so it was skipped. Everything else is syncing. ` +
            `Open it on the device it came from and re-save it to replace the damaged copy.`
          : `An item written ${describeWriteTime(event.updatedAt)} could not be read, so it was ` +
            `skipped. Everything else is syncing. This device has never had a copy, so look on your ` +
            `other device for what you ${event.deleted ? "deleted" : "changed"} then, and re-save it ` +
            `there. If it happens again for the same item, disconnect and reconnect the vault on that ` +
            `device. (entry ${event.entryId})`,
      ),
      "error.itemSkipped",
    );
  }

  async listFileSizeBlockedFiles(): Promise<SyncFileSizeBlockedFile[]> {
    const store = this.syncStore;
    if (!store) {
      return [];
    }

    // Every blocked reason, not just size. A file parked because preparing it
    // failed is exactly as invisible to the user as an oversized one, and
    // strictly more surprising - they never chose to have a file that big.
    //
    // Deletes too. A parked delete is otherwise invisible and, for a stale
    // one, unreachable: a reconnect does not retry it and a deleted file
    // cannot be edited to wake it. This list and its Try these again button
    // are the way back. The file explorer decoration ignores them, since
    // there is no file there to decorate.
    const mutations = [
      ...(await store.listBlockedDirtyEntriesByReason("file_too_large")),
      ...(await store.listBlockedDirtyEntriesByReason("prepare_failed")),
      ...(await store.listBlockedDirtyEntriesByReason("stale_unresolved")),
    ];
    const remoteVaultKey = this.deps.getRemoteVaultKey();
    const files: SyncFileSizeBlockedFile[] = [];
    for (const mutation of mutations) {
      const metadata = await decryptSyncMetadata(
        remoteVaultKey,
        mutation.encryptedMetadata,
        metadataContextFromMutation(mutation),
      );
      files.push({
        entryId: mutation.entryId,
        path: metadata.path,
        op: mutation.op,
        reason: mutation.blockedReason ?? "file_too_large",
        encryptedSizeBytes: mutation.blockedEncryptedSizeBytes ?? null,
        maxFileSizeBytes: mutation.blockedMaxFileSizeBytes ?? null,
      });
    }

    return files;
  }

  async listEntryVersionsForPath(
    path: string,
    before: EntryVersionPageCursor | null,
    limit: number,
  ): Promise<SyncEngineEntryVersionsPage | null> {
    return await this.syncVersionHistoryService.listEntryVersionsForPath(
      path,
      before,
      limit,
    );
  }

  async previewEntryVersionForPath(
    path: string,
    version: EntryVersion,
  ): Promise<SyncEntryVersionPreview> {
    return await this.syncVersionHistoryService.previewEntryVersionForPath(path, version);
  }

  async restoreEntryVersionForPath(
    path: string,
    version: EntryVersion,
  ): Promise<void> {
    await this.syncVersionHistoryService.restoreEntryVersionForPath(path, version);
  }

  async listDeletedEntries(
    before: DeletedEntryPageCursor | null,
    limit: number,
  ): Promise<SyncDeletedEntriesPage> {
    return await this.syncVersionHistoryService.listDeletedEntries(before, limit);
  }

  async restoreDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesRestoreResult> {
    return await this.syncVersionHistoryService.restoreDeletedEntries(entries);
  }

  async purgeDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesPurgeResult> {
    return await this.syncVersionHistoryService.purgeDeletedEntries(entries);
  }

  async previewDeletedEntry(
    entryId: string,
    fallbackPath: string,
  ): Promise<SyncEntryVersionPreview> {
    return await this.syncVersionHistoryService.previewDeletedEntry(
      entryId,
      fallbackPath,
    );
  }

  /**
   * Put every set-aside change back in the queue, including the ones a
   * reconnect deliberately leaves alone, because the user asked.
   */
  async retryParkedMutations(): Promise<number> {
    const retried = await this.runLocalMutationWork(
      async () => await this.syncPushService.retryParkedMutations(),
    );
    if (retried > 0) {
      await this.syncStore?.flush();
      this.deps.onFileSizeBlockedFilesChange?.();
    }
    return retried;
  }

  async waitForLocalMutationWork(): Promise<void> {
    await this.localMutationQueue;
  }

  private async withRealtimeSession<T>(
    work: (session: SyncRealtimeSession) => Promise<T>,
  ): Promise<T> {
    return await this.syncAutoLoop.withRealtimeSession(work);
  }

  private runLocalMutationWork<T>(work: () => Promise<T>): Promise<T> {
    const run = this.localMutationQueue.then(
      () => this.withSyncActivity("local", work),
      () => this.withSyncActivity("local", work),
    );
    this.localMutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async withSyncActivity<T>(
    kind: SyncActivityKind,
    work: () => Promise<T>,
  ): Promise<T> {
    const activity = this.beginSyncActivity(kind);
    try {
      return await work();
    } finally {
      await this.finishSyncActivity(activity);
    }
  }

  private beginSyncActivity(kind: SyncActivityKind): ActiveSyncActivity {
    const activity = {
      id: this.nextSyncActivityId,
      kind,
    };
    this.nextSyncActivityId += 1;
    this.activeSyncActivities.push(activity);
    return activity;
  }

  private async finishSyncActivity(activity: ActiveSyncActivity): Promise<void> {
    this.activeSyncActivities = this.activeSyncActivities.filter(
      (activeActivity) => activeActivity.id !== activity.id,
    );
    await this.refreshSyncProgress();
  }

  private reportActivityProgress(progress: UserVisibleSyncProgress): void {
    if (!this.hasActiveRemoteActivity()) {
      return;
    }

    this.deps.setSyncProgress(progress);
  }

  private reportBaselineProgress(progress: UserVisibleSyncProgress): void {
    if (this.activeSyncActivities.length === 0) {
      this.deps.setSyncProgress(progress);
    }
  }

  private hasActiveRemoteActivity(): boolean {
    return this.activeSyncActivities.some((activity) => activity.kind !== "local");
  }

  private requireStore(): SyncStore {
    if (!this.syncStore) {
      throw new Error("Local sync store is not initialized.");
    }

    return this.syncStore;
  }

  private isOffline(): boolean {
    return detectOffline(this.deps.isOffline);
  }

  /**
   * Count a problem for this device's health report. Saved straight away
   * except for dropped connections, which come in bursts during an outage and
   * are saved with the next report instead.
   */
  private recordHealthProblem(kind: ProblemKind): void {
    const tracker = this.deps.health?.tracker;
    if (!tracker) {
      return;
    }
    tracker.recordProblem(kind);
    if (kind !== "connection_drop") {
      void tracker.persist().catch(() => undefined);
    }
  }

  private setOnlineSyncStatus(status: "reconnecting" | "syncing"): void {
    this.deps.setSyncStatus(this.isOffline() ? "offline" : status);
  }
}

export type SyncEngineEntryVersionsPage = SyncEntryVersionsPage;

export interface SyncFileSizeBlockedFile {
  /**
   * Why this file is not syncing. `file_too_large` is a limit the user can act
   * on; `prepare_failed` means the change could not be prepared and would fail
   * again, so it is parked rather than retried forever; `stale_unresolved`
   * means the server holds a newer version this device could not bring down.
   */
  reason?: "file_too_large" | "prepare_failed" | "stale_unresolved";
  entryId?: string;
  /** Absent means an upsert, which is all this list held before deletes. */
  op?: "upsert" | "delete";
  path: string;
  encryptedSizeBytes: number | null;
  maxFileSizeBytes: number | null;
}

/**
 * When an unreadable item was written, in words.
 *
 * The path is inside the metadata that will not decrypt, so it cannot be
 * named. The write time is not encrypted, and "written at 08:00 today" is
 * enough to find the file on the other device - a UUID is not.
 */
function describeWriteTime(updatedAt: number): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
    return "at an unknown time";
  }

  const when = new Date(updatedAt);
  const sameDay = new Date().toDateString() === when.toDateString();
  const time = when.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return sameDay
    ? `today at ${time}`
    : `on ${when.toLocaleDateString(undefined, { month: "short", day: "numeric" })} at ${time}`;
}
