import { describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";

import { SynchSyncConflictController } from "./sync-conflict-controller";

/**
 * Settling a conflict destroys one of two versions of the user's writing, so
 * the rules matter more than the convenience: the losing side goes to the
 * trash rather than being erased, and the surviving text keeps the original
 * path so links and sync both continue to point at it.
 */

function file(path: string, mtime = 1_000, size = 10): TFile {
  const created = Object.create(TFile.prototype) as TFile;
  const name = path.slice(path.lastIndexOf("/") + 1);
  return Object.assign(created, {
    path,
    name,
    extension: name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "",
    stat: { mtime, size, ctime: 0 },
  });
}

function createPlugin(files: TFile[], contents: Record<string, string> = {}) {
  const trashFile = vi.fn(async () => {});
  const modifyBinary = vi.fn(async () => {});
  const createBinary = vi.fn(async () => {});
  const app = {
    vault: {
      getFiles: () => files,
      getAbstractFileByPath: (path: string) => files.find((f) => f.path === path) ?? null,
      cachedRead: async (f: TFile) => contents[f.path] ?? "",
      readBinary: async (f: TFile) => new TextEncoder().encode(contents[f.path] ?? ""),
      modifyBinary,
      createBinary,
    },
    fileManager: { trashFile },
    workspace: { getLeaf: () => ({ openFile: async () => {} }) },
  };
  return { plugin: { app } as never, trashFile, modifyBinary, createBinary };
}

const ORIGINAL = "Notes/Plan.md";
const COPY = "Notes/Plan.sync-conflict-20260901-081141.md";

describe("finding conflict copies", () => {
  it("pairs each copy with the file it came from", () => {
    const { plugin } = createPlugin([file(ORIGINAL, 2_000, 30), file(COPY, 3_000, 42)]);
    const [conflict] = new SynchSyncConflictController({ plugin }).listConflicts();

    expect(conflict).toMatchObject({
      originalPath: ORIGINAL,
      conflictPath: COPY,
      originalSizeBytes: 30,
      conflictSizeBytes: 42,
      comparable: true,
    });
  });

  it("still lists a copy whose original is gone", () => {
    // That copy may be the only surviving version, which makes it the most
    // important one to show - there is just nothing to compare it against.
    const { plugin } = createPlugin([file(COPY)]);
    const [conflict] = new SynchSyncConflictController({ plugin }).listConflicts();

    expect(conflict?.conflictPath).toBe(COPY);
    expect(conflict?.comparable).toBe(false);
  });

  it("does not mistake an ordinary note for a conflict copy", () => {
    const { plugin } = createPlugin([file("Notes/Plan.md"), file("Notes/sync notes.md")]);

    expect(new SynchSyncConflictController({ plugin }).listConflicts()).toEqual([]);
  });

  it("offers the newest conflict first", () => {
    const { plugin } = createPlugin([
      file("A.sync-conflict-20260101-101010.md"),
      file("B.sync-conflict-20260901-081141.md"),
    ]);

    expect(
      new SynchSyncConflictController({ plugin })
        .listConflicts()
        .map((c) => c.originalPath),
    ).toEqual(["B.md", "A.md"]);
  });
});

describe("settling a conflict", () => {
  it("keeping your version trashes the copy and leaves the file untouched", async () => {
    const { plugin, trashFile, modifyBinary } = createPlugin([file(ORIGINAL), file(COPY)]);
    const controller = new SynchSyncConflictController({ plugin });
    const [conflict] = controller.listConflicts();

    await controller.resolveConflict(conflict!, "original");

    expect(modifyBinary).not.toHaveBeenCalled();
    expect(trashFile).toHaveBeenCalledWith(expect.objectContaining({ path: COPY }));
  });

  it("keeping the copy writes it into the original path, not a rename", async () => {
    // The original path is what the rest of the vault links to and what sync
    // already tracks, so the copy's text has to travel as an ordinary edit of
    // that file. Renaming instead would break every link pointing at it.
    const { plugin, trashFile, modifyBinary } = createPlugin(
      [file(ORIGINAL), file(COPY)],
      { [ORIGINAL]: "mine", [COPY]: "theirs" },
    );
    const controller = new SynchSyncConflictController({ plugin });
    const [conflict] = controller.listConflicts();

    await controller.resolveConflict(conflict!, "conflict");

    const [target, bytes] = modifyBinary.mock.calls[0] as [TFile, Uint8Array];
    expect(target.path).toBe(ORIGINAL);
    expect(new TextDecoder().decode(bytes)).toBe("theirs");
    expect(trashFile).toHaveBeenCalledWith(expect.objectContaining({ path: COPY }));
  });

  it("never erases the losing version outright", async () => {
    // Trash, not delete: a wrong choice should cost an undo, not the writing.
    const { plugin, trashFile } = createPlugin([file(ORIGINAL), file(COPY)]);
    const controller = new SynchSyncConflictController({ plugin });
    const [conflict] = controller.listConflicts();

    await controller.resolveConflict(conflict!, "original");

    expect(trashFile).toHaveBeenCalledTimes(1);
  });

  it("restores the file when its original was deleted", async () => {
    const { plugin, createBinary } = createPlugin([file(COPY)], { [COPY]: "the only copy" });
    const controller = new SynchSyncConflictController({ plugin });
    const [conflict] = controller.listConflicts();

    await controller.resolveConflict(conflict!, "conflict");

    expect(createBinary).toHaveBeenCalledWith(ORIGINAL, expect.anything());
  });

  it("refuses to act on a copy that is no longer there", async () => {
    const { plugin } = createPlugin([file(ORIGINAL), file(COPY)]);
    const controller = new SynchSyncConflictController({ plugin });
    const [conflict] = controller.listConflicts();
    const stale = { ...conflict!, conflictPath: "Notes/Gone.sync-conflict-20260901-081141.md" };

    await expect(controller.resolveConflict(stale, "original")).rejects.toThrow(
      "no longer in the vault",
    );
  });
});

describe("what a copy adds", () => {
  const current = "---\nsurah-number: 111\n---\n\n## Questions\n\nWho was Abu Lahab?\n";

  async function assess(copyText: string) {
    const { plugin } = createPlugin([file(ORIGINAL), file(COPY)], {
      [ORIGINAL]: current,
      [COPY]: copyText,
    });
    const controller = new SynchSyncConflictController({ plugin });
    const [conflict] = controller.listConflicts();
    return await controller.assessConflict(conflict as never);
  }

  it("says so when the copy is empty", async () => {
    // The first copy opened for review on the Mac mini was 0 bytes, and the
    // screen showed two dates, two sizes and a wall of red.
    expect(await assess("")).toEqual({ kind: "other_empty" });
  });

  it("says so when everything in the copy is already in the current file", async () => {
    expect(await assess("---\nsurah-number: 111\n---\n\n## Questions\n")).toEqual({
      kind: "other_adds_nothing",
      currentOnlyLines: 1,
    });
  });

  it("counts what each side has that the other lacks", async () => {
    expect(await assess("---\nsurah-number: 111\n---\n\nA line only the copy has.\n")).toEqual({
      kind: "both_differ",
      currentOnlyLines: 2,
      otherOnlyLines: 1,
    });
  });

  it("recognises a copy that is the fuller version", async () => {
    expect(await assess(`${current}\nAnd one more line.\n`)).toEqual({
      kind: "other_has_more",
      otherOnlyLines: 1,
    });
  });
});

describe("removing the copies that add nothing", () => {
  it("trashes empty, identical and contained copies, and leaves the rest", async () => {
    const empty = "Islam/Al-Masad.sync-conflict-20261217-115133.md";
    const same = "Islam/Hud.sync-conflict-20261217-115132.md";
    const older = "Islam/Yusuf.sync-conflict-20261217-115132.md";
    const different = "Projects/Socho.sync-conflict-20261217-113637.md";
    const orphan = "Gone/Deleted.sync-conflict-20261217-113637.md";
    const { plugin, trashFile, modifyBinary } = createPlugin(
      [
        file("Islam/Al-Masad.md"),
        file(empty),
        file("Islam/Hud.md"),
        file(same),
        file("Islam/Yusuf.md"),
        file(older),
        file("Projects/Socho.md"),
        file(different),
        file(orphan),
      ],
      {
        "Islam/Al-Masad.md": "surah 111\n",
        [empty]: "",
        "Islam/Hud.md": "surah 11\n",
        [same]: "surah 11\n",
        "Islam/Yusuf.md": "surah 12\nayahs 111\n",
        [older]: "surah 12\n",
        "Projects/Socho.md": "the server's text\n",
        [different]: "something only this copy says\n",
        [orphan]: "the only version left\n",
      },
    );

    const outcome = await new SynchSyncConflictController({ plugin }).removeRedundantConflicts();

    expect(outcome).toEqual({ removed: 3, kept: 2 });
    expect(trashFile.mock.calls.map(([trashed]) => (trashed as TFile).path).sort()).toEqual(
      [empty, same, older].sort(),
    );
    // Current files are never touched by this.
    expect(modifyBinary).not.toHaveBeenCalled();
  });
});
