import { describe, expect, it } from 'vitest';
import {
  decide, isMeasureCopy, judge, measureCopyId, median, memoryWithoutCache, parseHighest, parseOptions, percentile,
  refusal, summarise, tooLittle, verdict, within, type Facts,
} from '../measure-stats.ts';

const MB = 1024 * 1024;

describe('median', () => {
  it('takes the middle of an odd count, in any order', () => expect(median([9, 1, 5])).toBe(5));
  it('takes the mean of the two middle values of an even count', () => expect(median([4, 1, 3, 2])).toBe(2.5));
  it('compares numbers and not text', () => expect(median([100, 9, 20])).toBe(20));
  it('leaves the list as it was', () => {
    const values = [2, 1];
    median(values);
    expect(values).toEqual([2, 1]);
  });
  it('refuses an empty list', () => expect(() => median([])).toThrow());
});

describe('percentile', () => {
  const oneToHundred = Array.from({ length: 100 }, (_, i) => 100 - i);
  it('gives the smallest value that covers the share asked for', () => {
    expect(percentile(oneToHundred, 95)).toBe(95);
    expect(percentile([1, 2, 3, 4], 95)).toBe(4);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([7], 95)).toBe(7);
  });
  it('refuses an empty list', () => expect(() => percentile([], 95)).toThrow());
});

describe('summarise', () => {
  it('gives count, median, 95th percentile and highest', () => {
    expect(summarise([3, 1, 2])).toEqual({ count: 3, median: 2, p95: 3, highest: 3 });
  });
});

describe('memory without file cache', () => {
  it('takes the file cache off the usage', () => {
    expect(memoryWithoutCache({ usage: 100 * MB, stats: { file: 30 * MB, shmem: 0 } })).toBe(70 * MB);
  });
  it('keeps files in memory-only folders, which cannot be dropped, although Linux counts them as file cache', () => {
    expect(memoryWithoutCache({ usage: 100 * MB, stats: { file: 30 * MB, shmem: 10 * MB } })).toBe(80 * MB);
  });
  it('refuses figures without a memory breakdown, so that cache is never counted by mistake', () => {
    expect(() => memoryWithoutCache({ usage: 100 * MB, stats: {} })).toThrow();
    expect(() => memoryWithoutCache({})).toThrow();
  });
});

describe('decision', () => {
  it.each([
    [70, 1_000, 'keep'],
    [300, 15_000, 'keep'],
    [300.1, 1_000, 'reduce'],
    [384, 1_000, 'reduce'],
    [384.1, 1_000, 'revisit'],
    [70, 15_001, 'revisit'],
    [350, 16_000, 'revisit'],
  ])('%s MB and a wake of %s ms: %s', (mb, wake, outcome) => {
    expect(decide(mb, wake).outcome).toBe(outcome);
  });
});

describe('refusal', () => {
  it('refuses when less is available than every copy at its limit', () => {
    expect(refusal(5, 1_919 * MB, false)).toMatch(/1920 MB.*1919 MB.*--force/);
  });
  it('accepts exactly enough', () => expect(refusal(5, 1_920 * MB, false)).toBeUndefined());
  it('accepts too little with --force', () => expect(refusal(5, 100 * MB, true)).toBeUndefined());
});

describe('options', () => {
  it('measures 5 copies and stops below 300 MB unless told otherwise', () => {
    expect(parseOptions([])).toEqual({ copies: 5, force: false, stopBelow: 300 });
  });
  it('lets the safety stop be raised, to try it out', () => {
    expect(parseOptions(['--stop-below', '900']).stopBelow).toBe(900);
  });
  it.each([['299'], ['0'], ['soon']])('never lets the safety stop be lowered: --stop-below %s', (value) => {
    expect(() => parseOptions([`--stop-below=${value}`])).toThrow();
  });
  it('reads the number and --force', () => {
    expect(parseOptions(['--copies', '15', '--force'])).toMatchObject({ copies: 15, force: true });
  });
  it.each([['0'], ['-1'], ['2.5'], ['many'], ['101']])('refuses --copies %s', (value) => {
    expect(() => parseOptions([`--copies=${value}`])).toThrow();
  });
  it('refuses unknown options, so that a typing mistake does not measure something else', () => {
    expect(() => parseOptions(['--copy', '30'])).toThrow();
  });
});

describe('the highest values of a container', () => {
  it('reads the peak and the counts', () => {
    expect(parseHighest('104857600\n', 'low 0\nhigh 0\nmax 3\noom 1\noom_kill 2\n'))
      .toEqual({ peak: 104857600, limitHits: 3, killed: 2 });
  });
  it.each([[undefined, undefined], ['', ''], ['none', 'nonsense']])('never turns %j and %j into zero', (peak, events) => {
    expect(parseHighest(peak, events)).toEqual({ peak: undefined, limitHits: undefined, killed: undefined });
  });
  it('keeps the counts when the kernel gives no peak', () => {
    expect(parseHighest(undefined, 'max 0\noom_kill 0')).toEqual({ peak: undefined, limitHits: 0, killed: 0 });
  });
});

