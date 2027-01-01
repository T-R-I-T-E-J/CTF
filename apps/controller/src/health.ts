import { freemem } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { LabHealth } from '@nexus/contracts';
import type { GateClient } from './gate.ts';

/** For Docker and the gateway each, which are asked at the same time. */
const LIMIT_MS = 3_000;

export interface HealthSources {
  /** Asks Docker. */
  survey(): Promise<Pick<LabHealth, 'running' | 'orphans'>>;
  gate: Pick<GateClient, 'state'>;
  /** What the controller knows by itself. */
  own(): Pick<LabHealth, 'maxCopies' | 'faults'>;
}

/** Tells the staff how the lab is. Answers within a few seconds and never fails, whatever Docker and the gateway do. */
export class HealthCheck {
  #sources: HealthSources;
  /** Docker's latest answer. */
  #known: Pick<LabHealth, 'running' | 'orphans'> = { running: 0, orphans: [] };

  constructor(sources: HealthSources) {
    this.#sources = sources;
  }

  async read(): Promise<LabHealth> {
    const { survey, gate, own } = this.#sources;
    const [dockerAnswers, gateBoot] = await Promise.all([
      inTime(survey()).then((answer) => Boolean(this.#known = answer), () => false),
      inTime(gate.state()).then(({ boot }) => boot, () => null),
    ]);
    return {
      status: dockerAnswers && gateBoot !== null ? 'ok' : 'degraded',
      gateBoot,
      ...this.#known,
      freeMemoryBytes: freemem(), // of the whole computer, also inside a container with a limit
      ...own(),
    };
  }
}

function inTime<T>(work: Promise<T>): Promise<T> {
  const limit = sleep(LIMIT_MS, undefined, { ref: false }).then(() => Promise.reject(new Error('too slow')));
  return Promise.race([work, limit]);
}
