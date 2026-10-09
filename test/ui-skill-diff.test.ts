import { describe, expect, it } from 'vitest';
import { diffLines, linesOf, type DiffLine } from '../ui/src/skillDiff.js';

/** A comparison in one string a line: `-` removed, `+` added, a space for a line both have. */
const marked = (lines: DiffLine[]) =>
  lines.map(
    (line) => `${line.kind === 'removed' ? '-' : line.kind === 'added' ? '+' : ' '}${line.text}`,
  );
/** The older and the newer text, read back from a comparison. */
const older = (lines: DiffLine[]) =>
  lines.filter((line) => line.kind !== 'added').map((line) => line.text);
const newer = (lines: DiffLine[]) =>
  lines.filter((line) => line.kind !== 'removed').map((line) => line.text);

describe('comparison of two texts by line (#M8.5·3)', () => {
  it('splits a text into its lines; one line break at the end adds no line', () => {
    expect(linesOf('')).toEqual([]);
    expect(linesOf('a')).toEqual(['a']);
    expect(linesOf('a\n')).toEqual(['a']);
    expect(linesOf('a\nb')).toEqual(['a', 'b']);
    expect(linesOf('a\n\n')).toEqual(['a', '']);
    expect(linesOf('\n')).toEqual(['']);
  });

  it('marks nothing in two equal texts', () => {
    expect(marked(diffLines('one\ntwo\n', 'one\ntwo\n'))).toEqual([' one', ' two']);
    expect(diffLines('', '')).toEqual([]);
  });

  it('marks a changed line as removed then added, an added line and a removed line', () => {
    const before = '# Title\n\nKeep this.\nOld wording.\nGoes away.\nLast line.\n';
    const after = '# Title\n\nKeep this.\nNew wording.\nLast line.\nBrand new.\n';
    expect(marked(diffLines(before, after))).toEqual([
      ' # Title',
      ' ',
      ' Keep this.',
      '-Old wording.',
      '-Goes away.',
      '+New wording.',
      ' Last line.',
      '+Brand new.',
    ]);
  });

  it('keeps the order of both texts: each can be read back from the comparison', () => {
    const before = 'a\nb\nc\nd\ne\nf\n';
    const after = 'a\nx\nc\ne\ny\nf\nz\n';
    const lines = diffLines(before, after);
    expect(older(lines)).toEqual(linesOf(before));
    expect(newer(lines)).toEqual(linesOf(after));
    expect(marked(lines)).toEqual([' a', '-b', '+x', ' c', '-d', ' e', '+y', ' f', '+z']);
  });

  it('compares with an empty text: every line added, or every line removed', () => {
    expect(marked(diffLines('', 'a\nb\n'))).toEqual(['+a', '+b']);
    expect(marked(diffLines('a\nb\n', ''))).toEqual(['-a', '-b']);
  });

  it('marks a change at the first line and at the last line', () => {
    expect(marked(diffLines('first\nmid\nlast\n', 'FIRST\nmid\nlast\n'))).toEqual([
      '-first',
      '+FIRST',
      ' mid',
      ' last',
    ]);
    expect(marked(diffLines('first\nmid\nlast\n', 'first\nmid\nLAST\n'))).toEqual([
      ' first',
      ' mid',
      '-last',
      '+LAST',
    ]);
    expect(marked(diffLines('mid\n', 'new first\nmid\nnew last\n'))).toEqual([
      '+new first',
      ' mid',
      '+new last',
    ]);
  });

  it('finds a moved-apart run: lines repeated in both texts are matched in order', () => {
    const lines = diffLines('a\nb\na\nb\n', 'b\na\nb\na\n');
    expect(older(lines)).toEqual(['a', 'b', 'a', 'b']);
    expect(newer(lines)).toEqual(['b', 'a', 'b', 'a']);
    // Three lines are common to both in order; one is removed and one added.
    expect(lines.filter((line) => line.kind === 'same')).toHaveLength(3);
  });

  it('marks nothing when only the line break at the end differs', () => {
    expect(marked(diffLines('a\nb', 'a\nb\n'))).toEqual([' a', ' b']);
  });

  it('still gives a true comparison of two very long texts that share nothing', () => {
    const many = (prefix: string) =>
      Array.from({ length: 2100 }, (_, index) => `${prefix}${index}`).join('\n');
    const lines = diffLines(`top\n${many('a')}\nend\n`, `top\n${many('b')}\nend\n`);
    expect(lines).toHaveLength(2 + 2 * 2100);
    expect(lines[0]).toEqual({ kind: 'same', text: 'top' });
    expect(lines[lines.length - 1]).toEqual({ kind: 'same', text: 'end' });
    expect(lines.slice(1, 2101).every((line) => line.kind === 'removed')).toBe(true);
    expect(lines.slice(2101, 4201).every((line) => line.kind === 'added')).toBe(true);
  });
});
