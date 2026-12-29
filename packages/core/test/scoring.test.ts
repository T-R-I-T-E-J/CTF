import { describe, expect, it } from 'vitest';
import { rankTeams, ratingToPoints, scoreSolve } from '@nexus/core';

const fields = ['finding', 'knowledge', 'steps', 'obstacles', 'tooling'] as const;

// Spreads a total over the five questions, at most 3 each.
function rating(total: number) {
  const [finding, knowledge, steps, obstacles, tooling] = [0, 3, 6, 9, 12].map((used) =>
    Math.min(3, Math.max(0, total - used)),
  ) as [number, number, number, number, number];
  return { finding, knowledge, steps, obstacles, tooling };
}

describe('ratingToPoints', () => {
  it.each([
    [0, 'Beginner', 100],
    [3, 'Beginner', 100],
    [4, 'Intermediate', 200],
    [7, 'Intermediate', 200],
    [8, 'Advanced', 350],
    [11, 'Advanced', 350],
    [12, 'Expert', 500],
    [15, 'Expert', 500],
  ] as const)('total %i is %s, %i points', (total, level, points) =>
    expect(ratingToPoints(rating(total))).toEqual({ total, level, points }));
  it.each(fields.flatMap((field) => [-1, 4, 1.5, NaN].map((value) => [field, value] as const)))(
    'rejects a rating outside 0 to 3: %s = %d',
    (field, value) => expect(() => ratingToPoints({ ...rating(5), [field]: value })).toThrow(RangeError),
  );
});

describe('scoreSolve', () => {
  it('costs 10% and 15%', () => expect(scoreSolve(200, [10, 15])).toEqual({ solve: 200, hints: [-20, -30] }));
  it('rounds hint costs down', () => expect(scoreSolve(350, [15]).hints).toEqual([-52]));
  it('rounds each hint down on its own', () =>
    expect(scoreSolve(350, [15, 15]).hints).toEqual([-52, -52]));
  it('costs nothing without hints', () => expect(scoreSolve(100, [])).toEqual({ solve: 100, hints: [] }));
  // toEqual tells 0 and -0 apart.
  it('gives a free hint a cost of 0, not -0', () => expect(scoreSolve(100, [0]).hints).toEqual([0]));
});

const at = (minute: number) => new Date(Date.UTC(2026, 11, 29, 10, minute));
const team = (name: string, score: number, lastSolveAt: Date | null) => ({
  teamId: `id-${name}`,
  name,
  score,
  lastSolveAt,
});
const placed = (rows: ReturnType<typeof team>[]) => rankTeams(rows).map((r) => [r.name, r.rank]);

describe('rankTeams', () => {
  it('orders by score, high first', () =>
    expect(placed([team('a', 100, at(1)), team('b', 300, at(9))])).toEqual([
      ['b', 1],
      ['a', 2],
    ]));
  it('breaks ties by the earlier last solve', () =>
    expect(placed([team('a', 200, at(9)), team('b', 200, at(1))])).toEqual([
      ['b', 1],
      ['a', 2],
    ]));
  it('shares a rank on equal score and time, then skips', () =>
    expect(placed([team('c', 100, at(2)), team('b', 200, at(1)), team('a', 200, at(1))])).toEqual([
      ['a', 1],
      ['b', 1],
      ['c', 3],
    ]));
  it('puts teams without solves last, by name', () =>
    expect(
      placed([team('zed', 0, null), team('amy', 0, null), team('low', 100, at(30)), team('net', 0, at(5))]),
    ).toEqual([
      ['low', 1],
      ['net', 2],
      ['amy', 3],
      ['zed', 3],
    ]));
  it('keeps the row and leaves the input unchanged', () => {
    const rows = [team('a', 100, at(1)), team('b', 300, at(2))];
    const copy = structuredClone(rows);
    expect(rankTeams(rows)[0]).toEqual({ ...copy[1], rank: 1 });
    expect(rows).toEqual(copy);
  });
  it('accepts an empty board', () => expect(rankTeams([])).toEqual([]));
});
