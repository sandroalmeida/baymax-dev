/**
 * One line of a comparison: in both texts, only in the older one, or only in the newer one. The
 * cockpit has the same function (`ui/src/skillDiff.ts`); the two builds share no code.
 */
export interface DiffLine {
  kind: 'same' | 'removed' | 'added';
  text: string;
}

/**
 * Above this many cells the table of the longest common run is not built: the lines between the
 * common start and the common end are then shown as all removed, then all added. That is still a
 * true comparison, only not the shortest one.
 */
const MAX_TABLE_CELLS = 4_000_000;

/** The lines of a text. One line break at the very end closes the last line and adds none. */
export function linesOf(text: string): string[] {
  if (text === '') return [];
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
}

/**
 * Compares two texts line by line. Lines of the longest common run are `same`; of the rest, a
 * line of the older text is `removed` and a line of the newer one `added`. Both texts can be read
 * back from the result in order, and where lines were replaced the removed ones come first.
 */
export function diffLines(older: string, newer: string): DiffLine[] {
  const a = linesOf(older);
  const b = linesOf(newer);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const same = (text: string): DiffLine => ({ kind: 'same', text });
  const removed = (text: string): DiffLine => ({ kind: 'removed', text });
  const added = (text: string): DiffLine => ({ kind: 'added', text });
  const head = a.slice(0, start).map(same);
  const tail = a.slice(endA).map(same);
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  const rows = midA.length;
  const columns = midB.length;
  if (rows === 0 || columns === 0 || rows * columns > MAX_TABLE_CELLS) {
    return [...head, ...midA.map(removed), ...midB.map(added), ...tail];
  }

  // common[i][j]: the length of the longest common run of midA from i and midB from j.
  const width = columns + 1;
  const common = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      common[i * width + j] =
        midA[i] === midB[j]
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }

  const middle: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (midA[i] === midB[j]) {
      middle.push(same(midA[i]!));
      i += 1;
      j += 1;
    } else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) {
      middle.push(removed(midA[i]!));
      i += 1;
    } else {
      middle.push(added(midB[j]!));
      j += 1;
    }
  }
  while (i < rows) middle.push(removed(midA[i++]!));
  while (j < columns) middle.push(added(midB[j++]!));
  return [...head, ...middle, ...tail];
}
