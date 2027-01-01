import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CopySettings } from '@nexus/contracts';
import { CopyManager } from '../src/copies.ts';
import { ControllerError } from '../src/docker.ts';
import { chooseToSleep, Places, type SharedCopies } from '../src/places.ts';
import { FakeDocker } from './fake-docker.ts';
import { makeSettings, TOKEN } from './fixtures.ts';

const MINUTE = 60_000;
const START = Date.parse('2026-12-31T10:00:00.000Z');
let now: number;
beforeEach(() => void (now = START));

const minutesAgo = (minutes: number) => new Date(now - minutes * MINUTE);
const NO_PLACES = { code: 'no_places' };

/** The gateway's memory of activity. */
class FakeGate {
  lastActive: Record<string, string> = {};
  silent = false;
  boot = 'one';
  /** Runs at each question, before the answer. */
  asked: () => unknown = () => {};

  use(copyId: string, minutes = 0) {
    this.lastActive[copyId] = minutesAgo(minutes).toISOString();
  }

  /** Forgets everything, as the real one does. */
  restart() {
    this.boot += ' again';
    this.lastActive = {};
    this.silent = false;
  }

  async state() {
    await this.asked();
    if (this.silent) throw new ControllerError('gate_unreachable');
    return { boot: this.boot, lastActive: { ...this.lastActive } };
  }
}

/** Copies without a CopyManager. */
class FakeCopies implements SharedCopies {
  started = new Map<string, Date | undefined>();
  busy = new Set<string>();
  slept: string[] = [];
  /** Runs while a copy stops. */
  stopping: (copyId: string) => unknown = () => {};

  constructor(...ids: string[]) {
    for (const id of ids) this.started.set(id, minutesAgo(600));
  }

  async running() {
    return [...this.started].map(([copyId, startedAt]) => ({ copyId, startedAt }));
  }

  isBusy(copyId: string) {
    return this.busy.has(copyId);
  }

  async sleepIf(copyId: string, isIdle: (startedAt: Date | undefined) => Promise<boolean>) {
    if (this.busy.has(copyId)) return false;
    this.busy.add(copyId);
    try {
      if (!(await isIdle(this.started.get(copyId)))) return false;
      await this.stopping(copyId);
      this.started.delete(copyId);
      this.slept.push(copyId);
      return true;
    } finally {
      this.busy.delete(copyId);
    }
  }
}

function setUp(running: string[], maxCopies: number, idleSleepMinutes = 30) {
  const copies = new FakeCopies(...running);
  const gate = new FakeGate();
  const places = new Places({ copies, gate, now: () => now });
  places.setRules({ maxCopies, idleSleepMinutes });
  return { copies, gate, places };
}

describe('chooseToSleep', () => {
  // Idle minutes by copy; "busy" means that the controller is working on it.
  it.each<[Record<string, number | 'busy'>, { maxCopies: number; idleSleepMinutes: number }, boolean, string[]]>([
    [{}, { maxCopies: 1, idleSleepMinutes: 30 }, true, []],
    [{ a: 29.9, b: 0 }, { maxCopies: 2, idleSleepMinutes: 30 }, false, []],
    [{ a: 30, b: 0 }, { maxCopies: 2, idleSleepMinutes: 30 }, false, ['a']],
    [{ a: 31, b: 45, c: 5 }, { maxCopies: 30, idleSleepMinutes: 30 }, false, ['b', 'a']],
    [{ a: 12, b: 20, c: 15 }, { maxCopies: 3, idleSleepMinutes: 30 }, true, ['b']],
    [{ a: 12, b: 20, c: 15 }, { maxCopies: 3, idleSleepMinutes: 30 }, false, []],
    [{ a: 12, b: 20, c: 15 }, { maxCopies: 4, idleSleepMinutes: 30 }, true, []],
    [{ a: 10, b: 0 }, { maxCopies: 2, idleSleepMinutes: 30 }, true, ['a']],
    [{ a: 9.9, b: 0 }, { maxCopies: 2, idleSleepMinutes: 30 }, true, []],
    [{ a: 31, b: 20 }, { maxCopies: 2, idleSleepMinutes: 30 }, true, ['a']],
    [{ a: 31, b: 20, c: 1 }, { maxCopies: 2, idleSleepMinutes: 30 }, true, ['a', 'b']],
    [{ a: 6, b: 4 }, { maxCopies: 2, idleSleepMinutes: 5 }, false, ['a']],
    [{ a: 100, b: 100 }, { maxCopies: 2, idleSleepMinutes: 1440 }, false, []],
    [{ a: 'busy', b: 11 }, { maxCopies: 2, idleSleepMinutes: 30 }, true, ['b']],
    [{ a: 'busy', b: 1 }, { maxCopies: 2, idleSleepMinutes: 30 }, true, []],
  ])('chooses %j', (idle, rules, needPlace, expected) => {
    const running = Object.entries(idle).map(([copyId, minutes]) => ({
      copyId, busy: minutes === 'busy', lastActiveAt: minutesAgo(minutes === 'busy' ? 600 : minutes),
    }));
    expect(chooseToSleep(running, new Date(now), rules, needPlace)).toEqual(expected);
  });
});

