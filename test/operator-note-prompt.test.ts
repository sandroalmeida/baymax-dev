import { describe, expect, it } from 'vitest';
import { buildClarificationMessage } from '../src/orchestrator/clarification.js';
import { buildImplementationPrompt } from '../src/orchestrator/phases/implement.js';
import { OPERATOR_NOTE_LABEL, withOperatorNote } from '../src/orchestrator/phases/operatorNote.js';
import { buildRefinementPrompt } from '../src/orchestrator/phases/refine.js';
import { buildReviewPrompt } from '../src/orchestrator/phases/review.js';
import { buildReworkPrompt } from '../src/orchestrator/phases/rework.js';

const REPORT = '/repo/docs/tasks/task-a.html';
const NOTE = 'The spec now names the executions table.';

describe('what the owner writes on a halt, as the agent gets it (M8.4·3)', () => {
  describe.each([
    ['refine', buildRefinementPrompt, '/refine-report'],
    ['implement', buildImplementationPrompt, '/implement-report'],
    ['review', buildReviewPrompt, '/review-report'],
    ['rework', buildReworkPrompt, '/address-report-review'],
  ] as const)('the %s prompt', (_phase, build, command) => {
    it('is the slash command and the report path when the retry had no note', () => {
      expect(build(REPORT)).toBe(`${command} ${REPORT}`);
      expect(build(REPORT, undefined)).toBe(`${command} ${REPORT}`);
      // A note of spaces is no note.
      expect(build(REPORT, '   ')).toBe(`${command} ${REPORT}`);
      expect(build(REPORT, '')).toBe(`${command} ${REPORT}`);
    });

    it('ends with the note, marked as the operator’s, when the retry had one', () => {
      expect(build(REPORT, `  ${NOTE}\n`)).toBe(
        `${command} ${REPORT}\n\n${OPERATOR_NOTE_LABEL} ${NOTE}`,
      );
      // The slash command stays the first line: that is what a CLI reads the skill from.
      expect(build(REPORT, NOTE).split('\n')[0]).toBe(`${command} ${REPORT}`);
    });
  });

  it('marks the note in words that say whose it is', () => {
    expect(OPERATOR_NOTE_LABEL).toBe('Note from the operator, who is retrying this phase:');
    expect(withOperatorNote('p', 'n')).toBe(`p\n\n${OPERATOR_NOTE_LABEL} n`);
  });

  describe('the message a continued refine session gets', () => {
    it('lists each question with its answer and says where the answers are', () => {
      expect(
        buildClarificationMessage(
          ['Which table holds the run records?', 'May I add a column?'],
          ['The executions table.', 'Yes, one column.'],
        ),
      ).toBe(
        [
          'The owner answered your questions. The answers are also written into the report, in its Clarification section.',
          '',
          '1. Which table holds the run records?',
          '   Answer: The executions table.',
          '2. May I add a column?',
          '   Answer: Yes, one column.',
          '',
          'Go on with the refinement, using these answers.',
        ].join('\n'),
      );
    });

    it('gives an answer alone when the halt listed no question for it', () => {
      const message = buildClarificationMessage([], ['Use SQLite.']);
      expect(message).toContain('\n\n1. Use SQLite.\n\n');
      expect(message).not.toContain('Answer:');
    });
  });
});
