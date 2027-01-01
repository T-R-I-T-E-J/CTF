import { createHash, createHmac } from 'node:crypto';
import { lstat, mkdir, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  copyStatusSchema, type CopySettings, type CopyState, type CopyStatus, type LabHealth,
} from '@nexus/contracts';
import { ControllerError, CopyDocker, type CopyContainer, type StartStep } from './docker.ts';
import { Faults, StartPauses, watchGate } from './faults.ts';
import { FullCopies } from './full.ts';
import type { GateClient } from './gate.ts';
import { HealthCheck } from './health.ts';
import { Places } from './places.ts';
import { KeyedQueue, Slots } from './queue.ts';

const STARTS_AT_ONCE = 4;
const HEALTH_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 2_000;
const PROBE_PAUSE_MS = 100;
/** Without a gateway nobody knows which copies are in use, so none is put to sleep by itself. */
const NO_GATE = { state: () => Promise.reject(new ControllerError('gate_unreachable')) };

/** Lower case only: the same ID in capitals would name a second copy. */
export const copyIdSchema = copyStatusSchema.shape.copyId.lowercase();

/**
 * What the support agent proves itself with inside a copy. Derived, so that nothing has to be stored, and each copy
 * has its own.
 */
export const agentKey = (token: string, copyId: string): string =>
  createHmac('sha256', token).update(`agent:${copyId}`).digest('hex');

export interface CopyManagerOptions {
  /** The controller's token, from which the agent keys are derived. */
  token: string;
  /** Where the nexus-sockets volume is mounted here. */
  socketsDir: string;
  healthTimeoutMs?: number;
  docker?: Pick<CopyDocker, keyof CopyDocker>;
  /** Knows when each copy was last used. */
  gate?: Pick<GateClient, 'state'>;
  now?: () => number;
}

/** 'down' means that nothing listens; 'unhealthy' that something does, but gave no good answer in time. */
type Health = 'healthy' | 'unhealthy' | 'down';

/** Creates, wakes, resets and removes team copies. Docker holds all lasting state, so a restart loses nothing. */
export class CopyManager {
  readonly places: Places;
  #socketsDir: string;
  #token: string;
  #healthTimeoutMs: number;
  #docker: Pick<CopyDocker, keyof CopyDocker>;
  #queue = new KeyedQueue();
  #starts = new Slots(STARTS_AT_ONCE);
  /** What copies are becoming right now, which Docker cannot tell. */
  #changing = new Map<string, CopyState>();
  #now: () => number;
  #faults: Faults;
  #pauses = new StartPauses();
  #full: FullCopies;
  #health: HealthCheck;

  constructor({
    token, socketsDir, healthTimeoutMs = HEALTH_TIMEOUT_MS, docker = new CopyDocker(), gate = NO_GATE, now = Date.now,
  }: CopyManagerOptions) {
    this.#socketsDir = socketsDir;
    this.#token = token;
    this.#healthTimeoutMs = healthTimeoutMs;
    this.#docker = docker;
    this.#now = now;
    this.#faults = new Faults(now);
    const watchedGate = watchGate(gate, this.#faults);
    const copies = {
      running: async () => (await docker.list()).filter((container) => container.running),
      isBusy: (copyId: string) => this.#queue.count(copyId) > 0,
      sleepIf: this.#sleepIf.bind(this),
    };
    this.places = new Places({ copies, gate: watchedGate, now });
    this.#full = new FullCopies(
      {
        withData: () => docker.withData(),
        dataSizes: () => docker.dataSizes(),
        isChanging: (copyId) => this.#changing.has(copyId),
        stopFull: this.#stopFull.bind(this),
      },
      this.#faults,
    );
    this.#health = new HealthCheck({
      survey: this.#survey.bind(this),
      gate: watchedGate,
      own: () => ({ maxCopies: this.places.maxCopies, faults: this.#faults.recent() }),
    });
  }

  /** What went wrong lately, for the bots to add to. */
  get faults(): Faults {
    return this.#faults;
  }

