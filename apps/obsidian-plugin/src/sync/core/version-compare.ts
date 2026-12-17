/**
 * Does one version of a file add anything the other does not have?
 *
 * The one question behind both "should sync keep a conflict copy?" and "can
 * this copy be thrown away?". A new device whose vault folder already held
 * empty or older files produced fifty conflict copies in a minute, and the
 * first one opened for review was 0 bytes: a copy that could never have
 * mattered, kept anyway, with a screen asking which to keep. The engine and
 * the review screen both answer through here, so they cannot disagree.
 *
 * Text is compared by lines, ignoring trailing whitespace and blank lines:
 * "adds nothing" means every line of one appears in the other, in order.
 * Anything that is not text is only ever "same", "empty" or "different".
 */
export type VersionRelation =
  /** Byte for byte, or line for line, the same. */
  | { kind: "identical" }
  /** `other` has no content at all. */
  | { kind: "other_empty" }
  /** Everything in `other` is already in `current`. */
  | { kind: "other_adds_nothing"; currentOnlyLines: number }
  /** Everything in `current` is in `other`, which has more. */
  | { kind: "other_has_more"; otherOnlyLines: number }
  /** Each has something the other lacks. Line counts are null for non-text. */
  | { kind: "both_differ"; currentOnlyLines: number | null; otherOnlyLines: number | null };

export function compareVersions(current: Uint8Array, other: Uint8Array): VersionRelation {
  if (bytesEqual(current, other)) {
    return { kind: "identical" };
  }
  if (other.byteLength === 0) {
    return { kind: "other_empty" };
  }

  const currentText = decodeText(current);
  const otherText = decodeText(other);
  if (currentText === null || otherText === null) {
    return { kind: "both_differ", currentOnlyLines: null, otherOnlyLines: null };
  }
  return compareTextVersions(currentText, otherText);
}

export function compareTextVersions(current: string, other: string): VersionRelation {
  const currentLines = meaningfulLines(current);
  const otherLines = meaningfulLines(other);
  if (otherLines.length === 0) {
    return currentLines.length === 0 ? { kind: "identical" } : { kind: "other_empty" };
  }

  const otherInCurrent = countInOrder(otherLines, currentLines);
  const currentInOther = countInOrder(currentLines, otherLines);
  const otherOnlyLines = otherLines.length - otherInCurrent;
  const currentOnlyLines = currentLines.length - currentInOther;

  if (otherOnlyLines === 0 && currentOnlyLines === 0) {
    return { kind: "identical" };
  }
  if (otherOnlyLines === 0) {
    return { kind: "other_adds_nothing", currentOnlyLines };
  }
  if (currentOnlyLines === 0) {
    return { kind: "other_has_more", otherOnlyLines };
  }
  return { kind: "both_differ", currentOnlyLines, otherOnlyLines };
}

/** Whether `other` can be dropped without losing anything `current` lacks. */
export function addsNothing(relation: VersionRelation): boolean {
  return (
    relation.kind === "identical" ||
    relation.kind === "other_empty" ||
    relation.kind === "other_adds_nothing"
  );
}

function meaningfulLines(text: string): string[] {
  return text
    .split(/\r\n|\n|\r/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
}

/**
 * How many of `needle`'s lines can be matched, in order, in `haystack`. Equal
 * to `needle.length` exactly when needle is a subsequence of haystack, which
 * the greedy scan decides correctly; short of that it is a fair count of what
 * is shared, good enough to tell the reader roughly how much differs.
 */
function countInOrder(needle: string[], haystack: string[]): number {
  let matched = 0;
  let from = 0;
  for (const line of needle) {
    const at = haystack.indexOf(line, from);
    if (at !== -1) {
      matched += 1;
      from = at + 1;
    }
  }
  return matched;
}

function decodeText(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}
