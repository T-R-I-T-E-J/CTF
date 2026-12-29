import { createHash } from 'node:crypto';
import { lstat, mkdir, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { copyStatusSchema, type CopySettings, type CopyState, type CopyStatus } from '@nexus/contracts';
import { ControllerError, CopyDocker, type CopyContainer } from './docker.ts';
import { KeyedQueue, Slots } from './queue.ts';

const STARTS_AT_ONCE = 4;
const HEALTH_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 2_000;
const PROBE_PAUSE_MS = 100;

/** Lower case only: the same ID in capitals would name a second copy. */
export const copyIdSchema = copyStatusSchema.shape.copyId.lowercase();

export interface CopyManagerOptions {
  /** Where the nexus-sockets volume is mounted here. */
  socketsDir: string;
  healthTimeoutMs?: number;
  docker?: Pick<CopyDocker, keyof CopyDocker>;
}

/** 'down' means that nothing listens; 'unhealthy' that something does, but gave no good answer in time. */
type Health = 'healthy' | 'unhealthy' | 'down';

/** Creates, wakes, resets and removes team copies. Docker holds all lasting state, so a restart loses nothing. */
export class CopyManager {
  #socketsDir: string;
  #healthTimeoutMs: number;
  #docker: Pick<CopyDocker, keyof CopyDocker>;
  #queue = new KeyedQueue();
  #starts = new Slots(STARTS_AT_ONCE);
  /** What copies are becoming right now, which Docker cannot tell. */
  #changing = new Map<string, CopyState>();

  constructor({ socketsDir, healthTimeoutMs = HEALTH_TIMEOUT_MS, docker = new CopyDocker() }: CopyManagerOptions) {
    this.#socketsDir = socketsDir;
    this.#healthTimeoutMs = healthTimeoutMs;
    this.#docker = docker;
  }

  /** Makes the copy ready: creates, wakes or repairs it, or replaces it when its image, switches or seed changed. */
  ensure(settings: CopySettings): Promise<CopyStatus> {
    return this.#inOrder(settings.copyId, async () => {
      const { container, volume } = await this.#docker.find(settings.copyId);
      const wanted = hashSettings(settings);
      // Data without its container is left over from an unfinished reset or removal, so it is not used again.
      const complete = container?.settings === wanted && volume?.settings === wanted;
      // Without numbers of its own, the copy is from an older version of the controller.
      if (!complete || !container.users || container.users !== volume.users) return this.#build(settings, 'creating');
      if (container.running && (await this.#staysHealthy(container))) return 'ready';
      return this.#start('creating', settings.copyId, async () => {
        if (container.running) await this.#docker.kill(container);
        return this.#boot(container, settings);
      });
    });
  }

  /** Builds the copy again from the start, with new data. */
  reset(settings: CopySettings): Promise<CopyStatus> {
    return this.#inOrder(settings.copyId, () => this.#build(settings, 'resetting'));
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

  /** Removes the copy with its data. Succeeds when there is nothing left to remove. */
  remove(copyId: string): Promise<CopyStatus> {
    return this.#inOrder(copyId, async () => {
      await this.#while('deleted', copyId, () => this.#destroyAndRelease(copyId));
      return 'deleted';
    });
  }

  async list(): Promise<CopyStatus[]> {
    // Read before and after, because a change may end while Docker is being asked.
    const changing = new Map(this.#changing);
    const containers = await this.#docker.list();
    const states = await Promise.all(
      containers.map(async (container) => [container.copyId, await this.#stateOf(container)] as const),
    );
    return [...new Map([...states, ...changing, ...this.#changing])].map(([id, state]) => makeStatus(id, state));
  }

  /** Fails when Docker does not answer. */
  ping(): Promise<void> {
    return this.#docker.ping();
  }

  async #inOrder(copyId: string, task: () => Promise<CopyState>): Promise<CopyStatus> {
    copyIdSchema.parse(copyId); // it becomes part of a path
    return makeStatus(copyId, await this.#queue.run(copyId, task));
  }

  async #while<T>(state: CopyState, copyId: string, task: () => Promise<T>): Promise<T> {
    this.#changing.set(copyId, state);
    try {
      return await task();
    } finally {
      this.#changing.delete(copyId);
    }
  }

  #start(state: CopyState, copyId: string, task: () => Promise<CopyState>): Promise<CopyState> {
    return this.#while(state, copyId, () => this.#starts.run(task));
  }

  /** Replaces whatever exists of the copy, including its data. */
  async #build(settings: CopySettings, state: CopyState): Promise<CopyState> {
    const { copyId, image } = settings;
    await this.#docker.requireImage(image); // before anything is removed
    const hash = hashSettings(settings);
    return this.#start(state, copyId, async () => {
      const users = await this.#docker.claimUsers(copyId);
      await this.#destroy(copyId);
      try {
        await this.#docker.createVolume(copyId, hash, users);
        await this.#makeFolder(copyId);
        const container = await this.#docker.createContainer(copyId, image, hash, users);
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
    const users = await this.#docker.claimUsers(container.copyId);
    if (users !== container.users) throw new ControllerError('conflict');
    try {
      await this.#makeFolder(container.copyId);
      await this.#docker.start(container, JSON.stringify({ switches, seed, flags, first_user: users }));
      if (await this.#becomesHealthy(container, deadline)) return 'ready';
    } catch (error) {
      await this.#docker.kill(container).catch(() => {});
      throw error;
    }
    await this.#docker.kill(container);
    return 'failed';
  }

  /** Removes the container first: from then on, ensure() no longer uses the data. */
  async #destroy(copyId: string): Promise<void> {
    const { container, volume } = await this.#docker.find(copyId);
    if (container) await this.#docker.removeContainer(container);
    if (volume) await this.#docker.removeVolume(volume);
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

function makeStatus(copyId: string, state: CopyState): CopyStatus {
  return { copyId, state, lastActiveAt: null }; // activity is not recorded yet
}

/** Identifies what a copy was built from. Leaves out the flags, because the result is visible in Docker. */
function hashSettings({ image, switches, seed }: CopySettings): string {
  const parts = [image, Object.entries(switches).sort(([a], [b]) => (a < b ? -1 : 1)), seed];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
