import { describe, expect, it } from "vitest";

import { SyncPullService } from "../../pull-service";
import type { PullConflictEvent } from "../../pull-entry-state-applier";
import { createInitializedTestSyncStore, createTestPlugin } from "../../../../test-support/test-plugin";
import {
  createCommit,
  createPullClient,
  createRealtimeSession,
  createToken,
  createVaultAdapter,
  encryptPendingMetadata,
  encryptRemoteMetadata,
  encryptTestBlob,
  hashText,
  ignoreProgress,
  TEST_VAULT_KEY,
} from "./helpers";

/**
 * A Mac mini joined a vault with files already in its folder - some empty,
 * some older versions of notes the server had moved on from. Each differed
 * from the server's, so each became a conflict copy: about fifty in a minute.
 * The first one opened for review was 0 bytes. A copy exists to keep
 * something the other version lacks; these had nothing to keep.
 */
const PATH = "Islam/Quran/Surah/Al-Masad.md";
const SERVER_TEXT = "---\nsurah-number: 111\nayahs: 5\n---\n\n## Questions\n\nWho was Abu Lahab?\n";

async function pullOntoExistingFile(localText: string) {
  const store = await createInitializedTestSyncStore(createTestPlugin());
  const adapter = createVaultAdapter({ [PATH]: localText });
  const localHash = await hashText(localText);
  // What a first scan of the folder leaves behind: the file under an identity
  // of this device's own, queued to upload, built on nothing.
  await store.applyLocalState({
    entryId: "entry-local",
    path: PATH,
    blobId: "blob-local",
    hash: localHash,
    deleted: false,
    updatedAt: 1,
    localMtime: 1,
    localSize: localText.length,
  });
  await store.markEntryDirty({
    mutationId: "mutation-local",
    entryId: "entry-local",
    op: "upsert",
    baseRevision: 0,
    blobId: "blob-local",
    hash: localHash,
    encryptedMetadata: await encryptPendingMetadata({
      entryId: "entry-local",
      baseRevision: 0,
      op: "upsert",
      blobId: "blob-local",
      path: PATH,
      hash: localHash,
    }),
    createdAt: 2,
  });

  const conflicts: PullConflictEvent[] = [];
  const service = new SyncPullService({
    getApiBaseUrl: () => "http://127.0.0.1:8787",
    getSyncToken: async () => createToken(),
    getSyncStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    vaultAdapter: adapter,
    pullClient: createPullClient({
      blobs: {
        "blob-server": await encryptTestBlob("blob-server", new TextEncoder().encode(SERVER_TEXT)),
      },
    }),
    onProgress: ignoreProgress,
    onConflict: (event) => conflicts.push(event),
  });
  await service.pullOnce(
    createRealtimeSession({
      pages: [
        {
          cursor: 5,
          hasMore: false,
          commits: [
            createCommit({
              cursor: 5,
              entryId: "entry-server",
              revision: 3,
              blobId: "blob-server",
              encryptedMetadata: await encryptRemoteMetadata({
                entryId: "entry-server",
                revision: 3,
                blobId: "blob-server",
                path: PATH,
                hash: await hashText(SERVER_TEXT),
              }),
            }),
          ],
        },
      ],
    }),
  );

  return { store, adapter, conflicts };
}

describe("a file already on the device that adds nothing to the server's version", () => {
  it.each([
    ["an empty file", ""],
    ["an older version, every line of which the server's still has", "---\nsurah-number: 111\n---\n\n## Questions\n"],
    ["the same text with different spacing at the ends of lines", SERVER_TEXT.replace(/\n/g, "  \n")],
  ])("takes the server's version without a conflict copy: %s", async (_label, localText) => {
    const { store, adapter, conflicts } = await pullOntoExistingFile(localText);

    expect(adapter.text(PATH)).toBe(SERVER_TEXT);
    expect([...adapter.files.keys()]).toEqual([PATH]);
    expect(conflicts).toEqual([]);
    // Nothing left queued to upload over the server's version.
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getRemoteStateById("entry-server")).toMatchObject({ path: PATH, revision: 3 });
    await store.close();
  });

  it("still keeps a copy when the device's file has something the server's lacks", async () => {
    const { adapter, conflicts } = await pullOntoExistingFile(
      "---\nsurah-number: 111\n---\n\nA thought I only wrote down on this Mac.\n",
    );

    expect(adapter.text(PATH)).toBe(SERVER_TEXT);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.conflictPath).toMatch(/Al-Masad\.sync-conflict-/);
    expect(adapter.text(conflicts[0]?.conflictPath ?? "")).toContain("only wrote down on this Mac");
  });
});
