import type { Database as SqliteDatabase } from 'better-sqlite3';
import { SkillStore } from '../skills.js';
import type { CreateSkillInput, SkillRecord } from '../types.js';
import {
  ADDRESS_REPORT_REVIEW_BODY,
  ADDRESS_REPORT_REVIEW_DESCRIPTION,
} from './skillTexts/addressReportReview.js';
import {
  IMPLEMENT_REPORT_BODY,
  IMPLEMENT_REPORT_DESCRIPTION,
} from './skillTexts/implementReport.js';
import { REFINE_REPORT_BODY, REFINE_REPORT_DESCRIPTION } from './skillTexts/refineReport.js';
import { REVIEW_REPORT_BODY, REVIEW_REPORT_DESCRIPTION } from './skillTexts/reviewReport.js';

/** The four phase skills, in phase order: refine, implement, review, rework. */
export const DEFAULT_SKILL_SEEDS: CreateSkillInput[] = [
  {
    key: 'refine-report',
    name: 'refine-report',
    description: REFINE_REPORT_DESCRIPTION,
    body: REFINE_REPORT_BODY,
    isBuiltin: true,
  },
  {
    key: 'implement-report',
    name: 'implement-report',
    description: IMPLEMENT_REPORT_DESCRIPTION,
    body: IMPLEMENT_REPORT_BODY,
    isBuiltin: true,
  },
  {
    key: 'review-report',
    name: 'review-report',
    description: REVIEW_REPORT_DESCRIPTION,
    body: REVIEW_REPORT_BODY,
    isBuiltin: true,
  },
  {
    key: 'address-report-review',
    name: 'address-report-review',
    description: ADDRESS_REPORT_REVIEW_DESCRIPTION,
    body: ADDRESS_REPORT_REVIEW_BODY,
    isBuiltin: true,
  },
];

export function seedDefaultSkills(storeOrDb: SkillStore | SqliteDatabase): SkillRecord[] {
  const store = storeOrDb instanceof SkillStore ? storeOrDb : new SkillStore(storeOrDb);
  // Seeded once by key: a built-in the owner edited keeps its edit, whatever the seed says now.
  return DEFAULT_SKILL_SEEDS.map((seed) => store.getSkill(seed.key) ?? store.createSkill(seed));
}
