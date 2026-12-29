type Rating = { finding: number; knowledge: number; steps: number; obstacles: number; tooling: number };

const LEVELS = [
  { max: 3, level: 'Beginner', points: 100 },
  { max: 7, level: 'Intermediate', points: 200 },
  { max: 11, level: 'Advanced', points: 350 },
  { max: 15, level: 'Expert', points: 500 },
];

export function ratingToPoints({ finding, knowledge, steps, obstacles, tooling }: Rating): {
  total: number;
  level: string;
  points: number;
} {
  const scores = [finding, knowledge, steps, obstacles, tooling];
  if (!scores.every((score) => Number.isInteger(score) && score >= 0 && score <= 3)) {
    throw new RangeError('each rating must be a whole number from 0 to 3');
  }
  const total = scores.reduce((sum, score) => sum + score, 0);
  const { level, points } = LEVELS.find(({ max }) => total <= max)!;
  return { total, level, points };
}

export function scoreSolve(points: number, hintPercents: number[]): { solve: number; hints: number[] } {
  // Subtracting from 0, not negating, so that a free hint costs 0 and not -0.
  const hints = hintPercents.map((percent) => 0 - Math.floor((points * percent) / 100));
  return { solve: points, hints };
}

type TeamScore = { teamId: string; name: string; score: number; lastSolveAt: Date | null };

export function rankTeams<T extends TeamScore>(rows: T[]): (T & { rank: number })[] {
  const sorted = rows.toSorted((a, b) => compare(a, b) || a.name.localeCompare(b.name, 'en'));
  let rank = 0;
  return sorted.map((row, index) => {
    const previous = sorted[index - 1];
    if (!previous || compare(previous, row) !== 0) rank = index + 1;
    return { ...row, rank };
  });
}

// Score first, then the earlier last solve. No solve counts as later than any solve.
function compare(a: TeamScore, b: TeamScore): number {
  const time = (row: TeamScore) => row.lastSolveAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
  return b.score - a.score || time(a) - time(b);
}