describe('within the limit', () => {
  const fine = { peak: 100 * MB, limitHits: 0, killed: 0 };
  it('says yes only when it is known', () => expect(within([fine], 50 * MB)).toBe('yes'));
  it.each([
    ['a process was stopped', [{ ...fine, killed: 1 }], 0],
    ['the peak is above the limit', [{ ...fine, peak: 385 * MB }], 0],
    ['a sample is above the limit', [fine], 385 * MB],
  ])('says NO when %s', (_, highest, sampled) => expect(within(highest, sampled)).toBe('NO'));
  it.each([['peak'], ['killed']])('says not known without the %s', (key) => {
    expect(within([{ ...fine, [key]: undefined }], 0)).toBe('not known');
  });
});

describe('judging a run', () => {
  const highest = { peak: 100 * MB, limitHits: 0, killed: 0 };
  const good: Facts = {
    failedCopies: 0, solversFailed: 0, requestErrors: 0, signIns: 24, signInsFailed: 0, copyAfterSignIns: 'ready',
    highest: [highest, highest], highestSampled: 100 * MB, rate: 5,
  };
  it('has nothing against a clean run', () => expect(judge(good)).toEqual([]));
  it('accepts a kernel that gives no peak', () => {
    expect(judge({ ...good, highest: [{ ...highest, peak: undefined }] })).toEqual([]);
  });
  it('accepts exactly 90% of the request rate', () => expect(judge({ ...good, rate: 4.5 })).toEqual([]));
  it.each<[string, Partial<Facts>, RegExp]>([
    ['a failed copy', { failedCopies: 1 }, /not ready/],
    ['a failed solver', { solversFailed: 1 }, /solver/],
    ['a failed request', { requestErrors: 2 }, /2 requests failed/],
    ['a failed sign-in', { signInsFailed: 1 }, /1 of 24 sign-ins failed/],
    ['a copy not ready after the sign-ins', { copyAfterSignIns: 'failed' }, /after the sign-ins/],
    ['a copy of unknown state', { copyAfterSignIns: undefined }, /after the sign-ins/],
    ['a process stopped for memory', { highest: [{ ...highest, killed: 1 }] }, /stopped for lack of memory/],
    ['a peak above the limit', { highest: [{ ...highest, peak: 385 * MB }] }, /over its limit/],
    ['a sample above the limit', { highestSampled: 385 * MB }, /over its limit/],
    ['an unreadable stop count', { highest: [{ ...highest, killed: undefined }] }, /could not be read/],
    ['an unreadable limit count', { highest: [{ ...highest, limitHits: undefined }] }, /could not be read/],
    ['too few requests a second', { rate: 4.49 }, /4\.49 requests a second/],
  ])('gives a reason for %s', (_, change, reason) => {
    expect(judge({ ...good, ...change })).toEqual([expect.stringMatching(reason)]);
  });
});

describe('verdict', () => {
  it('decides when there is no reason against it', () => {
    expect(verdict([], 57, 900)).toEqual({ line: expect.stringMatching(/^Decision: Keep 30/), exitCode: 0 });
  });
  it('gives no decision, and fails, when there is one', () => {
    expect(verdict(['1 solver failed', '2 requests failed'], 57, 900))
      .toEqual({ line: 'No decision: 1 solver failed; 2 requests failed', exitCode: 1 });
  });
  it('gives no decision when the safety stop ended the run', () => {
    const stopped = tooLittle(299 * MB, 300)!;
    expect(stopped).toMatch(/only 299 MB .* below 300 MB/);
    expect(verdict([stopped])).toEqual({ line: `No decision: ${stopped}`, exitCode: 1 });
  });
  it('does not stop at exactly the threshold', () => expect(tooLittle(300 * MB, 300)).toBeUndefined());
  it('gives no decision without the figures, even with no reason', () => expect(verdict([]).exitCode).toBe(1));
});

describe('the copies of the measuring tool', () => {
  it('recognises its own, whatever the number', () => {
    for (const number of [0, 4, 30, 99, 12_345_678]) expect(isMeasureCopy(measureCopyId(number))).toBe(true);
  });
  it.each([
    ['6c0c7f3e-52a4-4b0e-8d0e-3f0f5a1b9c27'],
    ['00000001-0001-4000-8000-2f4e7a1d9b36'],
    ['00000001-0003-4000-8000-2f4e7a1d9b37'],
    ['x00000001-0003-4000-8000-2f4e7a1d9b36'],
    [''],
  ])('leaves other copies alone: %j', (copyId) => expect(isMeasureCopy(copyId)).toBe(false));
});
