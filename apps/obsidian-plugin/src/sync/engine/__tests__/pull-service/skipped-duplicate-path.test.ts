import { describe, expect, it } from "vitest";

import { DEFAULT_SYNC_FILE_RULES } from "../../../core/file-rules";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../../../core/vault-config-rules";
import { shouldApplyRemoteVaultPath } from "../../../core/vault-path-policy";
import { SyncPullService } from "../../pull-service";
import type { PullConflictEvent } from "../../pull-entry-state-applier";
import { createInitializedTestSyncStore, createTestPlugin } from "../../../../test-support/test-plugin";
import {
  createCommit,
  createPullClient,
  createRealtimeSession,
  createToken,
  createVaultAdapter,
  encryptRemoteMetadata,
  encryptTestBlob,
  hashText,
  ignoreProgress,
  TEST_VAULT_KEY,
} from "./helpers";

/**
 * A new Mac mini, set not to sync "other" file types, looped every 30 seconds:
 * "Unable to add key to index 'remotePathKey'". The server holds two entries at
 * "V2.2 Ground Floor " - no extension, so an "other" file. The first was
 * recorded in an earlier pull, skipped. The second, in a later one, was
 * recorded under the same path, which the unique index refuses, and the whole
 * batch rolled back - so nothing after it ever arrived, and the conflict
 * copies the batch had written piled up on every retry.
 */
const V22 = "My Knowledge Base/Utilities/Images/V2.2 Ground Floor ";

async function arrangeCommit(cursor: number, entryId: string, path: string, body: string) {
  const blobId = `blob-${entryId}`;
  return {
    blob: [blobId, await encryptTestBlob(blobId, new TextEncoder().encode(body))] as const,
    commit: createCommit({
      cursor,
      entryId,
      revision: 1,
      blobId,
      encryptedMetadata: await encryptRemoteMetadata({
        entryId,
        revision: 1,
        blobId,
        path,
        hash: await hashText(body),
      }),
    }),
  };
}

describe("SyncPullService: a second entry at a path this device does not sync", () => {
  it("is recorded without taking the first one's path, and the pull carries on", async () => {
    const store = await createInitializedTestSyncStore(createTestPlugin());
    const adapter = createVaultAdapter();
    const first = await arrangeCommit(1, "entry-v22-first", V22, "plan one");
    const second = await arrangeCommit(2, "entry-v22-second", V22, "plan two");
    const later = await arrangeCommit(3, "entry-later", "+/Later.md", "a later note");
    const conflicts: PullConflictEvent[] = [];
    const service = new SyncPullService({
      getApiBaseUrl: () => "http://127.0.0.1:8787",
      getSyncToken: async () => createToken(),
      getSyncStore: () => store,
      getRemoteVaultKey: () => TEST_VAULT_KEY,
      vaultAdapter: adapter,
      shouldApplyRemotePath: (path) =>
        shouldApplyRemoteVaultPath(path, {
          fileRules: { ...DEFAULT_SYNC_FILE_RULES, includeOtherFiles: false },
          vaultConfigRules: DEFAULT_VAULT_CONFIG_SYNC_RULES,
        }),
      pullClient: createPullClient({
        blobs: Object.fromEntries([first.blob, second.blob, later.blob]),
      }),
      onProgress: ignoreProgress,
      onConflict: (event) => conflicts.push(event),
    });

    // An earlier pull records the first entry, skipped.
    await service.pullOnce(
      createRealtimeSession({ pages: [{ cursor: 1, hasMore: false, commits: [first.commit] }] }),
    );
    // A later pull brings the second, and a note after it.
    await service.pullOnce(
      createRealtimeSession({
        pages: [{ cursor: 3, hasMore: false, commits: [second.commit, later.commit] }],
      }),
    );

    expect(await store.getCursor()).toBe(3);
    expect(adapter.text("+/Later.md")).toBe("a later note");
    // Nothing is written for a type this device does not sync, so nothing is
    // announced as "saved to" a copy that does not exist.
    expect([...adapter.files.keys()]).toEqual(["+/Later.md"]);
    expect(conflicts).toEqual([]);
    // Both are recorded, so turning "other" files on later brings both down.
    const firstState = await store.getRemoteStateById("entry-v22-first");
    const secondState = await store.getRemoteStateById("entry-v22-second");
    expect(firstState?.path).toBe(V22);
    expect(secondState?.revision).toBe(1);
    expect(secondState?.path).not.toBe(V22);
    expect(secondState?.path).toMatch(/^My Knowledge Base\/Utilities\/Images\/V2\.2 Ground Floor \.sync-conflict-/);
    await store.close();
  });
});

describe("SyncPullService: a batch that fails after writing a collision copy", () => {
  it("takes the copy away again, so retries do not pile copies up", async () => {
    const store = await createInitializedTestSyncStore(createTestPlugin());
    const base = createVaultAdapter();
    const adapter = {
      ...base,
      async writeText(path: string, content: string): Promise<void> {
        if (path === "+/Broken.md") {
          throw new Error("FILE_NOTCREATED");
        }
        await base.writeText(path, content);
      },
    };
    const one = await arrangeCommit(1, "entry-one", "Untitled.md", "from the laptop");
    const two = await arrangeCommit(2, "entry-two", "Untitled.md", "from the phone");
    const broken = await arrangeCommit(3, "entry-broken", "+/Broken.md", "cannot be written");
    const service = new SyncPullService({
      getApiBaseUrl: () => "http://127.0.0.1:8787",
      getSyncToken: async () => createToken(),
      getSyncStore: () => store,
      getRemoteVaultKey: () => TEST_VAULT_KEY,
      vaultAdapter: adapter,
      pullClient: createPullClient({
        blobs: Object.fromEntries([one.blob, two.blob, broken.blob]),
      }),
      onProgress: ignoreProgress,
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        service.pullOnce(
          createRealtimeSession({
            pages: [{ cursor: 3, hasMore: false, commits: [one.commit, two.commit, broken.commit] }],
          }),
        ),
      ).rejects.toThrow("FILE_NOTCREATED");
    }

    expect([...base.files.keys()].filter((path) => path.includes(".sync-conflict-"))).toEqual([]);
    await store.close();
  });
});
