import type { Faults } from './faults.ts';

/** A copy with more data than this is stopped, before it can fill the disk of all teams. */
const MAX_DATA_BYTES = 200 * 1024 * 1024;

/** What the check needs from the copy manager. */
export interface MeasuredCopies {
  /** Every copy that has data. */
  withData(): Promise<string[]>;
  /** The size of the data of each copy, in bytes. Leaves out the copies that could not be measured. */
  dataSizes(): Promise<Map<string, number>>;
  /** Whether the copy is being built, started, stopped, reset or deleted right now. */
  isChanging(copyId: string): boolean;
  /**
   * Stops the copy if it runs, after all work that already waits for it. Calls `confirm` right before, while nothing
   * else can happen to the copy, tells it whether the copy still exists, and does nothing when it returns false.
   */
  stopFull(copyId: string, confirm: (exists: boolean) => boolean): Promise<void>;
}

/**
 * Remembers which copies hold too much data, and which could not be measured. After a restart of the controller, the
 * first check finds them again.
 */
export class FullCopies {
  #copies: MeasuredCopies;
  #faults: Faults;
  /** From the measurement on, so before the stop. The value tells whether the fault was reported. */
  #full = new Map<string, boolean>();
  /** Copies without a size, already reported. They stay in here until they are measured or deleted. */
  #unmeasured = new Set<string>();
  /** Whether the latest measuring failed. */
  #isOutage = false;
  #measuring = false;
  /** Copies whose data was removed since the measuring began, so that their sizes may be those of the old data. */
  #emptied = new Set<string>();
  /** The stop that each copy waits for. One that is no longer in here was asked for because of data now removed. */
  #stops = new Map<string, symbol>();

  constructor(copies: MeasuredCopies, faults: Faults) {
    this.#copies = copies;
    this.#faults = faults;
  }

  has(copyId: string): boolean {
    return this.#full.has(copyId);
  }

  /** The data of the copy no longer exists. */
  emptied(copyId: string): void {
    this.#full.delete(copyId);
    this.#stops.delete(copyId);
    if (this.#measuring) this.#emptied.add(copyId);
  }

  /** The copy no longer exists. One that is made later with the same ID is another copy. */
  deleted(copyId: string): void {
    this.#unmeasured.delete(copyId);
  }

  /**
   * Marks and stops every copy that holds too much, all at the same time, and waits for that. Fails when the measuring
   * or a stop failed. Another call meanwhile leaves out the copies that still wait for their stop, and does nothing at
   * all while the sizes are being measured.
   */
  async check(): Promise<void> {
    if (this.#measuring) return;
    const results = await Promise.allSettled(await this.#measureAndStop());
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /**
   * Measures, and asks for every stop before `#measuring` ends, so that no removal of data goes unnoticed. Returns the
   * measuring, which may have failed, and the stops.
   */
  async #measureAndStop(): Promise<Promise<void>[]> {
    this.#measuring = true;
    const measured = this.#measure();
    await measured.catch(() => {}); // the caller learns of it
    // With those marked before, because their stop may have failed. A failed measuring changes nothing about them.
    const stops = [...this.#full.keys()].map((copyId) => this.#stop(copyId));
    this.#measuring = false;
    this.#emptied.clear();
    return [measured, ...stops];
  }

  /** Marks the copies that hold too much, and reports what could not be measured: once for each outage and each copy. */
  async #measure(): Promise<void> {
    let withData: string[];
    let sizes: Map<string, number>;
    try {
      withData = await this.#copies.withData(); // first, so that a copy made during the measuring is not missed in it
      sizes = await this.#copies.dataSizes();
    } catch (error) {
      if (!this.#isOutage) this.#faults.add('size_unknown', null);
      this.#isOutage = true;
      throw error;
    }
    this.#isOutage = false;
    for (const [copyId, bytes] of sizes) {
      if (this.#emptied.has(copyId)) continue;
      this.#unmeasured.delete(copyId);
      if (bytes > MAX_DATA_BYTES && !this.#full.has(copyId)) this.#full.set(copyId, false);
    }
    for (const copyId of withData) {
      // Data that has gone, or is going right now, has no size either.
      const isExplained = sizes.has(copyId) || this.#emptied.has(copyId) || this.#copies.isChanging(copyId);
      if (isExplained || this.#unmeasured.has(copyId)) continue;
      this.#unmeasured.add(copyId);
      this.#faults.add('size_unknown', copyId);
    }
  }

  async #stop(copyId: string): Promise<void> {
    if (this.#stops.has(copyId)) return;
    const stop = Symbol(copyId);
    this.#stops.set(copyId, stop);
    try {
      await this.#copies.stopFull(copyId, (exists) => this.#confirm(copyId, stop, exists));
    } finally {
      if (this.#stops.get(copyId) === stop) this.#stops.delete(copyId);
    }
  }

  #confirm(copyId: string, stop: symbol, exists: boolean): boolean {
    // The mark went with the data. If there is one again, it is about the new data, which has a stop of its own.
    if (this.#stops.get(copyId) !== stop) return false;
    if (!exists) {
      this.#full.delete(copyId); // data without a container is never used again: the next build removes it
      return false;
    }
    if (!this.#full.get(copyId)) this.#faults.add('copy_full', copyId);
    this.#full.set(copyId, true);
    return true;
  }
}
