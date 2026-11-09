import { beforeEach, describe, expect, it, vi } from "vitest";
import { App, getButtonComponents, getNotices, resetObsidianMocks } from "obsidian";

import { FilesNotSyncingModal } from "../settings-tab/modals";

const LEAN_STARTUP = "My Knowledge Base/Notes/Sources/The Lean Startup/The Lean Startup.md";

describe("Keep this version, under Files not syncing", () => {
  beforeEach(() => {
    resetObsidianMocks();
  });

  async function open(keepThisVersion = vi.fn(async () => ({ kind: "replaced" }))) {
    const modal = new FilesNotSyncingModal(new App() as never, {
      listFiles: async () => [
        {
          entryId: "a72c4a5a",
          path: LEAN_STARTUP,
          reason: "stale_unresolved",
          op: "upsert",
          encryptedSizeBytes: null,
          maxFileSizeBytes: null,
        },
        {
          entryId: "big",
          path: "Videos/talk.mp4",
          reason: "file_too_large",
          encryptedSizeBytes: 9,
          maxFileSizeBytes: 1,
        },
      ],
      retry: async () => {},
      keepThisVersion,
    });
    await modal.onOpen();
    const keep = getButtonComponents().find((button) => button.text === "Keep this version");
    return { keep, keepThisVersion };
  }

  it("is offered only for a note held back by a newer server version", async () => {
    await open();

    expect(getButtonComponents().filter((button) => button.text === "Keep this version")).toHaveLength(1);
  });

  it("asks before replacing anything, and replaces on the second click", async () => {
    const { keep, keepThisVersion } = await open();

    await keep?.click();
    expect(keepThisVersion).not.toHaveBeenCalled();
    expect(keep?.text).toBe("Replace the server's version?");

    await keep?.click();
    expect(keepThisVersion).toHaveBeenCalledWith("a72c4a5a");
    expect(getNotices().at(-1)?.message).toBe(
      `"${LEAN_STARTUP}": this device's version is replacing the server's. Your other devices receive it at their next sync.`,
    );
  });

  it("says plainly when nothing was replaced because the server's version is readable", async () => {
    const { keep } = await open(vi.fn(async () => ({ kind: "server_version_readable" })));

    await keep?.click();
    await keep?.click();

    expect(getNotices().at(-1)?.message).toMatch(/^Nothing was replaced\. The server's version of /);
  });
});
