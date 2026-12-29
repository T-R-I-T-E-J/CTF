import { request } from 'node:http';
import type { Duplex } from 'node:stream';
import Docker from 'dockerode';
import { freeUsers, parseUsers } from './users.ts';

const APP = 'nexus-ctf';
const COPY_LABEL = 'nexus.copy';
const SETTINGS_LABEL = 'nexus.settings';
/** The first of the copy's own user numbers. */
const USERS_LABEL = 'nexus.users';
const SOCKETS_VOLUME = 'nexus-sockets';
const MEMORY = 384 * 1024 * 1024;
// A copy stops itself within about 3 seconds.
const STOP_SECONDS = 10;
// Longer than any single call takes, so that a stuck Docker cannot block a copy's queue for ever.
const CALL_TIMEOUT_MS = 30_000;
const ALLOWED_IMAGE = /^nexus-target(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[0-9a-f]{64})$/;

export type ErrorCode = 'conflict' | 'docker_error' | 'image_missing' | 'image_not_allowed' | 'no_users_left' | 'not_found';

/** Carries only a code: Docker's own messages can hold details that must not leave the controller. */
export class ControllerError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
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
}

/** A data volume whose labels prove that it belongs to this copy. */
export interface CopyVolume {
  name: string;
  settings: string | undefined;
  users: number | undefined;
}

type Labels = Record<string, string> | null | undefined;

const containerName = (copyId: string) => `nexus-copy-${copyId}`;
const volumeName = (copyId: string) => `nexus-data-${copyId}`;
const claimName = (users: number) => `nexus-users-${users}`;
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
    throw new ControllerError('docker_error');
  }
}

/** Every Docker call that the controller makes. Changes only objects that carry the labels of the copy. */
export class CopyDocker {
  #socketPath: string;
  #docker: Docker;

  constructor(socketPath = '/var/run/docker.sock') {
    this.#socketPath = socketPath;
    this.#docker = new Docker({ socketPath, timeout: CALL_TIMEOUT_MS });
  }

  async ping(): Promise<void> {
    await call(this.#docker.ping());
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

  async isRunning(container: CopyContainer): Promise<boolean> {
    return (await this.#inspect(container.id, container.copyId))?.running ?? false;
  }

  async #inspect(nameOrId: string, copyId: string): Promise<CopyContainer | undefined> {
    const info = await call(this.#docker.getContainer(nameOrId).inspect(), 404);
    if (!info) return undefined;
    requireOwn(info.Config.Labels, copyId);
    const { Running, Status, ExitCode } = info.State;
    return {
      id: info.Id,
      copyId,
      settings: info.Config.Labels[SETTINGS_LABEL],
      users: parseUsers(info.Config.Labels[USERS_LABEL]),
      running: Running,
      asleep: Status === 'exited' && ExitCode === 0,
    };
  }

  /** Fails unless the image is a Nexus image that this computer already has. Never downloads one. */
  async requireImage(image: string): Promise<void> {
    if (!ALLOWED_IMAGE.test(image)) throw new ControllerError('image_not_allowed');
    if (!(await call(this.#docker.getImage(image).inspect(), 404))) throw new ControllerError('image_missing');
  }

  async createVolume(copyId: string, settings: string, users: number): Promise<void> {
    await call(this.#docker.createVolume({ Name: volumeName(copyId), Labels: makeLabels(copyId, settings, users) }));
    // Docker keeps an existing volume of that name without an error, so check whose it is.
    const { volume } = await this.find(copyId);
    if (volume?.settings !== settings || volume.users !== users) throw new ControllerError('conflict');
  }

  /** The folder <copyId> must already exist in the sockets volume. */
  async createContainer(copyId: string, image: string, settings: string, users: number): Promise<CopyContainer> {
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
    return { id: created.id, copyId, settings, users, running: false, asleep: false };
  }

  /** Starts the container and sends the text to its standard input, which is then closed. */
  async start(container: CopyContainer, input: string): Promise<void> {
    const stdin = await this.#attach(container.id);
    stdin.on('error', () => {}); // the container died early; the health check notices
    stdin.resume();
    try {
      await call(this.#docker.getContainer(container.id).start());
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
      const fail = () => reject(new ControllerError('docker_error'));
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
        fail();
      });
      attach.on('timeout', () => attach.destroy());
      attach.on('error', fail);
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
