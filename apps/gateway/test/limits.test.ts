import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimit, Slots } from '../src/limits.ts';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance'] });
});
afterEach(() => {
  vi.useRealTimers();
});
const count = (limit: RateLimit, key: string, tries: number) =>
  Array.from({ length: tries }, () => limit.take(key)).filter((wait) => wait === 0).length;

describe('RateLimit', () => {
  it('allows a burst, then the steady rate, separately for each key', () => {
    const limit = new RateLimit({ perSecond: 20, burst: 60 });
    expect(count(limit, 'a', 100)).toBe(60);
    expect(count(limit, 'b', 100)).toBe(60);
    vi.advanceTimersByTime(1_000);
    expect(count(limit, 'a', 100)).toBe(20);
    vi.advanceTimersByTime(60_000);
    expect(count(limit, 'a', 100)).toBe(60);
  });

  it('says how many seconds to wait', () => {
    const limit = new RateLimit({ perSecond: 0.25, burst: 1 });
    expect(limit.take('a')).toBe(0);
    expect(limit.take('a')).toBe(4);
    vi.advanceTimersByTime(3_000);
    expect(limit.take('a')).toBe(1);
  });

  it('keeps a limited number of keys and forgets those that are full again', () => {
    const limit = new RateLimit({ perSecond: 1, burst: 1, maxKeys: 2 });
    expect([limit.take('a'), limit.take('b'), limit.take('c')]).toEqual([0, 0, 1]);
    vi.advanceTimersByTime(1_000);
    expect(limit.take('c')).toBe(0);
  });
});

describe('Slots', () => {
  it('counts what is in use for each key', () => {
    const slots = new Slots(2);
    expect([slots.take('a'), slots.take('a'), slots.take('a'), slots.take('b')]).toEqual([true, true, false, true]);
    slots.release('a');
    expect([slots.take('a'), slots.take('a')]).toEqual([true, false]);
  });
});
