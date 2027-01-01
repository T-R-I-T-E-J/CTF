import { request } from 'node:http';
import type { Duplex } from 'node:stream';
import type { LabErrorCode } from '@nexus/contracts';
import Docker from 'dockerode';
import { botUser, freeUsers, parseUsers } from './users.ts';

const APP = 'nexus-ctf';
const COPY_LABEL = 'nexus.copy';
const SETTINGS_LABEL = 'nexus.settings';
/** The first of the copy's own user numbers. */
const USERS_LABEL = 'nexus.users';
const SOCKETS_VOLUME = 'nexus-sockets';
/** Not the label of copies, so that a bot is never taken for one. */
const BOT_LABEL = 'nexus.bot';
/** For the browser of a bot, which holds nothing that is worth more than one team's copy. */
const BOT_MEMORY = 512 * 1024 * 1024;
const MEMORY = 384 * 1024 * 1024;
// A copy stops itself within about 3 seconds.
const STOP_SECONDS = 10;
// Longer than any single call takes, so that a stuck Docker cannot block a copy's queue for ever.
const CALL_TIMEOUT_MS = 30_000;
/** A list of all copies must not wait long for the statistics of one. */
const MEMORY_TIMEOUT_MS = 1_000;
const ALLOWED_IMAGE = /^(nexus-target(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[0-9a-f]{64})|sha256:[0-9a-f]{64})$/;
/** An ID says nothing about what the image is, so its labels must. */
const IMAGE_ID = /^sha256:/;
const ROLE_LABEL = 'nexus.role';

/** The parts of a start, in order. */
export type StartStep = 'claim' | 'volume' | 'container' | 'start' | 'health';

export interface ErrorDetails {
  /** Where a start failed. */
  step?: StartStep;
  /** Docker's HTTP status. Never its text. */
  dockerStatus?: number;
  /** Seconds until another try makes sense. */
  retryAfter?: number;
}

/** Carries only a code and numbers: Docker's own messages can hold details that must not leave the controller. */
export class ControllerError extends Error {
  readonly code: LabErrorCode;
  readonly step: StartStep | undefined;
  readonly dockerStatus: number | undefined;
  readonly retryAfter: number | undefined;

  constructor(code: LabErrorCode, { step, dockerStatus, retryAfter }: ErrorDetails = {}) {
    super(code);
    this.code = code;
    this.step = step;
    this.dockerStatus = dockerStatus;
    this.retryAfter = retryAfter;
  }
}

/** Optional limits that not every server can apply. */
export interface DiskLimits {
  /** For example `256m`. Needs XFS with project quotas under Docker's folder. */
  volumeSize?: string | undefined;
  /** How fast a copy may read, and how fast it may write, on this disk. */
  disk?: { device: string; bytesPerSecond: number } | undefined;
}

/** A container whose labels prove that it belongs to this copy. */
export interface CopyContainer {
  id: string;
  copyId: string;
  settings: string | undefined;
  users: number | undefined;
  running: boolean;
  /** Stopped on request. The start-up program ends with code 0 only when it was asked to stop. */
  asleep: boolean;
  /** Its latest start. */
  startedAt: Date | undefined;
}

/** A data volume whose labels prove that it belongs to this copy. */
export interface CopyVolume {
  name: string;
  settings: string | undefined;
  users: number | undefined;
}

type Labels = Record<string, string> | null | undefined;

interface MeasuredVolume {
  Name: string;
  Labels: Labels;
  UsageData?: { Size: number } | null;
}
/** Docker 29 and later answer with `VolumeUsage`, earlier ones with `Volumes`. */
interface DiskUsage {
  /** Docker leaves out what is empty or 0. */
  VolumeUsage?: { Items?: MeasuredVolume[] | null; TotalCount?: number; TotalSize?: number };
  Volumes?: MeasuredVolume[] | null;
}

const containerName = (copyId: string) => `nexus-copy-${copyId}`;
const volumeName = (copyId: string) => `nexus-data-${copyId}`;
const claimName = (users: number) => `nexus-users-${users}`;
const botName = (copyId: string) => `nexus-bot-${copyId}`;
const makeLabels = (copyId: string, settings: string, users: number) => ({
  app: APP,
  [COPY_LABEL]: copyId,
  [SETTINGS_LABEL]: settings,
  [USERS_LABEL]: String(users),
});

function requireOwn(labels: Labels, copyId: string): void {
  if (labels?.app !== APP || labels[COPY_LABEL] !== copyId) throw new ControllerError('conflict');
}

