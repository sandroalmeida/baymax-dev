import { describe, it, expect } from 'vitest';
import { VERSION } from '../src/index.js';

describe('Sanity test harness', () => {
  it('exports current daemon version', () => {
    expect(VERSION).toBe('0.1.0');
  });
});
