export type TextMergeResult =
  | {
      status: "clean";
      text: string;
      /**
       * Passages both sides changed, where both versions were kept one after
       * the other. Always 0 unless `overlaps: "keep_both"` was asked for.
       */
      keptBoth: number;
    }
  | {
      status: "conflict";
    };

export interface TextMergeOptions {
  /**
   * What to do where both sides changed the same passage. "conflict" (the
   * default) gives up, and the caller keeps a conflict copy. "keep_both" keeps
   * this device's version of the passage followed by the other's, in the one
   * file: nothing is lost and no second file appears, at the price of a
   * passage that may read twice. It is the trade Obsidian Sync makes.
   */
  overlaps?: "conflict" | "keep_both";
}

type Replacement = {
  start: number;
  end: number;
  lines: string[];
};

const MAX_LCS_CELLS = 2_000_000;

export function mergeText3(
  base: string,
  local: string,
  remote: string,
  options: TextMergeOptions = {},
): TextMergeResult {
  if (local === remote) {
    return { status: "clean", text: local, keptBoth: 0 };
  }
  if (base === local) {
    return { status: "clean", text: remote, keptBoth: 0 };
  }
  if (base === remote) {
    return { status: "clean", text: local, keptBoth: 0 };
  }

  const baseLines = splitLines(base);
  const localLines = splitLines(local);
  const remoteLines = splitLines(remote);
  if (
    exceedsLcsBudget(baseLines, localLines) ||
    exceedsLcsBudget(baseLines, remoteLines)
  ) {
    return { status: "conflict" };
  }

  const localChanges = diffReplacements(baseLines, localLines);
  const remoteChanges = diffReplacements(baseLines, remoteLines);
  const merged = mergeReplacements(
    baseLines,
    localChanges,
    remoteChanges,
    options.overlaps === "keep_both",
  );
  return merged
    ? { status: "clean", text: merged.lines.join(""), keptBoth: merged.keptBoth }
    : { status: "conflict" };
}

