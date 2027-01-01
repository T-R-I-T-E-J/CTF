import type { EntryPass, GateAccess } from '@nexus/contracts';

/** Knows who may play now, and which passes are too old. Every event is closed until it is set. */
export class Access {
  #startedAt: number;
  #events = new Map<string, GateAccess>();
  /** The second in which somebody last lost access to an event. */
  #closedAt = new Map<string, number>();
  #revokedAt = new Map<string, number>();

  constructor(startedAt: Date) {
    this.#startedAt = secondOf(startedAt);
  }

  /**
   * Setting the same access again changes nothing, so it can be repeated at any time. The first closing after a start
   * counts too, because the event may have been open before.
   */
  set(eventId: string, access: GateAccess): void {
    const before = this.#events.get(eventId);
    const losesAccess = !access.open &&
      (!before || before.open || before.alwaysTeams.some((teamId) => !access.alwaysTeams.includes(teamId)));
    if (losesAccess) this.#closedAt.set(eventId, secondOf(new Date()));
    this.#events.set(eventId, access);
  }

  allows({ eventId, teamId }: { eventId: string; teamId: string }): boolean {
    const access = this.#events.get(eventId);
    return access !== undefined && (access.open || access.alwaysTeams.includes(teamId));
  }

  /** Makes every pass that the player holds now useless. */
  revoke(userId: string): void {
    this.#revokedAt.set(userId, secondOf(new Date()));
  }

  /**
   * Whether the pass was made before the start, the closing of its event or the revoking of its player. Pass times are
   * whole seconds, so a pass from the same second counts as older.
   */
  isStale({ eventId, userId, iat }: EntryPass): boolean {
    return iat <= Math.max(this.#startedAt, this.#closedAt.get(eventId) ?? 0, this.#revokedAt.get(userId) ?? 0);
  }
}

function secondOf(time: Date): number {
  return Math.floor(time.getTime() / 1000);
}
