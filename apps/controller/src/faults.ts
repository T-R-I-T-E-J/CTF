import type { LabFault } from '@nexus/contracts';
import type { GateClient } from './gate.ts';

const PAUSES_SECONDS = [5, 10, 20, 40, 80, 160, 300];
const FAULTS_KEPT = 100;

/** A pause after each failed start of a copy, longer each time, so that a broken copy cannot keep others waiting. */
export class StartPauses {
  #failures = new Map<string, { count: number; at: number }>();

  failed(copyId: string, now: number): void {
    this.#failures.set(copyId, { count: (this.#failures.get(copyId)?.count ?? 0) + 1, at: now });
  }

  /** Forgets every failed start of the copy. */
  ready(copyId: string): void {
    this.#failures.delete(copyId);
  }

  /** Whole seconds until the copy may start again, or 0. */
  secondsLeft(copyId: string, now: number): number {
    const last = this.#failures.get(copyId);
    if (!last || now < last.at) return 0; // the clock was set back, so nobody knows how long to wait
    const pause = PAUSES_SECONDS[Math.min(last.count, PAUSES_SECONDS.length) - 1]!;
    return Math.max(0, Math.ceil(pause - (now - last.at) / 1_000));
  }
}

/** What went wrong lately, for the staff. */
export class Faults {
  #recent: LabFault[] = [];
  #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  add(kind: LabFault['kind'], copyId: string | null): void {
    this.#recent.push({ kind, copyId, at: new Date(this.#now()).toISOString() });
    if (this.#recent.length > FAULTS_KEPT) this.#recent.shift();
  }

  /** The last 100, the oldest first. */
  recent(): LabFault[] {
    return [...this.#recent];
  }
}

/**
 * The same gateway, but each time that it stops answering gives one fault, however often it is asked. The result of a
 * question says nothing new when that of a later question is already known.
 */
export function watchGate(gate: Pick<GateClient, 'state'>, faults: Faults): Pick<GateClient, 'state'> {
  let answers = true;
  let asked = 0;
  let newest = 0;
  const learn = (question: number, answered: boolean) => {
    if (question < newest) return;
    newest = question;
    if (answers && !answered) faults.add('gate_unreachable', null);
    answers = answered;
  };
  return {
    async state() {
      const question = ++asked;
      try {
        const state = await gate.state();
        learn(question, true);
        return state;
      } catch (error) {
        learn(question, false);
        throw error;
      }
    },
  };
}
