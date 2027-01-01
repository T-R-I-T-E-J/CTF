import { setTimeout as sleep } from 'node:timers/promises';
import type { EventAccess } from '@nexus/contracts';
import { ControllerError } from './docker.ts';
import type { GateClient } from './gate.ts';
import { Slots } from './queue.ts';

const MINUTE_MS = 60_000;
/** Only after this may a copy lose its place to another team. */
const MIN_IDLE_MINUTES = 10;
/** For a list, which is better a little out of date than late. */
const REFRESH_LIMIT_MS = 1_000;

export type PlaceRules = Pick<EventAccess, 'maxCopies' | 'idleSleepMinutes'>;

export interface RunningCopy {
  copyId: string;
  lastActiveAt: Date;
  /** The controller is working on the copy now. It holds a place, and is never put to sleep. */
  busy: boolean;
}

/** All copies idle too long, and if a place is still needed, the one idle longest. The longest idle come first. */
export function chooseToSleep(running: RunningCopy[], now: Date, rules: PlaceRules, needPlace: boolean): string[] {
  const candidates = running.filter(({ busy }) => !busy).sort((a, b) => a.lastActiveAt.getTime() - b.lastActiveAt.getTime());
  const idleFor = (minutes: number) =>
    candidates.filter(({ lastActiveAt }) => now.getTime() - lastActiveAt.getTime() >= minutes * MINUTE_MS);
  const chosen = idleFor(rules.idleSleepMinutes);
  if (needPlace && running.length - chosen.length >= rules.maxCopies) {
    const next = idleFor(MIN_IDLE_MINUTES).find((copy) => !chosen.includes(copy));
    if (next) chosen.push(next);
  }
  return chosen.map(({ copyId }) => copyId);
}

/** What the places need from the copy manager. */
export interface SharedCopies {
  /** Every copy whose container runs, healthy or not, with the time of its latest start. */
  running(): Promise<{ copyId: string; startedAt: Date | undefined }[]>;
  /** Whether something is being done with the copy, or waits to be done. */
  isBusy(copyId: string): boolean;
  /**
   * Puts the copy to sleep if it is not busy and `isIdle` agrees right before the stop. Returns whether it did.
   * Must never wait for other work on the copy, because that work may be waiting for a place.
   */
  sleepIf(copyId: string, isIdle: (startedAt: Date | undefined) => Promise<boolean>): Promise<boolean>;
}

export interface PlacesOptions {
  copies: SharedCopies;
  gate: Pick<GateClient, 'state'>;
  now?: () => number;
}

/**
 * Shares the places of the server between the copies, and puts idle copies to sleep.
 *
 * Locks: work on a copy holds the lock of that copy and may then wait for `#deciding`. A holder of `#deciding` never
 * waits for the lock of another copy: it only takes one that is free. So the two cannot block each other.
 */
export class Places {
  #copies: SharedCopies;
  #gate: Pick<GateClient, 'state'>;
  #now: () => number;
  #controllerStart: number;
  #rules: PlaceRules = { maxCopies: 30, idleSleepMinutes: 30 };
  /** One claim at a time. */
  #deciding = new Slots(1);
  /** Copies being created, started or reset, which Docker may not show as running yet. */
  #held = new Set<string>();
  /** The latest activity ever seen of each copy, because the gateway forgets it when it starts again. */
  #lastActive = new Map<string, number>();
  /** The start of the gateway that answered last. */
  #gateBoot: string | undefined;
  /** Whether the gateway has failed to answer since the controller started, and never answered yet. */
  #gateMissed = false;
  /** When the controller last found that activity may be lost. No copy counts as idle since before then. */
  #activityLostAt = 0;
  /** When each copy was last made ready for its team, whose first request comes a moment later. */
  #entered = new Map<string, number>();
  #timerRuns = false;
  /** The stop that the timer is busy with. */
  #timerStop: Promise<boolean> | undefined;

  constructor({ copies, gate, now = Date.now }: PlacesOptions) {
    this.#copies = copies;
    this.#gate = gate;
    this.#now = now;
    this.#controllerStart = now();
  }

  get maxCopies(): number {
    return this.#rules.maxCopies;
  }

  /** A lower limit stops nobody: it applies as places come free. */
  setRules({ maxCopies, idleSleepMinutes }: PlaceRules): void {
    this.#rules = { maxCopies, idleSleepMinutes };
  }

  /**
   * Reserves a place until release(), and puts another copy to sleep for it if needed. A copy that runs keeps its own.
   * Call it only while holding the lock of the copy.
   */
  claim(copyId: string): Promise<void> {
    return this.#deciding.run(async () => {
      if (!(await this.#findPlace(copyId))) throw new ControllerError('no_places');
      this.#held.add(copyId);
    });
  }

  /** Ends the reservation. A copy that runs by now still has its place. */
  release(copyId: string): void {
    this.#held.delete(copyId);
  }

  /** The copy is ready for a team that is about to use it. */
  entered(copyId: string): void {
    this.#entered.set(copyId, this.#now());
  }

