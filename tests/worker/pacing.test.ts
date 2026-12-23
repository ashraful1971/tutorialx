import { expect, it } from 'vitest';
import { settledTempo, spokenWords, wordWeight } from '../../packages/cli/src/worker/pacing.js';

it('counts numbers as they are spoken', () => {
  expect(spokenWords('At 35,000 feet - now.')).toBe(6);
  expect(wordWeight('35,000')).toBeGreaterThan(wordWeight('planes'));
  expect(wordWeight('end.')).toBeGreaterThan(wordWeight('ends'));
});

it('slows only rushed takes, and never far enough to be heard', () => {
  const text = 'one two three four five six seven eight nine ten eleven twelve';
  expect(settledTempo(text, 4)).toBe(1);
  expect(settledTempo(text, 6)).toBe(1);
  expect(settledTempo(text, 3.6)).toBe(0.9);
  expect(settledTempo(text, 2)).toBe(0.84);
  expect(settledTempo('Hello there', 0.2)).toBe(1);
});
