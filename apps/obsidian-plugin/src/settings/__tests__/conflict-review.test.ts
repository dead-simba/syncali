import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  App,
  getButtonComponents,
  getCreatedElementTexts,
  getNotices,
  getSettingDescriptions,
  getSettingNames,
  resetObsidianMocks,
} from "obsidian";

import type { SynchSyncConflict } from "../../plugin/sync-conflict-controller";
import type { VersionRelation } from "../../sync/core/version-compare";
import { SyncConflictsModal } from "../settings-tab/modals";

/**
 * The review screen, as it was, showed "The file in your vault" and "The copy
 * kept beside it", both "changed today", a wall of red lines, and a button
 * reading "Keep the copy" - for a copy that was 0 bytes. It has to say which
 * file is which and what the copy has that the current file does not.
 */
const AL_MASAD: SynchSyncConflict = {
  originalPath: "Islam/Quran/Surah/Al-Masad.md",
  conflictPath: "Islam/Quran/Surah/Al-Masad.sync-conflict-20261217-115133.md",
  detectedAt: Date.UTC(2026, 11, 17, 6, 51, 33),
  originalModifiedAt: 1,
  conflictModifiedAt: 1,
  originalSizeBytes: 526,
  conflictSizeBytes: 0,
  comparable: true,
};
const SOCHO: SynchSyncConflict = {
  ...AL_MASAD,
  originalPath: "Projects/Socho/Socho.md",
  conflictPath: "Projects/Socho/Socho.sync-conflict-20261217-113637.md",
  conflictSizeBytes: 400,
};

function open(relations: Record<string, VersionRelation>) {
  const conflicts = [AL_MASAD, SOCHO];
  const removeRedundant = vi.fn(async () => ({ removed: 1, kept: 1 }));
  const modal = new SyncConflictsModal(new App() as never, {
    listConflicts: () => conflicts,
    compare: async () => ({ originalText: "current\n", conflictText: "copy\n" }),
    resolve: vi.fn(async () => {}),
    openBoth: vi.fn(async () => {}),
    assess: async (conflict) => relations[conflict.originalPath] ?? null,
    removeRedundant,
  });
  return { modal, removeRedundant };
}

describe("reviewing conflicting copies", () => {
  beforeEach(() => {
    resetObsidianMocks();
  });

  const relations: Record<string, VersionRelation> = {
    [AL_MASAD.originalPath]: { kind: "other_empty" },
    [SOCHO.originalPath]: { kind: "both_differ", currentOnlyLines: 12, otherOnlyLines: 3 },
  };

  it("says what each copy adds, and offers to remove the ones that add nothing", async () => {
    const { modal, removeRedundant } = open(relations);
    await modal.onOpen();

    expect(getSettingNames()).toContain("1 of 2 copies adds nothing");
    const descriptions = getSettingDescriptions().join("\n");
    expect(descriptions).toContain("The copy is empty. Nothing in it to keep.");
    expect(descriptions).toContain(
      "The copy has 3 lines the current file does not. The current file has 12 lines the copy does not.",
    );
    // The one that needs a decision is listed before the one that does not.
    const names = getSettingNames();
    expect(names.indexOf(SOCHO.originalPath)).toBeLessThan(names.indexOf(AL_MASAD.originalPath));

    await getButtonComponents()
      .find((button) => button.text === "Remove 1 copy")
      ?.click();
    expect(removeRedundant).toHaveBeenCalledTimes(1);
    expect(getNotices().at(-1)?.message).toBe(
      "Removed 1 copy that added nothing, to the trash. 1 left to review.",
    );
  });

  it("names both files in full and says which is which when one is opened", async () => {
    const { modal } = open(relations);
    await modal.onOpen();
    const reviewButtons = getButtonComponents().filter((button) => button.text === "Review");
    // Rows are ordered Socho, then Al-Masad.
    await reviewButtons[1]?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(getSettingNames()).toContain("Current file: Islam/Quran/Surah/Al-Masad.md");
    expect(getSettingNames()).toContain(
      "The copy: Islam/Quran/Surah/Al-Masad.sync-conflict-20261217-115133.md",
    );
    expect(getCreatedElementTexts()).toContain("The copy is empty. Nothing in it to keep.");
    expect(getCreatedElementTexts()).toContain("Removing the copy loses nothing.");
    const buttons = getButtonComponents().map((button) => button.text);
    expect(buttons).toContain("Keep current file, remove the copy");
    expect(buttons).toContain("Replace current file with the copy");
  });
});
