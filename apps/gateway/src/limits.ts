const ACTIVE_MS = 10_000;

export interface Rate {
  perSecond: number;
  burst: number;
}

/** Every limit of the gateway. "Player" means all sessions of one user together. */
export const DEFAULT_LIMITS = {
  team: { perSecond: 20, burst: 60 } as Rate,
  /** Only while a teammate is active: below the team's, so that one player leaves something for the others. */
  player: { perSecond: 15, burst: 45 } as Rate,
  /**
   * For each network address. A good pass is always accepted. High enough for a room of 60 people who share one address
   * and all fail first; passes cannot be guessed, so that is safe.
   */
  failedEntry: { perSecond: 2, burst: 100 } as Rate,
  copyAtOnce: 32,
  playerAtOnce: 12,
  requestBytes: 2 * 1024 * 1024,
  responseBytes: 10 * 1024 * 1024,
  /** The longest time without progress: waiting for a copy's headers, or between two pieces of a body. */
  stallMs: 10_000,
  /** The longest time for a forwarded request in all, however busy it is. */
  totalMs: 60_000,
  /** How long a browser may take to send its headers, and its whole request. */
  requestHeadersMs: 10_000,
  requestMs: 60_000,
};
export type Limits = typeof DEFAULT_LIMITS;

/** Allows each key a burst, refilled at a steady rate. */
export class RateLimit {
  #perSecond: number;
  #burst: number;
  #maxKeys: number;
  #used = new Map<string, { amount: number; at: number }>();

  constructor({ perSecond, burst, maxKeys = 10_000 }: Rate & { maxKeys?: number }) {
    this.#perSecond = perSecond;
    this.#burst = burst;
    this.#maxKeys = maxKeys;
  }

  /** Returns 0 when allowed, otherwise the whole seconds to wait. */
  take(key: string): number {
    const now = performance.now();
    if (!this.#used.has(key) && !this.#makeRoom(now)) return 1;
    const amount = this.#usedBy(key, now);
    if (amount + 1 > this.#burst) return Math.ceil((amount + 1 - this.#burst) / this.#perSecond);
    this.#used.set(key, { amount: amount + 1, at: now });
    return 0;
  }

  /** Counts something that is allowed in any case. */
  record(key: string): void {
    const now = performance.now();
    if (!this.#used.has(key) && !this.#makeRoom(now)) return;
    this.#used.set(key, { amount: Math.min(this.#burst, this.#usedBy(key, now) + 1), at: now });
  }

  #usedBy(key: string, now: number): number {
    const { amount, at } = this.#used.get(key) ?? { amount: 0, at: now };
    return Math.max(0, amount - ((now - at) / 1000) * this.#perSecond);
  }

  #makeRoom(now: number): boolean {
    if (this.#used.size < this.#maxKeys) return true;
    for (const key of this.#used.keys()) {
      if (this.#usedBy(key, now) === 0) this.#used.delete(key);
    }
    return this.#used.size < this.#maxKeys;
  }
}

/** Knows which teams have more than one active player. */
export class TeamActivity {
  #lastSeen = new Map<string, Map<string, number>>();

  /** Notes a request, and returns whether a teammate made one within the last 10 seconds. */
  note(teamId: string, userId: string): boolean {
    const now = performance.now();
    const players = this.#lastSeen.get(teamId) ?? new Map<string, number>();
    this.#lastSeen.set(teamId, players.set(userId, now));
    for (const [player, at] of players) if (now - at >= ACTIVE_MS) players.delete(player);
    return players.size > 1;
  }
}

/** Limits how many things each key does at the same time. */
export class Slots {
  #max: number;
  #used = new Map<string, number>();

  constructor(max: number) {
    this.#max = max;
  }

  take(key: string): boolean {
    const used = this.#used.get(key) ?? 0;
    if (used >= this.#max) return false;
    this.#used.set(key, used + 1);
    return true;
  }

  release(key: string): void {
    const used = this.#used.get(key)! - 1;
    if (used > 0) this.#used.set(key, used);
    else this.#used.delete(key);
  }
}
