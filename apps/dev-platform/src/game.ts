// THROWAWAY: replaced by apps/platform in Phase 1
import { timingSafeEqual } from 'node:crypto';
import { fingerprint, normaliseFlag, rankTeams, scoreSolve } from '@nexus/core';
import type { Challenge, DevEvent, Team } from './event.ts';

const ATTEMPTS = 10;
const ATTEMPTS_WINDOW_MS = 60_000;
const MAX_ALERTS = 100;

export type Submission =
  | { result: 'correct'; title: string; points: number }
  | { result: 'already_solved'; title: string }
  | { result: 'wrong' }
  | { result: 'wrong_shape' }
  | { result: 'too_many'; retryAfter: number };

/** For the organiser only. */
export interface Alert {
  kind: 'other_team_flag';
  at: Date;
  team: string;
  owner: string;
  title: string;
}

interface Expected {
  team: Team;
  challenge: Challenge;
  fingerprint: Buffer;
}

/** Solves, points and alerts, in memory. Every method is synchronous, so two submissions can never interleave. */
export class Game {
  /** The newest last. */
  readonly alerts: Alert[] = [];
  #teams: Team[];
  #now: () => number;
  #expected: Expected[];
  #attempts = new Map<Team, number[]>();
  #solves = new Map<Team, Map<string, { at: number; points: number }>>();

  constructor({ teams, challenges, settingsFor }: DevEvent, now: () => number) {
    this.#teams = teams;
    this.#now = now;
    this.#expected = teams.flatMap((team) => {
      const { flags } = settingsFor(team);
      return challenges.map((challenge) => ({ team, challenge, fingerprint: fingerprint(flags[challenge.code]!) }));
    });
    for (const team of teams) {
      this.#attempts.set(team, []);
      this.#solves.set(team, new Map());
    }
  }

  submit(team: Team, text: string): Submission {
    const now = this.#now();
    const attempts = this.#attempts.get(team)!.filter((at) => at > now - ATTEMPTS_WINDOW_MS);
    this.#attempts.set(team, attempts);
    if (attempts.length >= ATTEMPTS) {
      return { result: 'too_many', retryAfter: Math.ceil((attempts[0]! + ATTEMPTS_WINDOW_MS - now) / 1000) };
    }
    attempts.push(now);

    const flag = normaliseFlag(text);
    if (flag === null) return { result: 'wrong_shape' };
    const match = this.#find(fingerprint(flag));
    if (!match) return { result: 'wrong' };
    const { title, code, points } = match.challenge;
    if (match.team !== team) {
      this.alerts.push({ kind: 'other_team_flag', at: new Date(now), team: team.name, owner: match.team.name, title });
      if (this.alerts.length > MAX_ALERTS) this.alerts.shift();
      return { result: 'wrong' }; // the player learns nothing
    }
    const solves = this.#solves.get(team)!;
    if (solves.has(code)) return { result: 'already_solved', title };
    const { solve } = scoreSolve(points, []);
    solves.set(code, { at: now, points: solve });
    return { result: 'correct', title, points: solve };
  }

  hasSolved(team: Team, code: string): boolean {
    return this.#solves.get(team)!.has(code);
  }

  leaderboard() {
    return rankTeams(this.#teams.map((team) => {
      const solves = [...this.#solves.get(team)!.values()];
      return {
        teamId: team.teamId,
        slug: team.slug,
        name: team.name,
        score: solves.reduce((sum, { points }) => sum + points, 0),
        lastSolveAt: solves.length ? new Date(Math.max(...solves.map(({ at }) => at))) : null,
      };
    }));
  }

  /** Always compares with every flag, each in constant time. */
  #find(wanted: Buffer): Expected | undefined {
    let match: Expected | undefined;
    for (const expected of this.#expected) if (timingSafeEqual(expected.fingerprint, wanted)) match = expected;
    return match;
  }
}