  /** The latest activity that the gateway saw. */
  lastActiveAt(copyId: string): string | null {
    const time = this.#lastActive.get(copyId);
    return time === undefined ? null : new Date(time).toISOString();
  }

  /** Asks the gateway for the latest activity, but does not wait long and never fails. */
  async refresh(): Promise<void> {
    await Promise.race([this.#askGate().catch(() => {}), sleep(REFRESH_LIMIT_MS, undefined, { ref: false })]);
  }

  /** Puts every copy to sleep that was idle too long. Does nothing while an earlier call still runs. */
  async run(): Promise<void> {
    if (this.#timerRuns) return;
    this.#timerRuns = true;
    try {
      await this.#sleepIdle();
    } finally {
      this.#timerRuns = false;
    }
  }

  async #sleepIdle(): Promise<void> {
    await this.#askGate();
    const running = this.#describe(await this.#taken());
    let failure: unknown;
    for (const copyId of chooseToSleep(running, new Date(this.#now()), this.#rules, false)) {
      try {
        this.#timerStop = this.#sleepIfIdle(copyId, false);
        await this.#timerStop;
      } catch (error) {
        if (isUnreachable(error)) throw error;
        failure ??= error; // one copy that cannot be stopped must not keep the others awake
      } finally {
        this.#timerStop = undefined;
      }
    }
    if (failure) throw failure;
  }

  /** Whether the copy can have a place. Puts at most one other copy to sleep, and only if that frees the place. */
  async #findPlace(copyId: string): Promise<boolean> {
    /** Copies that turned out to be in use, or could not be stopped. */
    const spared = new Set<string>();
    let slept = false;
    for (;;) {
      const taken = await this.#taken();
      if (taken.has(copyId) || taken.size < this.#rules.maxCopies) return true;
      if (slept) return false;
      if (this.#timerStop) {
        await this.#timerStop.catch(() => {}); // a place may come free without another stop
        continue;
      }
      const answered = await this.#askGate().then(() => true, () => false);
      if (this.#timerStop) continue; // begun while the gateway was asked
      if (!answered) return false;
      // After the limit was lowered, one stop would not be enough.
      if (taken.size > this.#rules.maxCopies) return false;
      const running = this.#describe(taken).map((copy) => (spared.has(copy.copyId) ? { ...copy, busy: true } : copy));
      const [longest] = chooseToSleep(running, new Date(this.#now()), this.#rules, true);
      if (longest === undefined) return false;
      spared.add(longest);
      try {
        slept = await this.#sleepIfIdle(longest, true);
      } catch (error) {
        if (isUnreachable(error)) return false;
        // The next copy may be easier to stop.
      }
    }
  }

  #sleepIfIdle(copyId: string, forOther: boolean): Promise<boolean> {
    return this.#copies.sleepIf(copyId, async (startedAt) => {
      await this.#askGate();
      const { idleSleepMinutes } = this.#rules;
      const minutes = forOther ? Math.min(idleSleepMinutes, MIN_IDLE_MINUTES) : idleSleepMinutes;
      return this.#now() - this.#idleSince(copyId, startedAt) >= minutes * MINUTE_MS;
    });
  }

  /** Every copy that holds a place, once, with its latest start. */
  async #taken(): Promise<Map<string, Date | undefined>> {
    // Read before and after, because a start may end while Docker is being asked.
    const before = [...this.#held];
    const running = await this.#copies.running();
    const taken = new Map<string, Date | undefined>([...before, ...this.#held].map((copyId) => [copyId, undefined]));
    for (const { copyId, startedAt } of running) taken.set(copyId, startedAt);
    return taken;
  }

  #describe(taken: Map<string, Date | undefined>): RunningCopy[] {
    return [...taken].map(([copyId, startedAt]) => ({
      copyId,
      lastActiveAt: new Date(this.#idleSince(copyId, startedAt)),
      busy: this.#held.has(copyId) || this.#copies.isBusy(copyId),
    }));
  }

  #idleSince(copyId: string, startedAt: Date | undefined): number {
    return Math.max(
      this.#lastActive.get(copyId) ?? this.#controllerStart,
      startedAt?.getTime() ?? 0,
      this.#entered.get(copyId) ?? 0,
      this.#activityLostAt,
    );
  }

  async #askGate(): Promise<void> {
    const { boot, lastActive } = await this.#gate.state().catch((error: unknown) => {
      this.#gateMissed ||= this.#gateBoot === undefined;
      throw error;
    });
    // A gateway that has started again knows nothing from before, and the controller may have missed the end of it.
    // One that was only out of reach has kept all activity, so its answer is complete.
    if (this.#gateBoot === undefined ? this.#gateMissed : boot !== this.#gateBoot) this.#activityLostAt = this.#now();
    this.#gateBoot = boot;
    for (const [copyId, at] of Object.entries(lastActive)) {
      this.#lastActive.set(copyId, Math.max(this.#lastActive.get(copyId) ?? 0, Date.parse(at)));
    }
  }
}

function isUnreachable(error: unknown): boolean {
  return error instanceof ControllerError && error.code === 'gate_unreachable';
}