const statusOf = (error: unknown) => (error as { statusCode?: number }).statusCode;

/** Waits for a Docker call. Returns undefined for the given status codes and hides the text of other errors. */
async function call<T>(work: Promise<T>, ...expected: number[]): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    const status = statusOf(error);
    if (status !== undefined && expected.includes(status)) return undefined;
    throw new ControllerError('docker_error', { dockerStatus: status });
  }
}

/** Every Docker call that the controller makes. Changes only objects that carry the labels of the copy. */
export class CopyDocker {
  #socketPath: string;
  #docker: Docker;
  #limits: DiskLimits;

  constructor(socketPath = '/var/run/docker.sock', limits: DiskLimits = {}) {
    this.#socketPath = socketPath;
    this.#limits = limits;
    this.#docker = new Docker({ socketPath, timeout: CALL_TIMEOUT_MS });
  }

  /** Finds the objects of a copy. Fails when an object with the right name belongs to something else. */
  async find(copyId: string): Promise<{ container: CopyContainer | undefined; volume: CopyVolume | undefined }> {
    const [container, volume] = await Promise.all([
      this.#inspect(containerName(copyId), copyId),
      call(this.#docker.getVolume(volumeName(copyId)).inspect(), 404),
    ]);
    if (volume) requireOwn(volume.Labels, copyId);
    if (!volume) return { container, volume };
    const { [SETTINGS_LABEL]: settings, [USERS_LABEL]: users } = volume.Labels;
    return { container, volume: { name: volume.Name, settings, users: parseUsers(users) } };
  }

  /**
   * Gives the copy its block of user numbers: the one it has, or else a free one. Returns the first number.
   *
   * The claim is an empty volume named after the block. Docker makes only one volume of a name and never changes its
   * labels, so of all controllers on this computer exactly one can get a block, also when they ask at the same moment.
   * It stays until releaseUsers(), whatever happens to the container.
   */
  async claimUsers(copyId: string): Promise<number> {
    const [containers, volumes] = await Promise.all([
      call(this.#docker.listContainers({ all: true, filters: { label: [`app=${APP}`, USERS_LABEL] } })),
      call(this.#docker.listVolumes({ filters: { label: [`app=${APP}`, USERS_LABEL] } })),
    ]);
    // Containers and data volumes too, in case somebody has removed a claim by hand.
    const own = new Set<number>();
    const taken = new Set<number>();
    for (const { Labels } of [...(containers ?? []), ...(volumes?.Volumes ?? [])]) {
      const users = parseUsers(Labels[USERS_LABEL]);
      if (users !== undefined) (Labels[COPY_LABEL] === copyId ? own : taken).add(users);
    }
    for (const users of [...own].filter((number) => !taken.has(number)).concat(...freeUsers(taken))) {
      const labels = { app: APP, [COPY_LABEL]: copyId, [USERS_LABEL]: String(users) };
      await call(this.#docker.createVolume({ Name: claimName(users), Labels: labels }));
      // Docker returns an existing volume without an error, so see whose it is.
      const claim = await call(this.#docker.getVolume(claimName(users)).inspect(), 404);
      if (claim?.Labels?.app === APP && claim.Labels[COPY_LABEL] === copyId) return users;
    }
    throw new ControllerError('no_users_left');
  }

  /** Only once nothing of the copy is left, because another copy may get the numbers at once. */
  async releaseUsers(copyId: string): Promise<void> {
    const found = await call(this.#docker.listVolumes({ filters: { label: [`app=${APP}`, `${COPY_LABEL}=${copyId}`] } }));
    for (const { Name, Labels } of found?.Volumes ?? []) {
      const users = parseUsers(Labels[USERS_LABEL]);
      if (users !== undefined && Name === claimName(users)) await call(this.#docker.getVolume(Name).remove(), 404);
    }
  }

  async list(): Promise<CopyContainer[]> {
    const found = await call(
      this.#docker.listContainers({ all: true, filters: { label: [`app=${APP}`, COPY_LABEL] } }),
    );
    const own = (found ?? []).flatMap(({ Id, Labels, Names }) => {
      const copyId = Labels[COPY_LABEL] ?? '';
      return Names.includes(`/${containerName(copyId)}`) ? [{ id: Id, copyId }] : [];
    });
    const containers = await Promise.all(own.map(({ id, copyId }) => this.#inspect(id, copyId)));
    return containers.filter((container) => container !== undefined);
  }

  /** How many copies run, and the volumes of copies that have no container. */
  async survey(): Promise<{ running: number; loose: { copyId: string; name: string }[] }> {
    const filters = { label: [`app=${APP}`, COPY_LABEL] };
    // Volumes first: a copy being built gets its container after them, and must not look like a leftover.
    const volumes = (await call(this.#docker.listVolumes({ filters })))?.Volumes ?? [];
    const containers = ((await call(this.#docker.listContainers({ all: true, filters }))) ?? [])
      .filter(({ Labels, Names }) => Names.includes(`/${containerName(Labels[COPY_LABEL] ?? '')}`));
    const owners = new Set(containers.map(({ Labels }) => Labels[COPY_LABEL]));
    return {
      running: containers.filter(({ State }) => State === 'running').length,
      loose: volumes.flatMap(({ Name, Labels }) => {
        const copyId = Labels[COPY_LABEL] ?? '';
        const users = parseUsers(Labels[USERS_LABEL]);
        const isOurs = Name === volumeName(copyId) || (users !== undefined && Name === claimName(users));
        return isOurs && !owners.has(copyId) ? [{ copyId, name: Name }] : [];
      }),
    };
  }

  /** Every copy that has a data volume. */
  async withData(): Promise<string[]> {
    const found = await call(this.#docker.listVolumes({ filters: { label: [`app=${APP}`, COPY_LABEL] } }));
    return (found?.Volumes ?? []).flatMap(({ Name, Labels }) => {
      const copyId = Labels[COPY_LABEL] ?? '';
      return Name === volumeName(copyId) ? [copyId] : [];
    });
  }

  /**
   * The size of each copy's data in bytes, without the copies whose size Docker does not know or does not tell. Docker
   * reads every file for this, so do not ask often.
   */
  async dataSizes(): Promise<Map<string, number>> {
    // Not dockerode's df(): that cannot leave out images and containers, which take far longer.
    const usage = await call(new Promise<DiskUsage>((resolve, reject) => {
      const options = { type: 'volume', verbose: true }; // `verbose` asks for each volume, not only sums
      this.#docker.modem.dial(
        { path: '/system/df?', method: 'GET', options, statusCodes: { 200: true } },
        (error: unknown, answer: unknown) => (error ? reject(error) : resolve(answer as DiskUsage)),
      );
    }));
    const { Items, TotalCount, TotalSize } = usage?.VolumeUsage ?? {};
    const volumes = (usage?.VolumeUsage ? Items : usage?.Volumes) ?? [];
    const isKnown = usage?.VolumeUsage ? volumes.length > 0 || !(TotalCount || TotalSize) : usage?.Volumes !== undefined;
    if (!isKnown) throw new ControllerError('docker_error'); // rather than find no copy too large
    return new Map(volumes.flatMap(({ Name, Labels, UsageData }) => {
      const copyId = Labels?.[COPY_LABEL] ?? '';
      const bytes = UsageData?.Size ?? -1; // -1 when Docker does not know
      return Labels?.app === APP && Name === volumeName(copyId) && bytes >= 0 ? [[copyId, bytes] as const] : [];
    }));
  }

  async isRunning(container: CopyContainer): Promise<boolean> {
    return (await this.#inspect(container.id, container.copyId))?.running ?? false;
  }

  /**
   * What the container needs: its usage without the file cache, which Linux drops when memory is short. Files in
   * memory-only folders such as /tmp count as file cache too, but cannot be dropped, so they stay in.
   * Null when Docker does not say so at once.
   */
  async memory(container: CopyContainer): Promise<number | null> {
    try {
      const options = { stream: false as const, 'one-shot': true, abortSignal: AbortSignal.timeout(MEMORY_TIMEOUT_MS) };
      const { memory_stats } = await this.#docker.getContainer(container.id).stats(options);
      const { usage, stats } = memory_stats as { usage?: number; stats?: { file?: number; shmem?: number } };
      const needed = usage! - Math.max(0, stats!.file! - stats!.shmem!);
      return Number.isInteger(needed) && needed >= 0 ? needed : null;
    } catch {
      return null;
    }
  }

  async #inspect(nameOrId: string, copyId: string): Promise<CopyContainer | undefined> {
    const info = await call(this.#docker.getContainer(nameOrId).inspect(), 404);
    if (!info) return undefined;
    requireOwn(info.Config.Labels, copyId);
    const { Running, Status, ExitCode, StartedAt } = info.State;
    const started = Date.parse(StartedAt);
    return {
      id: info.Id,
      copyId,
      settings: info.Config.Labels[SETTINGS_LABEL],
      users: parseUsers(info.Config.Labels[USERS_LABEL]),
      running: Running,
      asleep: Status === 'exited' && ExitCode === 0,
      startedAt: started > 0 ? new Date(started) : undefined, // the year 1 before the first start
    };
  }

  /**
   * Fails unless the image is a Nexus image that this computer already has. Never downloads one.
   * Returns the name for createContainer(): for an ID, exactly the image whose labels were checked.
   */
  async requireImage(image: string): Promise<string> {
    if (!ALLOWED_IMAGE.test(image)) throw new ControllerError('image_not_allowed');
    const info = await call(this.#docker.getImage(image).inspect(), 404);
    if (!info) throw new ControllerError('image_missing');
    if (!IMAGE_ID.test(image)) return image;
    const labels: Labels = info.Config?.Labels;
    if (labels?.app !== APP || labels[ROLE_LABEL] !== 'target') throw new ControllerError('image_not_allowed');
    return info.Id;
  }

  async createVolume(copyId: string, settings: string, users: number): Promise<void> {
    const { volumeSize } = this.#limits;
    await call(this.#docker.createVolume({
      Name: volumeName(copyId),
      Labels: makeLabels(copyId, settings, users),
      ...(volumeSize && { DriverOpts: { size: volumeSize } }),
    }));
    // Docker keeps an existing volume of that name without an error, so check whose it is.
    const { volume } = await this.find(copyId);
    if (volume?.settings !== settings || volume.users !== users) throw new ControllerError('conflict');
  }

  /** The folder <copyId> must already exist in the sockets volume. */
  async createContainer(copyId: string, image: string, settings: string, users: number): Promise<CopyContainer> {
    const { disk } = this.#limits;
    const diskSpeed = disk && [{ Path: disk.device, Rate: disk.bytesPerSecond }];
    const created = await call(
      this.#docker.createContainer({
        name: containerName(copyId),
        Image: image,
        Labels: makeLabels(copyId, settings, users),
        // Docker closes standard input for good after the settings are sent.
        OpenStdin: true,
        StdinOnce: true,
        Tty: false,
        HostConfig: {
          NetworkMode: 'none',
          ReadonlyRootfs: true,
          Memory: MEMORY,
          MemorySwap: MEMORY, // the same number means no swap on top
          NanoCpus: 500_000_000,
          PidsLimit: 100,
          Ulimits: [
            { Name: 'core', Soft: 0, Hard: 0 }, // a core file could fill the disk, and holds flags
            { Name: 'nofile', Soft: 4_096, Hard: 4_096 },
          ],
          ...(diskSpeed && { BlkioDeviceReadBps: diskSpeed, BlkioDeviceWriteBps: diskSpeed }),
          SecurityOpt: ['no-new-privileges'],
          CapDrop: ['ALL'],
          CapAdd: ['SETUID', 'SETGID', 'CHOWN', 'KILL'],
          // A container that Docker restarts by itself would wait for settings for ever.
          RestartPolicy: { Name: 'no' },
          LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
          Tmpfs: {
            '/tmp': 'size=16m,mode=1777,noexec,nosuid,nodev',
            '/run/internal': 'size=1m,mode=0755,noexec,nosuid,nodev',
          },
          Mounts: [
            { Type: 'volume', Source: volumeName(copyId), Target: '/data' },
            {
              Type: 'volume',
              Source: SOCKETS_VOLUME,
              Target: '/run/nexus',
              VolumeOptions: { NoCopy: false, Labels: {}, DriverConfig: { Name: '', Options: {} }, Subpath: copyId },
            },
          ],
        },
      }),
    );
    if (!created) throw new ControllerError('docker_error');
    return { id: created.id, copyId, settings, users, running: false, asleep: false, startedAt: undefined };
  }

  /**
   * Starts the browser that reads the copy's tickets, which reaches nothing but the copy's socket, and sends the text
   * to its standard input. `users` is the first number of the copy's block. `exitCode` comes when it has ended.
   * removeBot() must follow, whatever happens.
   */
  async startBot(copyId: string, users: number, image: string, input: string): Promise<{ exitCode: Promise<number> }> {
    await this.removeBot(copyId); // one that a controller before this one left behind
    const created = await call(
      this.#docker.createContainer({
        name: botName(copyId),
        Image: image,
        Labels: { app: APP, [BOT_LABEL]: copyId },
        User: botUser(users),
        OpenStdin: true,
        StdinOnce: true,
        Tty: false,
        HostConfig: {
          NetworkMode: 'none',
          ReadonlyRootfs: true,
          Init: true, // collects the browser's ended processes
          Memory: BOT_MEMORY,
          MemorySwap: BOT_MEMORY,
          NanoCpus: 1_000_000_000,
          PidsLimit: 256,
          Ulimits: [{ Name: 'core', Soft: 0, Hard: 0 }],
          SecurityOpt: ['no-new-privileges'],
          CapDrop: ['ALL'],
          RestartPolicy: { Name: 'no' },
          LogConfig: { Type: 'json-file', Config: { 'max-size': '100k', 'max-file': '1' } },
          Tmpfs: { '/tmp': 'size=128m,mode=1777,noexec,nosuid,nodev' },
          Mounts: [
            {
              Type: 'volume',
              Source: SOCKETS_VOLUME,
              Target: '/run/nexus',
              ReadOnly: true,
              VolumeOptions: { NoCopy: true, Labels: {}, DriverConfig: { Name: '', Options: {} }, Subpath: copyId },
            },
          ],
        },
      }),
    );
    if (!created) throw new ControllerError('docker_error');
    await this.#send(created.id, input);
    const exitCode = call<{ StatusCode: number }>(this.#docker.getContainer(created.id).wait()).then(
      (answer) => answer!.StatusCode,
    );
    exitCode.catch(() => {}); // the caller may have stopped waiting
    return { exitCode };
  }

  /** Stops and removes every bot of Nexus: for a controller that starts and finds those of an earlier one. */
  async removeBots(): Promise<void> {
    const filters = { label: [`app=${APP}`, BOT_LABEL] };
    const found = await call(this.#docker.listContainers({ all: true, filters }));
    await Promise.all((found ?? []).map(({ Id }) =>
      call(this.#docker.getContainer(Id).remove({ force: true, v: true }), 404, 409)));
  }

  /** Stops and removes the copy's bot, if there is one. */
  async removeBot(copyId: string): Promise<void> {
    const handle = this.#docker.getContainer(botName(copyId));
    const info = await call(handle.inspect(), 404);
    if (!info) return;
    const labels: Labels = info.Config.Labels;
    if (labels?.app !== APP || labels[BOT_LABEL] !== copyId) throw new ControllerError('conflict');
    await call(this.#docker.getContainer(info.Id).remove({ force: true, v: true }), 404, 409); // 409: being removed
  }

  /** Starts the container and sends the text to its standard input, which is then closed. */
  async start(container: CopyContainer, input: string): Promise<void> {
    return this.#send(container.id, input);
  }

  async #send(containerId: string, input: string): Promise<void> {
    const stdin = await this.#attach(containerId);
    stdin.on('error', () => {}); // the container died early; the health check or the exit code tells
    stdin.resume();
    try {
      await call(this.#docker.getContainer(containerId).start());
      stdin.end(input);
    } catch (error) {
      stdin.destroy();
      throw error;
    }
  }

  /**
   * Opens the raw connection to standard input, where end() closes only our side.
   * Not dockerode's attach(): that sends its options as a request body too, and now and then
   * Docker passes this body on to the container, in front of the settings.
   */
  #attach(containerId: string): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      const fail = (dockerStatus?: number) => reject(new ControllerError('docker_error', { dockerStatus }));
      const attach = request({
        socketPath: this.#socketPath,
        method: 'POST',
        path: `/containers/${containerId}/attach?stream=1&stdin=1`,
        headers: { Connection: 'Upgrade', Upgrade: 'tcp' },
        timeout: CALL_TIMEOUT_MS,
      });
      attach.on('upgrade', (_response, connection) => resolve(connection));
      attach.on('response', (response) => {
        response.destroy();
        fail(response.statusCode);
      });
      attach.on('timeout', () => attach.destroy());
      attach.on('error', () => fail());
      attach.end();
    });
  }

  /** Asks the container to stop and waits until it has. */
  async stop(container: CopyContainer): Promise<void> {
    await call(this.#docker.getContainer(container.id).stop({ t: STOP_SECONDS }), 304, 404);
  }

  /** Stops the container at once. Its exit code is then not 0, so it counts as failed and not as asleep. */
  async kill(container: CopyContainer): Promise<void> {
    const handle = this.#docker.getContainer(container.id);
    await call(handle.kill(), 404, 409); // 409: not running
    await call(handle.wait({ condition: 'not-running' }), 404);
  }

  async removeContainer(container: CopyContainer): Promise<void> {
    await call(this.#docker.getContainer(container.id).remove({ force: true, v: true }), 404);
  }

  async removeVolume(volume: CopyVolume): Promise<void> {
    await call(this.#docker.getVolume(volume.name).remove(), 404);
  }
}
