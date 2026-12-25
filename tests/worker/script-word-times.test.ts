import { describe, expect, it } from 'vitest';
import { scriptWordTimes } from '../../packages/cli/src/worker/speech.js';

const heard = (text: string) =>
  text.split(' ').map((word, index) => ({
    text: word,
    range: { startUs: index * 400_000, endUs: index * 400_000 + 300_000 },
  }));

describe('scriptWordTimes', () => {
  it('keeps the approved words and the measured times', () => {
    const words = scriptWordTimes(
      'Ask Claude Code, Codex, or Cursor.',
      heard('ask Claude code, code X or cursor.'),
      3_000_000,
    )!;
    expect(words.map((word) => word.text)).toEqual([
      'Ask',
      'Claude',
      'Code,',
      'Codex,',
      'or',
      'Cursor.',
    ]);
    // The misheard name takes the time between its neighbours.
    expect(words[3]!.range).toEqual({ startUs: 1_100_000, endUs: 2_000_000 });
    expect(words[5]!.range).toEqual({ startUs: 2_400_000, endUs: 2_700_000 });
  });

  it('spreads words that were written as digits', () => {
    const words = scriptWordTimes(
      'It is three hundred pictures',
      heard('it is 300 pictures'),
      2_000_000,
    )!;
    expect(words).toHaveLength(5);
    expect(words[2]!.range.startUs).toBe(700_000);
    expect(words[3]!.range.endUs).toBe(1_200_000);
  });

  it('fills words missed at either end', () => {
    const words = scriptWordTimes(
      'Oh this one works fine',
      heard('uh this one works five'),
      2_000_000,
    )!;
    expect(words[0]!.range).toEqual({ startUs: 0, endUs: 400_000 });
    expect(words[4]!.range).toEqual({ startUs: 1_500_000, endUs: 1_900_000 });
  });

  it('refuses times when too little was recognised', () => {
    expect(scriptWordTimes('One two three four', heard('one but not those'), 2_000_000)).toBeNull();
    expect(scriptWordTimes('One two', [], 2_000_000)).toBeNull();
  });
});