function splitLines(text: string): string[] {
  if (!text) {
    return [];
  }

  const lines = text.match(/.*(?:\r\n|\n|\r|$)/g) ?? [];
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function exceedsLcsBudget(left: string[], right: string[]): boolean {
  return (left.length + 1) * (right.length + 1) > MAX_LCS_CELLS;
}

function diffReplacements(base: string[], variant: string[]): Replacement[] {
  const lcs = createLcsTable(base, variant);
  const replacements: Replacement[] = [];
  let current: Replacement | null = null;
  let baseIndex = 0;
  let variantIndex = 0;

  const ensureCurrent = () => {
    current ??= { start: baseIndex, end: baseIndex, lines: [] };
    return current;
  };
  const flush = () => {
    if (!current) {
      return;
    }
    replacements.push(current);
    current = null;
  };

  while (baseIndex < base.length && variantIndex < variant.length) {
    if (base[baseIndex] === variant[variantIndex]) {
      flush();
      baseIndex += 1;
      variantIndex += 1;
      continue;
    }

    if (lcs[baseIndex + 1][variantIndex] >= lcs[baseIndex][variantIndex + 1]) {
      const replacement = ensureCurrent();
      baseIndex += 1;
      replacement.end = baseIndex;
    } else {
      ensureCurrent().lines.push(variant[variantIndex]);
      variantIndex += 1;
    }
  }

  while (baseIndex < base.length) {
    const replacement = ensureCurrent();
    baseIndex += 1;
    replacement.end = baseIndex;
  }
  while (variantIndex < variant.length) {
    ensureCurrent().lines.push(variant[variantIndex]);
    variantIndex += 1;
  }
  flush();

  return replacements;
}

function createLcsTable(left: string[], right: string[]): number[][] {
  const table = Array.from({ length: left.length + 1 }, () =>
    new Array<number>(right.length + 1).fill(0),
  );

  for (let leftIndex = left.length - 1; leftIndex >= 0; leftIndex -= 1) {
    for (let rightIndex = right.length - 1; rightIndex >= 0; rightIndex -= 1) {
      table[leftIndex][rightIndex] =
        left[leftIndex] === right[rightIndex]
          ? table[leftIndex + 1][rightIndex + 1] + 1
          : Math.max(table[leftIndex + 1][rightIndex], table[leftIndex][rightIndex + 1]);
    }
  }

  return table;
}

function mergeReplacements(
  base: string[],
  localChanges: Replacement[],
  remoteChanges: Replacement[],
  keepBoth: boolean,
): { lines: string[]; keptBoth: number } | null {
  const output: string[] = [];
  let keptBoth = 0;
  let baseIndex = 0;
  let localIndex = 0;
  let remoteIndex = 0;

  const copyUnchanged = (targetIndex: number) => {
    while (baseIndex < targetIndex) {
      output.push(base[baseIndex]);
      baseIndex += 1;
    }
  };
  const applyReplacement = (replacement: Replacement) => {
    copyUnchanged(replacement.start);
    output.push(...replacement.lines);
    baseIndex = replacement.end;
  };

  while (localIndex < localChanges.length || remoteIndex < remoteChanges.length) {
    const local = localChanges[localIndex] ?? null;
    const remote = remoteChanges[remoteIndex] ?? null;

    if (local && remote && sameRange(local, remote) && sameLines(local.lines, remote.lines)) {
      applyReplacement(local);
      localIndex += 1;
      remoteIndex += 1;
      continue;
    }

    if (
      local &&
      remote &&
      (sameRange(local, remote) ||
        conflictsAtSameInsertionPoint(local, remote) ||
        rangesOverlap(local, remote))
    ) {
      if (!keepBoth) {
        return null;
      }

      // Both sides changed this passage. Take in every change on either side
      // that touches it, so the passage is cut at lines neither side moved.
      let start = Math.min(local.start, remote.start);
      let end = Math.max(local.end, remote.end);
      const localCluster: Replacement[] = [];
      const remoteCluster: Replacement[] = [];
      let grew = true;
      while (grew) {
        grew = false;
        while (localIndex < localChanges.length && touches(localChanges[localIndex], start, end)) {
          const change = localChanges[localIndex];
          localCluster.push(change);
          start = Math.min(start, change.start);
          end = Math.max(end, change.end);
          localIndex += 1;
          grew = true;
        }
        while (remoteIndex < remoteChanges.length && touches(remoteChanges[remoteIndex], start, end)) {
          const change = remoteChanges[remoteIndex];
          remoteCluster.push(change);
          start = Math.min(start, change.start);
          end = Math.max(end, change.end);
          remoteIndex += 1;
          grew = true;
        }
      }

      copyUnchanged(start);
      const localSide = renderSide(base, localCluster, start, end);
      const remoteSide = renderSide(base, remoteCluster, start, end);
      if (containsInOrder(localSide, remoteSide)) {
        // The other side's version is already inside this one - typically
        // one device is simply further along in the same edit. Repeating it
        // would only duplicate text.
        output.push(...localSide);
      } else if (containsInOrder(remoteSide, localSide)) {
        output.push(...remoteSide);
      } else {
        output.push(...localSide);
        // A side that ends without a line break would run into the next.
        endWithLineBreak(output);
        output.push(...remoteSide);
        keptBoth += 1;
      }
      baseIndex = end;
      continue;
    }

    if (local && (!remote || local.end <= remote.start)) {
      applyReplacement(local);
      localIndex += 1;
      continue;
    }

    if (remote && (!local || remote.end <= local.start)) {
      applyReplacement(remote);
      remoteIndex += 1;
      continue;
    }

    return null;
  }

  copyUnchanged(base.length);
  return { lines: output, keptBoth };
}

/** Whether a change falls inside, or at the edges of, the passage in dispute. */
function touches(change: Replacement, start: number, end: number): boolean {
  return change.start === change.end
    ? change.start >= start && change.start <= end
    : change.start < end && change.end > start;
}

/** One side's version of base[start..end), with that side's changes applied. */
function renderSide(
  base: string[],
  changes: Replacement[],
  start: number,
  end: number,
): string[] {
  const lines: string[] = [];
  let index = start;
  for (const change of changes) {
    lines.push(...base.slice(index, change.start), ...change.lines);
    index = change.end;
  }
  lines.push(...base.slice(index, end));
  return lines;
}

/** Whether every line of `inner` appears in `outer`, in order. */
function containsInOrder(outer: string[], inner: string[]): boolean {
  let from = 0;
  for (const line of inner) {
    const at = outer.indexOf(line, from);
    if (at === -1) {
      return false;
    }
    from = at + 1;
  }
  return true;
}

function endWithLineBreak(lines: string[]): void {
  const last = lines[lines.length - 1];
  if (last !== undefined && !/(?:\r\n|\n|\r)$/.test(last)) {
    lines[lines.length - 1] = `${last}\n`;
  }
}

function sameRange(left: Replacement, right: Replacement): boolean {
  return left.start === right.start && left.end === right.end;
}

function sameLines(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((line, index) => line === right[index]);
}

function rangesOverlap(left: Replacement, right: Replacement): boolean {
  return left.start < right.end && right.start < left.end;
}

function conflictsAtSameInsertionPoint(left: Replacement, right: Replacement): boolean {
  return (
    left.start === left.end &&
    right.start === right.end &&
    left.start === right.start &&
    !sameLines(left.lines, right.lines)
  );
}
