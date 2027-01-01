// The calculations behind `npm run measure`. Nothing here needs Docker.
import { parseArgs } from 'node:util';

export const MB = 1024 * 1024;
export const LIMIT_MB = 384;
const COMFORTABLE_MB = 300;
const WAKE_LIMIT_MS = 15_000;
/** The safety stop. It may be raised to try it out, never lowered. */
const STOP_BELOW_MB = 300;
export const PER_SECOND = 5;
/** Below this share of the request rate aimed at, the run did not put the load on that it claims. */
const MIN_RATE_SHARE = 0.9;
/** The end of the ID of every copy of the measuring tool. */
const COPY_ID_END = '2f4e7a1d9b36';
const COPY_ID = new RegExp(`^\\d{8}-0003-4000-8000-${COPY_ID_END}$`);

export function median(values: number[]): number {
  const sorted = sort(values);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** The nearest-rank method: the smallest value that at least this share of all values does not exceed. */
export function percentile(values: number[], percent: number): number {
  const sorted = sort(values);
  return sorted[Math.max(0, Math.ceil((percent / 100) * sorted.length) - 1)]!;
}

function sort(values: number[]): number[] {
  if (values.length === 0) throw new Error('nothing was measured');
  return values.toSorted((a, b) => a - b);
}

export function summarise(values: number[]) {
  return {
    count: values.length,
    median: median(values),
    p95: percentile(values, 95),
    highest: percentile(values, 100),
  };
}

/** The part of Docker's memory statistics that is used here, all in bytes. */
export interface MemoryStats {
  usage?: number;
  stats?: { file?: number; shmem?: number };
}

/**
 * What a container needs: its usage without the file cache, which Linux drops when memory is short. Linux counts files
 * in memory-only folders such as /tmp as file cache too, but cannot drop them, so they stay in.
 */
export function memoryWithoutCache({ usage, stats }: MemoryStats): number {
  const { file, shmem } = stats ?? {};
  if (usage === undefined || file === undefined || shmem === undefined) {
    throw new Error('Docker gave no memory breakdown. This needs Linux with cgroup version 2.');
  }
  return usage - Math.max(0, file - shmem);
}

/** The table of the Phase 0 plan. */
export function decide(underUseMb: number, wakeSlowestMs: number) {
  if (underUseMb > LIMIT_MB || wakeSlowestMs > WAKE_LIMIT_MS) {
    return { outcome: 'revisit', text: 'Revisit the design before Phase 1' } as const;
  }
  if (underUseMb > COMFORTABLE_MB) return { outcome: 'reduce', text: 'Reduce the limit to 25, or trim processes' } as const;
  return { outcome: 'keep', text: 'Keep 30 copies' } as const;
}

/** Why the measurement must not start, or nothing when it may. */
export function refusal(copies: number, availableBytes: number, force: boolean): string | undefined {
  const needed = copies * LIMIT_MB;
  const available = Math.floor(availableBytes / MB);
  if (force || available >= needed) return undefined;
  return `Not started: ${copies} copies at their limit of ${LIMIT_MB} MB need ${needed} MB, and only ${available} MB ` +
    'is available. Measure fewer copies, or use --force if you know that they will need much less.';
}

export function parseOptions(args: string[]): { copies: number; force: boolean; stopBelow: number } {
  const { values } = parseArgs({
    args,
    options: {
      copies: { type: 'string', default: '5' },
      force: { type: 'boolean', default: false },
      'stop-below': { type: 'string', default: String(STOP_BELOW_MB) },
    },
  });
  const copies = Number(values.copies);
  if (!Number.isInteger(copies) || copies < 1 || copies > 100) throw new Error('--copies must be from 1 to 100');
  const stopBelow = Number(values['stop-below']);
  if (!Number.isInteger(stopBelow) || stopBelow < STOP_BELOW_MB) {
    throw new Error(`--stop-below must be ${STOP_BELOW_MB} or more`);
  }
  return { copies, force: values.force, stopBelow };
}

/** Why the run must stop now, or nothing while enough memory is available. */
export function tooLittle(availableBytes: number, stopBelowMb: number): string | undefined {
  if (availableBytes >= stopBelowMb * MB) return undefined;
  return `safety stop: only ${Math.floor(availableBytes / MB)} MB of memory was available, below ${stopBelowMb} MB`;
}

export const measureCopyId = (number: number) => `${String(number).padStart(8, '0')}-0003-4000-8000-${COPY_ID_END}`;

/** Whether the measuring tool made this copy, so that clean-up never removes anybody else's. */
export const isMeasureCopy = (copyId: string) => COPY_ID.test(copyId);

/** What a container's own counters say. Anything that could not be read is undefined, never zero. */
export interface Highest {
  /** The most memory it ever had, file cache included. Not every kernel gives it. */
  peak: number | undefined;
  limitHits: number | undefined;
  killed: number | undefined;
}

/** Reads the texts of memory.peak and memory.events. */
export function parseHighest(peak: string | undefined, events: string | undefined): Highest {
  const number = (text: string | undefined) => (/^\d+$/.test(text?.trim() ?? '') ? Number(text) : undefined);
  const count = (name: string) => number(new RegExp(`^${name} (\\d+)$`, 'm').exec(events ?? '')?.[1]);
  return { peak: number(peak), limitHits: count('max'), killed: count('oom_kill') };
}

const overLimit = (highest: Highest[], sampledBytes: number) =>
  sampledBytes > LIMIT_MB * MB || highest.some(({ peak }) => peak !== undefined && peak > LIMIT_MB * MB);

export function within(highest: Highest[], sampledBytes: number): 'yes' | 'NO' | 'not known' {
  if (overLimit(highest, sampledBytes) || highest.some(({ killed }) => (killed ?? 0) > 0)) return 'NO';
  return highest.some(({ peak, killed }) => peak === undefined || killed === undefined) ? 'not known' : 'yes';
}

/** What a finished run must show before its numbers may decide anything. */
export interface Facts {
  failedCopies: number;
  solversFailed: number;
  requestErrors: number;
  signIns: number;
  signInsFailed: number;
  copyAfterSignIns: string | undefined;
  highest: Highest[];
  highestSampled: number;
  /** Requests a second in the slowest copy. */
  rate: number;
}

/** Why the run does not allow a decision. Empty when it does. */
export function judge(facts: Facts): string[] {
  const { failedCopies, solversFailed, requestErrors, signIns, signInsFailed, highest, rate } = facts;
  const reasons: [boolean, string][] = [
    [failedCopies > 0, `${failedCopies} copies were not ready after use`],
    [solversFailed > 0, `${solversFailed} solver runs failed`],
    [requestErrors > 0, `${requestErrors} requests failed`],
    [signInsFailed > 0, `${signInsFailed} of ${signIns} sign-ins failed`],
    [facts.copyAfterSignIns !== 'ready', 'the copy was not ready after the sign-ins'],
    [highest.some(({ killed }) => (killed ?? 0) > 0), 'a process was stopped for lack of memory'],
    [overLimit(highest, facts.highestSampled), 'a copy went over its limit'],
    [highest.some((h) => h.killed === undefined || h.limitHits === undefined), 'the memory counts of a copy could not be read'],
    [rate < PER_SECOND * MIN_RATE_SHARE, `only ${rate.toFixed(2)} requests a second were reached, of ${PER_SECOND}`],
  ];
  return reasons.flatMap(([applies, reason]) => (applies ? [reason] : []));
}

/** The last line of a run and its exit code. Without both figures there is no decision either. */
export function verdict(reasons: string[], underUseMb?: number, wakeSlowestMs?: number) {
  if (reasons.length === 0 && underUseMb !== undefined && wakeSlowestMs !== undefined) {
    const line = `Decision: ${decide(underUseMb, wakeSlowestMs).text} (highest under use ${underUseMb.toFixed(0)} MB, ` +
      `slowest wake ${(wakeSlowestMs / 1000).toFixed(1)} s)`;
    return { line, exitCode: 0 };
  }
  return { line: `No decision: ${reasons.join('; ') || 'the figures are missing'}`, exitCode: 1 };
}