describe('Places', () => {
  it('sleeps nobody when nobody has been idle for 10 minutes, and says no_places', async () => {
    const { copies, gate, places } = setUp(['a', 'b'], 2);
    gate.use('a', 9.9);
    gate.use('b');
    await expect(places.claim('c')).rejects.toMatchObject(NO_PLACES);
    await places.run();
    expect(copies.slept).toEqual([]);
  });

  it('puts only the copy idle longest to sleep for another team', async () => {
    const { copies, gate, places } = setUp(['a', 'b', 'c'], 3);
    gate.use('a', 12);
    gate.use('b', 25);
    gate.use('c', 20);
    await places.claim('d');
    expect(copies.slept).toEqual(['b']);
  });

  it('allows 30 copies and 30 idle minutes before the first event', async () => {
    const ids = Array.from({ length: 29 }, (_, number) => `copy ${number}`);
    const copies = new FakeCopies(...ids);
    const gate = new FakeGate();
    const places = new Places({ copies, gate, now: () => now });
    for (const id of ids) gate.use(id);
    gate.use(ids[0]!, 29);
    await places.run();
    gate.use(ids[0]!);
    await places.claim('last');
    await expect(places.claim('one too many')).rejects.toMatchObject(NO_PLACES);
    expect(copies.slept).toEqual([]);
    now += 30 * MINUTE;
    for (const id of ids.slice(1)) gate.use(id);
    await places.run();
    expect(copies.slept).toEqual([ids[0]]);
  });

  it('never counts a copy that is being created twice', async () => {
    const { copies, places } = setUp([], 2);
    await places.claim('a');
    copies.started.set('a', new Date(now)); // Docker shows it, and it is still being started
    await places.claim('b');
    await expect(places.claim('c')).rejects.toMatchObject(NO_PLACES);
    places.release('b'); // failed to start
    await places.claim('c');
  });

  it('counts a copy that becomes ready while Docker is being asked', async () => {
    const { copies, places } = setUp([], 1);
    await places.claim('a');
    vi.spyOn(copies, 'running').mockImplementationOnce(async () => {
      copies.started.set('a', new Date(now));
      places.release('a');
      return []; // as it was before
    });
    await expect(places.claim('b')).rejects.toMatchObject(NO_PLACES);
  });

  it('sleeps nobody while the gateway does not answer', async () => {
    const { copies, gate, places } = setUp(['a', 'b'], 3);
    await places.run(); // it has answered before, so from here only its silence protects them
    now += 600 * MINUTE;
    gate.silent = true;
    await expect(places.run()).rejects.toMatchObject({ code: 'gate_unreachable' });
    await places.claim('c'); // a place is free, so nobody has to be asked
    await expect(places.claim('d')).rejects.toMatchObject(NO_PLACES);
    // Silent only at the last look, right before the stop.
    let questions = 0;
    gate.asked = () => (gate.silent = ++questions % 2 === 0);
    await expect(places.claim('d')).rejects.toMatchObject(NO_PLACES);
    await expect(places.run()).rejects.toMatchObject({ code: 'gate_unreachable' });
    expect(questions).toBe(4);
    expect(copies.slept).toEqual([]);
  });

  it('counts from the controller start when a copy has no known activity', async () => {
    const { copies, places } = setUp(['old', 'new'], 5); // both have run for 10 hours
    now += 29 * MINUTE;
    await places.run();
    expect(copies.slept).toEqual([]);
    copies.started.set('new', new Date(now)); // woken, or prepared by staff
    now += MINUTE;
    await places.run();
    expect(copies.slept).toEqual(['old']);
    now += 29 * MINUTE;
    await places.run();
    expect(copies.slept).toEqual(['old', 'new']);
  });

  it('gives a copy that was just woken its time, whatever the gateway remembers', async () => {
    const { copies, gate, places } = setUp(['a'], 1);
    gate.use('a', 45);
    copies.started.set('a', new Date(now));
    await places.run();
    await expect(places.claim('b')).rejects.toMatchObject(NO_PLACES);
    expect(copies.slept).toEqual([]);
  });

  it('keeps a team that has just entered, before its first request reaches the gateway', async () => {
    const { copies, gate, places } = setUp(['a'], 1);
    gate.use('a', 40);
    places.entered('a');
    await places.run();
    await expect(places.claim('b')).rejects.toMatchObject(NO_PLACES);
    expect(copies.slept).toEqual([]);
    expect(places.lastActiveAt('a')).toBe(minutesAgo(40).toISOString()); // only what the gateway saw
  });

  it('remembers activity that the gateway has forgotten', async () => {
    const { copies, gate, places } = setUp(['a', 'b'], 2);
    now += 60 * MINUTE;
    gate.use('a');
    gate.use('b');
    await places.run();
    now += 5 * MINUTE;
    gate.restart();
    await places.run();
    expect(places.lastActiveAt('a')).toBe(minutesAgo(5).toISOString());
    await expect(places.claim('c')).rejects.toMatchObject(NO_PLACES);
    gate.use('b', 20); // older than what is known already
    await expect(places.claim('c')).rejects.toMatchObject(NO_PLACES);
    expect(copies.slept).toEqual([]);
  });

  it.each<[string, number, (places: Places) => Promise<unknown>]>([
    ['the timer', 29.8, (places) => places.run()],
    ['a claim', 9.8, (places) => expect(places.claim('c')).rejects.toMatchObject(NO_PLACES)],
  ])('keeps a copy whose last activity was lost in a quick restart of the gateway from %s', async (_name, quiet, look) => {
    const { copies, gate, places } = setUp(['a', 'b'], 2);
    gate.use('a');
    gate.use('b');
    await places.run();
    now += quiet * MINUTE;
    gate.use('a'); // the controller never hears of this
    gate.restart();
    now += 0.5 * MINUTE;
    await look(places);
    expect(copies.slept).toEqual([]);
    now += 29 * MINUTE;
    gate.use('a');
    now += MINUTE;
    await places.run();
    expect(copies.slept).toEqual(['b']); // one more idle period at most
  });

  it.each([true, false])('stops nobody after an outage longer than the idle limit that ends in a restart (seen before: %j)', async (seen) => {
    const { copies, gate, places } = setUp(['a', 'b'], 2);
    gate.use('a');
    if (seen) await places.run();
    gate.silent = true;
    now += 45 * MINUTE;
    await expect(places.run()).rejects.toMatchObject({ code: 'gate_unreachable' });
    gate.restart();
    await places.run();
    now += 9 * MINUTE;
    await expect(places.claim('c')).rejects.toMatchObject(NO_PLACES);
    expect(copies.slept).toEqual([]);
    now += 21 * MINUTE;
    await places.run();
    expect(copies.slept).toEqual(['a', 'b']);
  });

  it('trusts a gateway that answers again without a restart, because it has seen every request', async () => {
    const { copies, gate, places } = setUp(['a', 'b'], 2);
    gate.use('a');
    gate.use('b');
    await places.run();
    gate.silent = true;
    now += 45 * MINUTE;
    gate.use('a', 1);
    await expect(places.run()).rejects.toMatchObject({ code: 'gate_unreachable' });
    gate.silent = false;
    await places.run();
    expect(copies.slept).toEqual(['b']);
  });

  it('gives one place to one of two teams asking at the same moment', async () => {
    const free = setUp(['a'], 2);
    free.gate.use('a');
    const results = await Promise.allSettled([free.places.claim('b'), free.places.claim('c')]);
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);

    const full = setUp(['a', 'b'], 2);
    full.gate.use('a', 15);
    full.gate.use('b');
    const others = await Promise.allSettled([full.places.claim('c'), full.places.claim('d')]);
    expect(others.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
    expect(full.copies.slept).toEqual(['a']);
  });

  it('looks again right before a stop, and takes the next copy when somebody came back', async () => {
    const { copies, gate, places } = setUp(['a', 'b', 'c'], 3);
    gate.use('a', 25);
    gate.use('b', 20);
    gate.use('c');
    let questions = 0;
    gate.asked = () => void (++questions === 2 && gate.use('a'));
    await places.claim('d');
    expect(copies.slept).toEqual(['b']);
    // The same for the timer.
    now += 35 * MINUTE;
    questions = 0;
    gate.asked = () => {
      if (++questions < 2) return;
      gate.use('a');
      gate.use('c');
    };
    await places.run();
    expect(copies.slept).toEqual(['b']);
  });

  it('a lower limit stops nobody active, and applies as places come free', async () => {
    const { copies, gate, places } = setUp(['a', 'b', 'c'], 3);
    for (const id of ['a', 'b', 'c']) gate.use(id);
    places.setRules({ maxCopies: 2, idleSleepMinutes: 30 });
    await places.run();
    await places.claim('a'); // a reset: it runs already, so it needs no new place
    places.release('a');
    copies.started.delete('c');
    await expect(places.claim('d')).rejects.toMatchObject(NO_PLACES);
    copies.started.delete('b');
    await places.claim('d');
    expect(copies.slept).toEqual([]);
  });

  it('stops nobody for a claim that cannot succeed after the limit was lowered', async () => {
    const { copies, gate, places } = setUp(['a', 'b', 'c'], 3);
    gate.use('a', 20);
    gate.use('b', 12);
    gate.use('c');
    places.setRules({ maxCopies: 2, idleSleepMinutes: 30 });
    await expect(places.claim('d')).rejects.toMatchObject(NO_PLACES);
    expect(copies.slept).toEqual([]);
    now += 10 * MINUTE;
    gate.use('c');
    await places.run();
    expect(copies.slept).toEqual(['a']);
    await places.claim('d'); // now one stop is enough
    expect(copies.slept).toEqual(['a', 'b']);
  });

  it('does not start again while it still runs', async () => {
    const { gate, places } = setUp(['a'], 2);
    const { promise, resolve } = Promise.withResolvers<void>();
    const asked = vi.fn(() => promise);
    gate.asked = asked;
    const first = places.run();
    await places.run();
    expect(asked).toHaveBeenCalledOnce();
    resolve();
    await first;
    await places.run();
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('goes on to other copies when one cannot be stopped', async () => {
    const { copies, gate, places } = setUp(['a', 'b', 'c'], 3);
    gate.use('a', 50);
    gate.use('b', 40);
    gate.use('c', 15);
    copies.stopping = (copyId) => {
      if (copyId === 'a') throw new ControllerError('docker_error');
    };
    await expect(places.run()).rejects.toMatchObject({ code: 'docker_error' });
    expect(copies.slept).toEqual(['b']);
    await places.claim('d');
    await places.claim('e');
    expect(copies.slept).toEqual(['b', 'c']);
  });

  it('waits for a copy that the timer is putting to sleep, instead of taking another', async () => {
    const { copies, gate, places } = setUp(['a', 'b'], 2);
    gate.use('a', 31);
    gate.use('b', 15);
    const { promise, resolve } = Promise.withResolvers<void>();
    const stopping = vi.fn(() => promise);
    copies.stopping = stopping;
    const tick = places.run();
    await vi.waitFor(() => expect(stopping).toHaveBeenCalledOnce());
    const claim = places.claim('c');
    await sleep(20);
    expect(stopping).toHaveBeenCalledOnce();
    resolve();
    await Promise.all([tick, claim]);
    expect(copies.slept).toEqual(['a']);
  });
});

describe('a claim and the timer together', () => {
  it('stop one copy when the timer begins while the claim asks the gateway', async () => {
    const { copies, gate, places } = setUp(['a', 'b'], 2);
    gate.use('a', 31);
    gate.use('b', 15);
    const answer = Promise.withResolvers<void>();
    const stop = Promise.withResolvers<void>();
    const asked = vi.fn<() => unknown>().mockReturnValueOnce(answer.promise);
    gate.asked = asked;
    const stopping = vi.fn(() => stop.promise);
    copies.stopping = stopping;
    const claim = places.claim('c');
    await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
    const tick = places.run();
    await vi.waitFor(() => expect(stopping).toHaveBeenCalledOnce());
    answer.resolve();
    await sleep(20);
    stop.resolve();
    await Promise.all([claim, tick]);
    expect(copies.slept).toEqual(['a']);
  });
});

describe('with the copy manager', () => {
  let socketsDir: string;
  let docker: FakeDocker;
  let gate: FakeGate;
  let manager: CopyManager;
  beforeEach(async () => {
    socketsDir = await mkdtemp(join(tmpdir(), 'nexus-'));
    docker = new FakeDocker(socketsDir, () => now);
    gate = new FakeGate();
    manager = new CopyManager({ token: TOKEN, socketsDir, docker, gate, now: () => now });
  });
  afterEach(async () => {
    await docker.close();
    await rm(socketsDir, { recursive: true });
  });
  const limit = (maxCopies: number) => manager.places.setRules({ maxCopies, idleSleepMinutes: 30 });
  const enter = async (settings: CopySettings) => {
    expect((await manager.ensure(settings)).state).toBe('ready');
    gate.use(settings.copyId);
  };

  it('refuses a start before it changes anything, and lets a running copy reset', async () => {
    limit(1);
    const [a, b] = [makeSettings(), makeSettings()];
    await enter(a);
    await manager.sleep(a.copyId);
    await enter(b);
    const before = docker.containers.get(a.copyId);
    await expect(manager.ensure(a)).rejects.toMatchObject(NO_PLACES);
    await expect(manager.reset(a)).rejects.toMatchObject(NO_PLACES);
    await expect(manager.ensure(makeSettings())).rejects.toMatchObject(NO_PLACES);
    expect(docker.containers.get(a.copyId)).toBe(before);
    expect((await manager.ensure(b)).state).toBe('ready');
    expect((await manager.reset(b)).state).toBe('ready');
    expect(docker.running).toEqual([b.copyId]);
  });

  it.each<[string, (docker: FakeDocker) => unknown]>([
    ['the user numbers', (docker) => vi.spyOn(docker, 'claimUsers').mockRejectedValueOnce(new ControllerError('no_users_left'))],
    ['the removal of old data', (docker) => vi.spyOn(docker, 'find')
      .mockResolvedValueOnce({ container: undefined, volume: undefined }).mockRejectedValueOnce(new ControllerError('docker_error'))],
    ['the volume', (docker) => vi.spyOn(docker, 'createVolume').mockRejectedValueOnce(new ControllerError('conflict'))],
    ['the container', (docker) => vi.spyOn(docker, 'createContainer').mockRejectedValueOnce(new ControllerError('docker_error'))],
    ['the start', (docker) => vi.spyOn(docker, 'start').mockRejectedValueOnce(new ControllerError('docker_error'))],
  ])('frees the place when %s fails', async (_name, fail) => {
    limit(1);
    fail(docker);
    await expect(manager.ensure(makeSettings())).rejects.toBeInstanceOf(ControllerError);
    await enter(makeSettings());
  });

  it('frees the place of a copy that is not healthy, sleeps or is deleted', async () => {
    limit(1);
    vi.spyOn(docker, 'start').mockResolvedValueOnce();
    expect((await manager.ensure(makeSettings())).state).toBe('failed');
    const [a, b] = [makeSettings(), makeSettings()];
    await enter(a);
    await manager.sleep(a.copyId);
    await enter(b);
    await manager.remove(b.copyId);
    await enter(a);
  });

  it('keeps a copy whose team enters during the last look at its activity', async () => {
    limit(1);
    const [a, b] = [makeSettings(), makeSettings()];
    await enter(a);
    now += 20 * MINUTE;
    let questions = 0;
    let entering: Promise<unknown> | undefined;
    gate.asked = () => void (++questions === 2 && (entering = manager.ensure(a)));
    await expect(manager.ensure(b)).rejects.toMatchObject(NO_PLACES);
    expect(await entering).toMatchObject({ state: 'ready' });
    expect(docker.stopped).toEqual([]);
  });

  it('keeps a running copy whose team has entered again, before their first request', async () => {
    limit(1);
    const a = makeSettings();
    await enter(a);
    now += 20 * MINUTE;
    await manager.ensure(a);
    await expect(manager.ensure(makeSettings())).rejects.toMatchObject(NO_PLACES);
    expect(docker.stopped).toEqual([]);
  });

  it('wakes a copy again whose team enters while it stops, without a deadlock', async () => {
    limit(2);
    const [a, b, c] = [makeSettings(), makeSettings(), makeSettings()];
    await enter(a);
    now += 5 * MINUTE;
    await enter(c);
    now += 15 * MINUTE;
    const { promise, resolve } = Promise.withResolvers<void>();
    const stop = docker.stop.bind(docker);
    vi.spyOn(docker, 'stop').mockImplementationOnce(async (container) => (await promise, stop(container)));
    const claiming = manager.ensure(b);
    await vi.waitFor(() => expect(docker.stop).toHaveBeenCalledOnce());
    const entering = manager.ensure(a);
    resolve();
    expect((await claiming).state).toBe('ready');
    expect((await entering).state).toBe('ready'); // in the place of c
    expect(docker.stopped).toEqual([a.copyId, c.copyId]);
    expect(docker.most).toBe(2);
  });

  it('keeps the limit and every active team while many teams come and go', async () => {
    limit(5);
    const teams = Array.from({ length: 12 }, () => makeSettings());
    const stop = docker.stop.bind(docker);
    const idleMinutes: number[] = [];
    vi.spyOn(docker, 'stop').mockImplementation(async (container) => {
      idleMinutes.push((now - Date.parse(gate.lastActive[container.copyId]!)) / MINUTE);
      return stop(container);
    });
    let refused = 0;
    for (let round = 0; round < 25; round++) {
      now += 7 * MINUTE;
      // Different teams each time, some of them twice, together with the timer.
      const some = teams.filter((_, number) => (number * 7 + round * 5) % 12 < 5);
      await Promise.all([
        manager.places.run(),
        ...[...some, some[0]!].map((settings, number) =>
          (number === 2 ? manager.reset(settings) : manager.ensure(settings)).then(
            ({ state }) => {
              expect(state).toBe('ready');
              gate.use(settings.copyId);
            },
            (error) => {
              expect(error).toMatchObject(NO_PLACES);
              refused++;
            },
          )),
      ]);
      expect(docker.running.length).toBeLessThanOrEqual(5);
    }
    expect(docker.most).toBe(5);
    expect(refused).toBeGreaterThan(0);
    expect(idleMinutes.length).toBeGreaterThan(5);
    expect(Math.min(...idleMinutes)).toBeGreaterThanOrEqual(10);
    // No place was lost on the way.
    now += 40 * MINUTE;
    await manager.places.run();
    expect(docker.running).toEqual([]);
    await Promise.all(teams.slice(0, 5).map(enter));
  });

  it('lists the last activity, also when the gateway is silent afterwards', async () => {
    const settings = makeSettings();
    const { copyId } = settings;
    await manager.ensure(settings);
    expect(await manager.list()).toEqual([{ copyId, state: 'ready', lastActiveAt: null, memoryBytes: 1024 }]);
    gate.use(copyId, 3);
    const lastActiveAt = minutesAgo(3).toISOString();
    expect(await manager.list()).toEqual([{ copyId, state: 'ready', lastActiveAt, memoryBytes: 1024 }]);
    await manager.sleep(copyId);
    gate.silent = true;
    expect(await manager.list()).toEqual([{ copyId, state: 'asleep', lastActiveAt, memoryBytes: null }]);
    gate.asked = () => sleep(3_000);
    const started = performance.now();
    expect(await manager.list()).toEqual([{ copyId, state: 'asleep', lastActiveAt, memoryBytes: null }]);
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
