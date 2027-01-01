import { rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { CopyContainer, CopyDocker, CopyVolume } from '../src/docker.ts';

interface BotInput {
  agentKey: string;
  tickets: number[];
}

/** Docker in memory. Its copies answer health checks in the sockets folder, so a whole CopyManager works with it. */
export class FakeDocker implements Pick<CopyDocker, keyof CopyDocker> {
  containers = new Map<string, CopyContainer>();
  /** The copies stopped with stop(), in order. */
  stopped: string[] = [];
  /** The most containers that ran at once. */
  most = 0;
  /** What the data of each copy measures. The others are empty. */
  sizes = new Map<string, number>();
  /** Copies whose data Docker does not measure. */
  unmeasured = new Set<string>();
  /** Runs before each answer to a health check. */
  beforeAnswer: () => Promise<void> = async () => {};
  /** Answers a request to a copy's website itself, or returns false. */
  site: (copyId: string, request: IncomingMessage, response: ServerResponse) => boolean = () => false;
  /** What a bot does, and the code with which it ends. */
  bot: (copyId: string, input: BotInput) => Promise<number> = async () => 0;
  botsStarted: { copyId: string; users: number; image: string; input: BotInput }[] = [];
  botsRemoved: string[] = [];
  #volumes = new Map<string, CopyVolume>();
  #sites = new Map<string, Server>();
  #socketsDir: string;
  #now: () => number;

  constructor(socketsDir: string, now: () => number) {
    this.#socketsDir = socketsDir;
    this.#now = now;
  }

  get running(): string[] {
    return [...this.containers.values()].filter((container) => container.running).map(({ copyId }) => copyId);
  }

  async requireImage(image: string) {
    return image;
  }

  async claimUsers() {
    return 2_000_000_000;
  }
  async releaseUsers() {}
  async memory() {
    return 1024;
  }

  async find(copyId: string) {
    return { container: this.containers.get(copyId), volume: this.#volumes.get(copyId) };
  }

  async list() {
    return [...this.containers.values()];
  }

  async withData() {
    return [...this.#volumes.keys()];
  }

  async dataSizes() {
    const measured = [...this.#volumes.keys()].filter((copyId) => !this.unmeasured.has(copyId));
    return new Map(measured.map((copyId) => [copyId, this.sizes.get(copyId) ?? 0]));
  }

  async survey() {
    const loose = [...this.#volumes].filter(([copyId]) => !this.containers.has(copyId));
    return { running: this.running.length, loose: loose.map(([copyId, { name }]) => ({ copyId, name })) };
  }

  async isRunning({ copyId }: CopyContainer) {
    return this.containers.get(copyId)?.running ?? false;
  }

  async createVolume(copyId: string, settings: string, users: number) {
    this.#volumes.set(copyId, { name: copyId, settings, users });
  }

  async createContainer(copyId: string, _image: string, settings: string, users: number) {
    const container = { id: copyId, copyId, settings, users, running: false, asleep: false, startedAt: undefined };
    this.containers.set(copyId, container);
    return container;
  }

  async start({ copyId }: CopyContainer) {
    const site = createServer((request, response) => {
      if (!this.site(copyId, request, response)) void this.beforeAnswer().then(() => response.end('ok'));
    });
    this.#sites.set(copyId, site);
    await new Promise<void>((resolve) => site.listen(join(this.#socketsDir, copyId, 'web.sock'), resolve));
    this.#change(copyId, { running: true, asleep: false, startedAt: new Date(this.#now()) });
    this.most = Math.max(this.most, this.running.length);
  }

  async stop({ copyId }: CopyContainer) {
    await this.#end(copyId);
    this.stopped.push(copyId);
    this.#change(copyId, { running: false, asleep: true });
  }

  async kill({ copyId }: CopyContainer) {
    await this.#end(copyId);
    this.#change(copyId, { running: false, asleep: false });
  }

  async removeContainer({ copyId }: CopyContainer) {
    await this.#end(copyId);
    this.containers.delete(copyId);
  }

  async removeVolume({ name }: CopyVolume) {
    this.#volumes.delete(name);
    this.sizes.delete(name);
  }

  async startBot(copyId: string, users: number, image: string, text: string) {
    const input = JSON.parse(text) as BotInput;
    this.botsStarted.push({ copyId, users, image, input });
    return { exitCode: this.bot(copyId, input) };
  }

  async removeBots() {}

  async removeBot(copyId: string) {
    this.botsRemoved.push(copyId);
  }

  async close() {
    for (const copyId of [...this.#sites.keys()]) await this.#end(copyId);
  }

  /** A new object each time, because Docker's answers do not change afterwards either. */
  #change(copyId: string, changes: Partial<CopyContainer>) {
    const container = this.containers.get(copyId);
    if (container) this.containers.set(copyId, { ...container, ...changes });
  }

  async #end(copyId: string) {
    const site = this.#sites.get(copyId);
    this.#sites.delete(copyId);
    site?.closeAllConnections();
    if (site) await new Promise((resolve) => site.close(resolve));
    await rm(join(this.#socketsDir, copyId, 'web.sock'), { force: true });
  }
}
