import { describe, expect, it } from "vitest";

import { mergeText3 } from "./text-merge";
import { isAutoMergeTextPath } from "./text-merge-policy";

describe("mergeText3", () => {
  it("merges independent line edits", () => {
    expect(
      mergeText3(
        "Title\n\noriginal line\n",
        "Title\n\nlocal line\n",
        "Remote title\n\noriginal line\n",
      ),
    ).toEqual({
      status: "clean",
      text: "Remote title\n\nlocal line\n",
      keptBoth: 0,
    });
  });

  it("reports overlapping edits as conflicts", () => {
    expect(mergeText3("one\n", "local\n", "remote\n")).toEqual({
      status: "conflict",
    });
  });

  it("keeps both versions of a passage both sides changed, when asked to", () => {
    // No conflict copy: this device's version of the passage, then the
    // other's, in the one note. Everything either side did not touch, or
    // changed alone, merges as usual.
    const base = "# Plan\n\nship on Friday\n\nnotes\n";
    const local = "# Plan\n\nship on Monday\n\nnotes, edited here\n";
    const remote = "# The plan\n\nship next week\n\nnotes\n";

    expect(mergeText3(base, local, remote, { overlaps: "keep_both" })).toEqual({
      status: "clean",
      text: "# The plan\n\nship on Monday\nship next week\n\nnotes, edited here\n",
      keptBoth: 1,
    });
  });

  it("does not repeat a passage both sides changed the same way", () => {
    const result = mergeText3("one\ntwo\n", "one\nTWO\nthree\n", "one\nTWO\n", {
      overlaps: "keep_both",
    });

    expect(result).toEqual({ status: "clean", text: "one\nTWO\nthree\n", keptBoth: 0 });
  });

  it("keeps an edit over a deletion of the same lines", () => {
    // One device rewrote a paragraph the other deleted. The writing stays.
    const result = mergeText3("keep\nold paragraph\nend\n", "keep\nrewritten paragraph\nend\n", "keep\nend\n", {
      overlaps: "keep_both",
    });

    expect(result).toEqual({
      status: "clean",
      text: "keep\nrewritten paragraph\nend\n",
      // Nothing is repeated: the deletion had nothing to keep beside it.
      keptBoth: 0,
    });
  });

  it("keeps both when each side added different text at the same place", () => {
    const result = mergeText3("a\nz\n", "a\nfrom the phone\nz\n", "a\nfrom the laptop\nz\n", {
      overlaps: "keep_both",
    });

    expect(result).toEqual({
      status: "clean",
      text: "a\nfrom the phone\nfrom the laptop\nz\n",
      keptBoth: 1,
    });
  });

  it("separates the two versions when the first has no line break at its end", () => {
    const result = mergeText3("x", "local end", "remote end", { overlaps: "keep_both" });

    expect(result).toEqual({ status: "clean", text: "local end\nremote end", keptBoth: 1 });
  });

  it("does not attempt automatic merge when the LCS budget would exceed 2M cells", () => {
    const base = numberedLines(2_000);
    const local = `${base}local\n`;
    const remote = `remote\n${base}`;

    expect(mergeText3(base, local, remote)).toEqual({
      status: "conflict",
    });
  });

  it("keeps exact-match fast paths for line-dense inputs", () => {
    const text = numberedLines(10_001);

    expect(mergeText3("base\n", text, text)).toEqual({
      status: "clean",
      text,
      keptBoth: 0,
    });
  });
});

describe("isAutoMergeTextPath", () => {
  it("allows mergeable text extensions case-insensitively", () => {
    expect(isAutoMergeTextPath("Folder/note.md")).toBe(true);
    expect(isAutoMergeTextPath("Folder/note.MD")).toBe(true);
  });

  it("rejects unsupported or extensionless paths", () => {
    expect(isAutoMergeTextPath("Folder/image.png")).toBe(false);
    expect(isAutoMergeTextPath("Folder/README")).toBe(false);
  });
});

function numberedLines(count: number): string {
  return Array.from({ length: count }, (_, index) => `line ${index}\n`).join("");
}
