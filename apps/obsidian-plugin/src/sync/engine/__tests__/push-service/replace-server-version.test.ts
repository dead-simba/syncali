import { describe, expect, it } from "vitest";

import { decryptSyncMetadata } from "../../../core/crypto";
import { SYNC_FEATURE_GET_ENTRY_STATES } from "../../../remote/realtime-client";
import { TEST_VAULT_KEY } from "../pull-service/helpers";
import {
  arrange,
  drain,
  ENTRY_ID,
  expectParkedWithEditKept,
  LOCAL_TEXT,
  PATH,
} from "./stale-harness";

/**
 * The Lean Startup note: an edit on the laptop, set aside for two months
 * behind a server revision that will not decrypt there, written by a device
 * that no longer exists. Re-saving on "the device that last changed it" was
 * not possible. Keeping this device's version is the way out, on request.
 */
describe("keeping this device's version over one that will not decrypt here", () => {
  it("replaces the server's version, and seals it so every device can read it", async () => {
    const context = await arrange({
      features: [SYNC_FEATURE_GET_ENTRY_STATES],
      localCursor: 0,
      remote: { revision: 5, updatedSeq: 6, undecryptable: true },
    });
    await drain(context);
    await expectParkedWithEditKept(context, context.store);

    const outcome = await context.pushService.replaceUnreadableServerVersion(
      context.server.session(),
      ENTRY_ID,
    );
    expect(outcome).toEqual({ kind: "replaced", serverRevision: 5 });

    await drain(context);

    // Committed on top of revision 5, so it became revision 6.
    expect(context.server.commitBases.at(-1)).toBe(5);
    const onServer = context.server.entries.get(ENTRY_ID);
    expect(onServer).toMatchObject({ revision: 6, blobId: "blob-local", deleted: false });

    // The seal names revision 6. Sealed for the revision it was queued at,
    // it would be exactly as unreadable as the one it replaced.
    const metadata = await decryptSyncMetadata(TEST_VAULT_KEY, onServer?.encryptedMetadata ?? "", {
      entryId: ENTRY_ID,
      revision: 6,
      op: "upsert",
      blobId: "blob-local",
    });
    expect(metadata.path).toBe(PATH);

    // Nothing left set aside, the file untouched, no second notice.
    expect(await context.store.getDirtyEntryMutation(ENTRY_ID)).toBeNull();
    expect(context.adapter.text(PATH)).toBe(LOCAL_TEXT);
    expect(context.quarantined).toHaveLength(1);
    await context.store.close();
  });

  it("replaces nothing when the server's version can be read here, since it can be merged", async () => {
    // Set aside for another reason: the newer revision sits at a path this
    // device does not sync. It decrypts fine, so it must not be overwritten.
    const context = await arrange({
      features: [SYNC_FEATURE_GET_ENTRY_STATES],
      localCursor: 0,
      remote: { revision: 2, updatedSeq: 3, path: "Private/The Lean Startup.md" },
      shouldApplyRemotePath: (path) => !path.startsWith("Private/"),
    });
    await drain(context);
    await expectParkedWithEditKept(context, context.store);
    const before = context.server.entries.get(ENTRY_ID);

    const outcome = await context.pushService.replaceUnreadableServerVersion(
      context.server.session(),
      ENTRY_ID,
    );

    expect(outcome).toEqual({ kind: "server_version_readable", serverRevision: 2 });
    expect(context.server.entries.get(ENTRY_ID)).toEqual(before);
    expect(await context.store.getDirtyEntryMutation(ENTRY_ID)).toMatchObject({
      status: "blocked",
      blockedReason: "stale_unresolved",
    });
    await context.store.close();
  });

  it("does nothing to a change that is not set aside", async () => {
    const context = await arrange({
      features: [SYNC_FEATURE_GET_ENTRY_STATES],
      localCursor: 0,
      remote: { revision: 5, updatedSeq: 6, undecryptable: true },
    });

    const outcome = await context.pushService.replaceUnreadableServerVersion(
      context.server.session(),
      ENTRY_ID,
    );

    expect(outcome).toEqual({ kind: "not_set_aside" });
    expect(context.server.fetchedById).toEqual([]);
    await context.store.close();
  });

  it("does not ask a server that cannot look one entry up", async () => {
    const context = await arrange({
      features: [],
      localCursor: 3,
      remote: { revision: 2, updatedSeq: 2 },
    });
    await drain(context);
    await expectParkedWithEditKept(context, context.store);

    const outcome = await context.pushService.replaceUnreadableServerVersion(
      context.server.session(),
      ENTRY_ID,
    );

    expect(outcome).toEqual({ kind: "unsupported" });
    expect(context.server.fetchedById).toEqual([]);
    await context.store.close();
  });
});