  /**
   * Makes the copy ready: creates, wakes or repairs it, or replaces it when its image, switches, seed or flag versions
   * changed. A full copy is refused until a reset, and one that cannot start for a while after each failure.
   */
  async ensure(settings: CopySettings): Promise<CopyStatus> {
    const { copyId } = settings;
    const refuseFull = () => {
      if (this.#full.has(copyId)) throw new ControllerError('copy_full');
    };
    refuseFull();
    return this.#inOrder(copyId, async () => {
      refuseFull(); // measured while this entry waited, whose work would only delay the stop
      const state = await this.#makeReady(settings);
      if (state === 'ready') {
        this.places.entered(copyId);
        this.#pauses.ready(copyId);
      }
      return state;
    });
  }

  async #makeReady(settings: CopySettings): Promise<CopyState> {
    const { container, volume } = await this.#docker.find(settings.copyId);
    const wanted = hashSettings(settings);
    // Data without its container is left over from an unfinished reset or removal, so it is not used again.
    const complete = container?.settings === wanted && volume?.settings === wanted;
    // Without numbers of its own, the copy is from an older version of the controller.
    if (!complete || !container.users || container.users !== volume.users) return this.#build(settings, 'creating');
    if (container.running && (await this.#staysHealthy(container))) return 'ready';
    return this.#start('creating', settings.copyId, async () => {
      if (container.running) await atStep('start', this.#docker.kill(container));
      return this.#boot(container, settings);
    });
  }

  /**
   * Builds the copy again from the start, with new data. Does not wait for a pause after failed starts. Ends it when the
   * copy becomes ready, and otherwise counts as one more failed start.
   */
  reset(settings: CopySettings): Promise<CopyStatus> {
    return this.#inOrder(settings.copyId, async () => {
      const state = await this.#build(settings, 'resetting');
      if (state === 'ready') this.#pauses.ready(settings.copyId);
      return state;
    });
  }

  /** Stops the copy and keeps its data. A crashed copy stays failed. */
  sleep(copyId: string): Promise<CopyStatus> {
    return this.#inOrder(copyId, async () => {
      const { container } = await this.#docker.find(copyId);
      if (!container) throw new ControllerError('not_found');
      if (container.running) await this.#while('asleep', copyId, () => this.#docker.stop(container));
      const { container: stopped } = await this.#docker.find(copyId);
      return stopped?.asleep ? 'asleep' : 'failed';
    });
  }

  /** For the places: see SharedCopies. */
  async #sleepIf(copyId: string, isIdle: (startedAt: Date | undefined) => Promise<boolean>): Promise<boolean> {
    if (this.#queue.count(copyId) > 0) return false;
    return this.#queue.run(copyId, async () => {
      const { container } = await this.#docker.find(copyId);
      if (!container?.running || !(await isIdle(container.startedAt))) return false;
      // Somebody has asked for the copy meanwhile, most likely its team.
      if (this.#queue.count(copyId) > 1) return false;
      await this.#while('asleep', copyId, () => this.#docker.stop(container));
      return true;
    });
  }

  /** Stops every copy with too much data, which then stays stopped until a reset. Reports data that is not measured. */
  checkSizes(): Promise<void> {
    return this.#full.check();
  }

  /** For the size check: see MeasuredCopies. */
  #stopFull(copyId: string, confirm: (exists: boolean) => boolean): Promise<void> {
    return this.#queue.run(copyId, async () => {
      const { container } = await this.#docker.find(copyId);
      if (!confirm(container !== undefined)) return;
      if (container?.running) await this.#while('asleep', copyId, () => this.#docker.stop(container));
    });
  }

  /** Removes the copy with its data. Succeeds when there is nothing left to remove. */
  remove(copyId: string): Promise<CopyStatus> {
    return this.#inOrder(copyId, async () => {
      await this.#while('deleted', copyId, () => this.#destroyAndRelease(copyId));
      this.#pauses.ready(copyId);
      this.#full.deleted(copyId);
      return 'deleted';
    });
  }

  async list(): Promise<CopyStatus[]> {
    // Read before and after, because a change may end while Docker is being asked.
    const changing = new Map(this.#changing);
    const containers = await this.#docker.list();
    const memory = new Map<string, number | null>();
    const [states] = await Promise.all([
      Promise.all(containers.map(async (container) => [container.copyId, await this.#stateOf(container)] as const)),
      Promise.all(containers.map(async (container) => {
        if (container.running) memory.set(container.copyId, await this.#docker.memory(container));
      })),
      this.places.refresh(),
    ]);
    return [...new Map([...states, ...changing, ...this.#changing])].map(([copyId, state]) => ({
      copyId,
      state,
      lastActiveAt: this.places.lastActiveAt(copyId),
      memoryBytes: state === 'asleep' ? null : (memory.get(copyId) ?? null),
    }));
  }

  health(): Promise<LabHealth> {
    return this.#health.read();
  }

  async #survey(): Promise<Pick<LabHealth, 'running' | 'orphans'>> {
    const isBusy = ({ copyId }: { copyId: string }) => this.#queue.count(copyId) > 0;
    // Before and after, because a removal may end while Docker is being asked.
    const busy = new Set(this.#queue.keys());
    const { running, loose } = await this.#docker.survey();
    const orphans = loose.filter((volume) => !busy.has(volume.copyId) && !isBusy(volume));
    return { running, orphans: orphans.map(({ name }) => name) };
  }

  async #inOrder(copyId: string, task: () => Promise<CopyState>): Promise<CopyStatus> {
    copyIdSchema.parse(copyId); // it becomes part of a path
    // Only the list measures activity and memory.
    return { copyId, state: await this.#queue.run(copyId, task), lastActiveAt: null, memoryBytes: null };
  }

  async #while<T>(state: CopyState, copyId: string, task: () => Promise<T>): Promise<T> {
    this.#changing.set(copyId, state);
    try {
      return await task();
    } finally {
      this.#changing.delete(copyId);
    }
  }

  /**
   * Holds a place from before the wait for a start until the end. Fails before anything is changed when none is free,
   * or during the pause after a failed start, which only a reset ignores.
   */
  async #start(state: CopyState, copyId: string, task: () => Promise<CopyState>): Promise<CopyState> {
    const retryAfter = state === 'resetting' ? 0 : this.#pauses.secondsLeft(copyId, this.#now());
    if (retryAfter > 0) throw new ControllerError('start_paused', { retryAfter });
    await atStep('claim', this.places.claim(copyId));
    let result: CopyState = 'failed';
    try {
      result = await this.#while(state, copyId, () => this.#starts.run(task));
      return result;
    } finally {
      if (result === 'failed') {
        this.#pauses.failed(copyId, this.#now());
        this.#faults.add('copy_failed', copyId);
      }
      this.places.release(copyId);
    }
  }

  /** Replaces whatever exists of the copy, including its data. */
  async #build(settings: CopySettings, state: CopyState): Promise<CopyState> {
    const { copyId, image } = settings;
    const checkedImage = await this.#docker.requireImage(image); // before anything is removed
    const hash = hashSettings(settings);
    return this.#start(state, copyId, async () => {
      const users = await atStep('claim', this.#docker.claimUsers(copyId));
      await atStep('volume', this.#destroy(copyId));
      try {
        await atStep('volume', this.#docker.createVolume(copyId, hash, users));
        await this.#makeFolder(copyId);
        const container = await atStep('container', this.#docker.createContainer(copyId, checkedImage, hash, users));
        const result = await this.#boot(container, settings);
        if (result === 'failed') await this.#destroyAndRelease(copyId);
        return result;
      } catch (error) {
        // New data is worthless after a failed start. The first error matters more than one from cleaning up.
        await this.#destroyAndRelease(copyId).catch(() => {});
        throw error;
      }
    });
  }

  /** Starts a stopped container and waits until it is healthy. Otherwise stops it and keeps its data. */
  async #boot(container: CopyContainer, { switches, seed, flags }: CopySettings): Promise<CopyState> {
    // Not the time of day, which can jump, above all in a virtual machine.
    const deadline = performance.now() + this.#healthTimeoutMs;
    // Now that the container carries the numbers, make sure that they are still claimed, and by nobody else.
    const users = await atStep('claim', this.#docker.claimUsers(container.copyId));
    if (users !== container.users) throw new ControllerError('conflict', { step: 'claim' });
    try {
      await this.#makeFolder(container.copyId);
      const agent_key = agentKey(this.#token, container.copyId);
      const input = JSON.stringify({ switches, seed, flags, first_user: users, agent_key });
      await atStep('start', this.#docker.start(container, input));
      if (await atStep('health', this.#becomesHealthy(container, deadline))) return 'ready';
    } catch (error) {
      await this.#docker.kill(container).catch(() => {});
      throw error;
    }
    await atStep('health', this.#docker.kill(container));
    return 'failed';
  }

  /** Removes the container first: from then on, ensure() no longer uses the data. */
  async #destroy(copyId: string): Promise<void> {
    await this.#docker.removeBot(copyId); // it reads the old data
    const { container, volume } = await this.#docker.find(copyId);
    if (container) await this.#docker.removeContainer(container);
    if (volume) await this.#docker.removeVolume(volume);
    this.#full.emptied(copyId);
    await rm(this.#folderOf(copyId), { recursive: true, force: true });
  }

  async #destroyAndRelease(copyId: string): Promise<void> {
    await this.#destroy(copyId);
    await this.#docker.releaseUsers(copyId);
  }

  #folderOf(copyId: string): string {
    return join(this.#socketsDir, copyId);
  }

  async #makeFolder(copyId: string): Promise<void> {
    await mkdir(this.#folderOf(copyId), { recursive: true, mode: 0o755 });
  }

  async #stateOf(container: CopyContainer): Promise<CopyState> {
    if (container.running) return (await this.#probe(container.copyId)) === 'healthy' ? 'ready' : 'failed';
    return container.asleep ? 'asleep' : 'failed';
  }

  async #becomesHealthy(container: CopyContainer, deadline: number): Promise<boolean> {
    while (performance.now() < deadline) {
      if ((await this.#probe(container.copyId, deadline - performance.now())) === 'healthy') return true;
      if (!(await this.#docker.isRunning(container))) return false;
      await sleep(PROBE_PAUSE_MS);
    }
    return false;
  }

  /** Is patient with a busy copy, but not with one where nothing listens: that one waits for settings. */
  async #staysHealthy(container: CopyContainer): Promise<boolean> {
    if ((await this.#probe(container.copyId)) === 'down') return false;
    return this.#becomesHealthy(container, performance.now() + this.#healthTimeoutMs);
  }

  async #probe(copyId: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<Health> {
    const socketPath = join(this.#folderOf(copyId), 'web.sock');
    const isSocket = await lstat(socketPath).then((file) => file.isSocket(), () => false);
    if (!isSocket) return 'down';
    // The copy may be hacked, so every way in which this can end is covered, and one timer limits them all.
    return new Promise((resolve) => {
      const probe = request({ socketPath, path: '/healthz', agent: false });
      const finish = (health: Health) => {
        clearTimeout(timer);
        probe.destroy(); // the body is not needed
        resolve(health);
      };
      const timer = setTimeout(finish, Math.min(timeoutMs, PROBE_TIMEOUT_MS), 'unhealthy');
      probe.on('response', ({ statusCode }) => finish(statusCode === 200 ? 'healthy' : 'unhealthy'));
      probe.on('upgrade', (_response, socket) => {
        socket.destroy(); // no longer belongs to the request
        finish('unhealthy');
      });
      probe.on('error', ({ code }: NodeJS.ErrnoException) => finish(code === 'ECONNREFUSED' ? 'down' : 'unhealthy'));
      probe.on('close', () => finish('unhealthy'));
      probe.end();
    });
  }
}

/** Says where a start failed. A place that is not free is no failure. */
async function atStep<T>(step: StartStep, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof ControllerError) || error.code === 'no_places') throw error;
    throw new ControllerError(error.code, { dockerStatus: error.dockerStatus, step });
  }
}

/**
 * Identifies what a copy was built from. The result is visible in Docker, so it leaves out the flags. Their versions
 * are not secret, and a changed one means a changed flag.
 */
function hashSettings({ image, switches, seed, flagVersions }: CopySettings): string {
  const inOrder = (codes: Record<string, unknown>) => Object.entries(codes).sort(([a], [b]) => (a < b ? -1 : 1));
  const parts = [image, inOrder(switches), seed, inOrder(flagVersions)];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
