import { describe, it, expect } from 'vitest';
import {
  evaluateConfidenceScore,
  evaluateReviewConfidence,
  DEFAULT_CONFIDENCE_THRESHOLD,
} from '../src/orchestrator/evaluator.js';
import type { ReviewPhaseResult } from '../src/orchestrator/types.js';
import type { ReviewHistory } from '../src/catalog/types.js';

describe('Confidence Threshold Evaluator (M3.3·1)', () => {
  describe('Constants and Defaults', () => {
    it('defines default confidence threshold as 90', () => {
      expect(DEFAULT_CONFIDENCE_THRESHOLD).toBe(90);
    });
  });

  describe('Promotion Routing (Score >= 90)', () => {
    it('routes boundary score of 90 to QA with promotion action', () => {
      const res = evaluateConfidenceScore(90);
      expect(res.action).toBe('promote');
      expect(res.routing).toBe('QA');
      expect(res.targetStatus).toBe('QA');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(90);
      expect(res.threshold).toBe(90);
      expect(res.haltReason).toBeUndefined();
      expect(res.message).toContain('meets or exceeds threshold');
    });

    it('routes score of 95 to QA with promotion action', () => {
      const res = evaluateConfidenceScore(95);
      expect(res.action).toBe('promote');
      expect(res.routing).toBe('QA');
      expect(res.targetStatus).toBe('QA');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(95);
    });

    it('routes upper bound score of 100 to QA with promotion action', () => {
      const res = evaluateConfidenceScore(100);
      expect(res.action).toBe('promote');
      expect(res.routing).toBe('QA');
      expect(res.targetStatus).toBe('QA');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(100);
    });
  });

  describe('Rework Routing (Score < 90 and Score >= 0)', () => {
    it('routes fractional boundary score of 89.9 to rework', () => {
      const res = evaluateConfidenceScore(89.9);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.targetStatus).toBe('In progress');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(89.9);
      expect(res.threshold).toBe(90);
      expect(res.haltReason).toBeUndefined();
      expect(res.message).toContain('below threshold');
    });

    it('routes integer boundary score of 89 to rework', () => {
      const res = evaluateConfidenceScore(89);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.targetStatus).toBe('In progress');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(89);
    });

    it('routes mid-range score of 75 to rework', () => {
      const res = evaluateConfidenceScore(75);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.targetStatus).toBe('In progress');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(75);
    });

    it('routes lower bound score of 0 to rework', () => {
      const res = evaluateConfidenceScore(0);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.targetStatus).toBe('In progress');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(0);
    });
  });

  describe('Invalid Score Detection (haltReason = INVALID_CONFIDENCE_SCORE)', () => {
    it('halts on NaN', () => {
      const res = evaluateConfidenceScore(NaN);
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
      expect(res.score).toBeNull();
      expect(res.message).toContain('Invalid confidence score');
    });

    it('halts on negative score', () => {
      const res = evaluateConfidenceScore(-1);
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });

    it('halts on score exceeding 100', () => {
      const res = evaluateConfidenceScore(101);
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });

    it('halts on Infinity and -Infinity', () => {
      const posInf = evaluateConfidenceScore(Infinity);
      expect(posInf.action).toBe('halt');
      expect(posInf.haltReason).toBe('INVALID_CONFIDENCE_SCORE');

      const negInf = evaluateConfidenceScore(-Infinity);
      expect(negInf.action).toBe('halt');
      expect(negInf.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });

    it('halts on string types', () => {
      const res = evaluateConfidenceScore('90');
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });

    it('halts on boolean types', () => {
      const res = evaluateConfidenceScore(true);
      expect(res.action).toBe('halt');
      expect(res.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });

    it('halts on object or array types', () => {
      const resObj = evaluateConfidenceScore({ confidence: 95 });
      expect(resObj.action).toBe('halt');
      expect(resObj.haltReason).toBe('INVALID_CONFIDENCE_SCORE');

      const resArr = evaluateConfidenceScore([95]);
      expect(resArr.action).toBe('halt');
      expect(resArr.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });
  });

  describe('Missing Score Detection (haltReason = MISSING_CONFIDENCE_SCORE)', () => {
    it('halts on undefined', () => {
      const res = evaluateConfidenceScore(undefined);
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('MISSING_CONFIDENCE_SCORE');
      expect(res.score).toBeNull();
      expect(res.message).toBe('Review confidence score is missing.');
    });

    it('halts on null', () => {
      const res = evaluateConfidenceScore(null);
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('MISSING_CONFIDENCE_SCORE');
      expect(res.score).toBeNull();
    });

    it('halts on empty string', () => {
      const res = evaluateConfidenceScore('');
      expect(res.action).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('MISSING_CONFIDENCE_SCORE');
    });
  });

  describe('Custom Threshold Support', () => {
    it('adheres to custom lower threshold (e.g. 85)', () => {
      const options = { threshold: 85 };

      const pass = evaluateConfidenceScore(85, options);
      expect(pass.action).toBe('promote');
      expect(pass.routing).toBe('QA');
      expect(pass.threshold).toBe(85);

      const fail = evaluateConfidenceScore(84.9, options);
      expect(fail.action).toBe('rework');
      expect(fail.routing).toBe('rework');
      expect(fail.threshold).toBe(85);
    });

    it('adheres to custom higher threshold (e.g. 95)', () => {
      const options = { threshold: 95 };

      const fail = evaluateConfidenceScore(94, options);
      expect(fail.action).toBe('rework');
      expect(fail.routing).toBe('rework');
      expect(fail.threshold).toBe(95);

      const pass = evaluateConfidenceScore(95, options);
      expect(pass.action).toBe('promote');
      expect(pass.routing).toBe('QA');
      expect(pass.threshold).toBe(95);
    });
  });

  describe('Review Source Evaluation (evaluateReviewConfidence)', () => {
    it('evaluates review history object with passing score', () => {
      const history: Partial<ReviewHistory> = {
        latestConfidence: 92,
        latestVerdict: 'Promoted to QA',
      };
      const res = evaluateReviewConfidence(history);
      expect(res.action).toBe('promote');
      expect(res.routing).toBe('QA');
      expect(res.score).toBe(92);
    });

    it('evaluates review history object with failing score', () => {
      const history: Partial<ReviewHistory> = {
        latestConfidence: 80,
        latestVerdict: 'Changes requested',
      };
      const res = evaluateReviewConfidence(history);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.score).toBe(80);
    });

    it('evaluates review phase result with passing score', () => {
      const result: Partial<ReviewPhaseResult> = {
        success: true,
        confidence: 100,
        taskStatus: 'QA',
      };
      const res = evaluateReviewConfidence(result);
      expect(res.action).toBe('promote');
      expect(res.routing).toBe('QA');
      expect(res.score).toBe(100);
    });

    it('evaluates review phase result with rework score', () => {
      const result: Partial<ReviewPhaseResult> = {
        success: true,
        confidence: 65,
        taskStatus: 'In progress',
      };
      const res = evaluateReviewConfidence(result);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.score).toBe(65);
    });

    it('halts with MISSING_CONFIDENCE_SCORE when review source has null or undefined confidence', () => {
      const history: Partial<ReviewHistory> = {
        latestConfidence: undefined,
      };
      const res = evaluateReviewConfidence(history);
      expect(res.action).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('MISSING_CONFIDENCE_SCORE');

      const runtimeNull = evaluateReviewConfidence({
        latestConfidence: null as unknown as undefined,
      });
      expect(runtimeNull.action).toBe('halt');
      expect(runtimeNull.shouldHalt).toBe(true);
      expect(runtimeNull.haltReason).toBe('MISSING_CONFIDENCE_SCORE');
    });

    it('halts with MISSING_CONFIDENCE_SCORE when source is null or undefined', () => {
      expect(evaluateReviewConfidence(null).haltReason).toBe('MISSING_CONFIDENCE_SCORE');
      expect(evaluateReviewConfidence(undefined).haltReason).toBe('MISSING_CONFIDENCE_SCORE');
      expect(evaluateReviewConfidence({}).haltReason).toBe('MISSING_CONFIDENCE_SCORE');
    });
  });
});
