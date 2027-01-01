import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { labHealthSchema, type CopySettings } from '@nexus/contracts';
import { CopyManager } from '../src/copies.ts';
import { ControllerError } from '../src/docker.ts';
import { Faults, StartPauses, watchGate } from '../src/faults.ts';
import { createController, type LogEntry } from '../src/server.ts';
import { FakeDocker } from './fake-docker.ts';
import { FLAGS, makeSettings, TOKEN } from './fixtures.ts';

const START = Date.parse('2026-12-31T10:00:00.000Z');
const LIMIT = 200 * 1024 * 1024;
const FULL = { code: 'copy_full' };
const ID = '00000000-0000-4000-8000-000000000001';
let now: number;
beforeEach(() => void (now = START));

describe('StartPauses', () => {
  it('waits longer after each failed start, and forgets after a good one', () => {
    const pauses = new StartPauses();
    expect(pauses.secondsLeft('a', now)).toBe(0);
    for (const seconds of [5, 10, 20, 40, 80, 160, 300, 300]) {
      pauses.failed('a', now);
      expect(pauses.secondsLeft('a', now)).toBe(seconds);
      expect(pauses.secondsLeft('a', now + 1)).toBe(seconds); // rounded up, so that a retry is never too early
      expect(pauses.secondsLeft('a', now + seconds * 1_000 - 1)).toBe(1);
      now += seconds * 1_000;
      expect(pauses.secondsLeft('a', now)).toBe(0);
    }
    expect(pauses.secondsLeft('b', now)).toBe(0);
    pauses.ready('a');
    pauses.failed('a', now);
    expect(pauses.secondsLeft('a', now)).toBe(5);
  });

  it('does not wait for hours after the clock was set back', () => {
    const pauses = new StartPauses();
    pauses.failed('a', now);
    expect(pauses.secondsLeft('a', now - 3_600_000)).toBe(0);
  });
});

describe('Faults', () => {
  it('keeps the last 100, the oldest first', () => {
    const faults = new Faults(() => now++);
    for (let number = 0; number < 103; number++) faults.add('copy_failed', ID);
    const recent = faults.recent();
    expect(recent).toHaveLength(100);
    expect(recent[0]).toEqual({ kind: 'copy_failed', copyId: ID, at: new Date(START + 3).toISOString() });
    expect(recent.at(-1)!.at).toBe(new Date(START + 102).toISOString());
    recent.length = 0;
    expect(faults.recent()).toHaveLength(100);
  });

  it('has one gate_unreachable for each outage, not for each question', async () => {
    const faults = new Faults(() => now);
    let silent = false;
    const gate = watchGate({
      state: async () => {
        if (silent) throw new ControllerError('gate_unreachable');
        return { boot: 'one', lastActive: {} };
      },
    }, faults);
    const ask = () => gate.state().then(() => true, () => false);
    expect(await ask()).toBe(true);
    for (const outage of [1, 2]) {
      silent = true;
      expect([await ask(), await ask(), await ask()]).toEqual([false, false, false]);
      expect(faults.recent()).toHaveLength(outage);
      silent = false;
      expect(await ask()).toBe(true);
    }
    expect(faults.recent()[0]).toEqual({ kind: 'gate_unreachable', copyId: null, at: new Date(START).toISOString() });
  });

  it('has one gate_unreachable for an outage, in whatever order the answers arrive', async () => {
    const faults = new Faults(() => now);
    const asked: PromiseWithResolvers<{ boot: string; lastActive: Record<string, string> }>[] = [];
    const gate = watchGate({ state: () => (asked.push(Promise.withResolvers()), asked.at(-1)!.promise) }, faults);
    const answers = Array.from({ length: 6 }, () => gate.state().then(() => true, () => false));
    const succeed = async (index: number) => {
      asked[index]!.resolve({ boot: 'one', lastActive: {} });
      expect(await answers[index]).toBe(true);
    };
    const fail = async (index: number) => {
      asked[index]!.reject(new ControllerError('gate_unreachable'));
      expect(await answers[index]).toBe(false);
    };
    await fail(1);
    await succeed(0); // from before the outage
    await fail(2);
    expect(faults.recent()).toHaveLength(1);
    await succeed(4);
    await fail(3); // from before the end of the outage
    expect(faults.recent()).toHaveLength(1);
    await fail(5);
    expect(faults.recent()).toHaveLength(2);
  });
});

describe('a CopyManager', () => {
  let socketsDir: string;
  let docker: FakeDocker;
  let manager: CopyManager;
  const gate = { state: async () => ({ boot: 'one', lastActive: {} }) };
  beforeEach(async () => {
    socketsDir = await mkdtemp(join(tmpdir(), 'nexus-'));
    docker = new FakeDocker(socketsDir, () => now);
    manager = new CopyManager({ token: TOKEN, socketsDir, docker, gate, now: () => now });
  });
  afterEach(async () => {
    await docker.close();
    await rm(socketsDir, { recursive: true });
  });
  const stateOf = async (settings: CopySettings) => (await manager.ensure(settings)).state;
  const paused = (retryAfter: number) => ({ code: 'start_paused', retryAfter });
  const faults = async () => (await manager.health()).faults.map(({ kind, copyId }) => [kind, copyId]);

  it('pauses only the copy that failed, until its next good start or a reset', async () => {
    const [bad, good] = [makeSettings(), makeSettings()];
    const start = vi.spyOn(docker, 'start').mockRejectedValueOnce(new ControllerError('docker_error'));
    await expect(manager.ensure(bad)).rejects.toMatchObject({ code: 'docker_error' });
    await expect(manager.ensure(bad)).rejects.toMatchObject(paused(5));
    now += 2_500;
    await expect(manager.ensure(bad)).rejects.toMatchObject(paused(3));
    expect(await stateOf(good)).toBe('ready');
    now += 2_500;
    start.mockResolvedValueOnce(); // runs, but nothing listens
    expect(await stateOf(bad)).toBe('failed');
    await expect(manager.ensure(bad)).rejects.toMatchObject(paused(10));
    expect((await manager.reset(bad)).state).toBe('ready');
    await manager.sleep(bad.copyId);
    expect(await stateOf(bad)).toBe('ready');
    await manager.sleep(bad.copyId);
    start.mockRejectedValueOnce(new ControllerError('docker_error'));
    await expect(manager.ensure(bad)).rejects.toMatchObject({ code: 'docker_error' });
    await expect(manager.ensure(bad)).rejects.toMatchObject(paused(5)); // from the beginning
    expect(await faults()).toEqual(Array(3).fill(['copy_failed', bad.copyId]));
  });

  it('counts a failed reset too, but no refused start', async () => {
    manager.places.setRules({ maxCopies: 1, idleSleepMinutes: 30 });
    const [running, bad] = [makeSettings(), makeSettings()];
    expect(await stateOf(running)).toBe('ready');
    for (let time = 0; time < 3; time++) await expect(manager.ensure(bad)).rejects.toMatchObject({ code: 'no_places' });
    expect(await faults()).toEqual([]);
    await manager.remove(running.copyId);
    vi.spyOn(docker, 'createVolume').mockRejectedValueOnce(new ControllerError('docker_error'));
    await expect(manager.reset(bad)).rejects.toMatchObject({ code: 'docker_error' });
    for (let time = 0; time < 3; time++) await expect(manager.ensure(bad)).rejects.toMatchObject(paused(5));
    expect(await faults()).toEqual([['copy_failed', bad.copyId]]);
    now += 5_000;
    expect(await stateOf(bad)).toBe('ready');
  });

  it('a reset does not wait for the pause, but only a good one ends it', async () => {
    const bad = makeSettings();
    const start = vi.spyOn(docker, 'start');
    const failOnce = () => start.mockRejectedValueOnce(new ControllerError('docker_error'));
    failOnce();
    await expect(manager.ensure(bad)).rejects.toMatchObject({ code: 'docker_error' });
    failOnce();
    await expect(manager.reset(bad)).rejects.toMatchObject({ code: 'docker_error' });
    await expect(manager.ensure(bad)).rejects.toMatchObject(paused(10));
    start.mockResolvedValueOnce(); // runs, but nothing listens
    expect((await manager.reset(bad)).state).toBe('failed');
    await expect(manager.ensure(bad)).rejects.toMatchObject(paused(20));
    expect((await manager.reset(bad)).state).toBe('ready');
    await manager.sleep(bad.copyId);
    failOnce();
    await expect(manager.ensure(bad)).rejects.toMatchObject({ code: 'docker_error' });
    await expect(manager.ensure(bad)).rejects.toMatchObject(paused(5));
  });

  it('never refuses a copy that runs and is ready because of a pause', async () => {
    const settings = makeSettings();
    await manager.ensure(settings);
    await manager.sleep(settings.copyId);
    // Docker starts the copy, but its answer is lost, and it cannot be stopped either.
    const start = docker.start.bind(docker);
    vi.spyOn(docker, 'start').mockImplementationOnce(async (container) => {
      await start(container);
      throw new ControllerError('docker_error');
    });
    vi.spyOn(docker, 'kill').mockRejectedValueOnce(new ControllerError('docker_error'));
    await expect(manager.ensure(settings)).rejects.toMatchObject({ code: 'docker_error' });
    const claim = vi.spyOn(manager.places, 'claim');
    expect(await stateOf(settings)).toBe('ready'); // at once
    expect(claim).not.toHaveBeenCalled(); // so it was not started again
  });

  it('a paused start takes no place', async () => {
    manager.places.setRules({ maxCopies: 1, idleSleepMinutes: 30 });
    const [bad, good] = [makeSettings(), makeSettings()];
    vi.spyOn(docker, 'start').mockRejectedValueOnce(new ControllerError('docker_error'));
    await expect(manager.ensure(bad)).rejects.toMatchObject({ code: 'docker_error' });
    const claim = vi.spyOn(manager.places, 'claim');
    await expect(manager.ensure(bad)).rejects.toMatchObject(paused(5));
    expect(claim).not.toHaveBeenCalled();
    expect(await stateOf(good)).toBe('ready');
  });

  it('starts other copies at once while one keeps failing', async () => {
    const bad = makeSettings();
    const start = docker.start.bind(docker);
    const stuck = Promise.withResolvers<void>();
    const starts = vi.spyOn(docker, 'start').mockImplementation(async (container) => {
      if (container.copyId !== bad.copyId) return start(container);
      await stuck.promise;
      throw new ControllerError('docker_error');
    });
    const failing = Promise.allSettled(Array.from({ length: 5 }, () => manager.ensure(bad)));
    await vi.waitFor(() => expect(starts).toHaveBeenCalledOnce());
    // While all five requests are under way, and after them.
    const others = () => Promise.all(Array.from({ length: 6 }, () => stateOf(makeSettings())));
    expect(await others()).toEqual(Array(6).fill('ready'));
    stuck.resolve();
    const codes = (await failing).map((result) => (result as PromiseRejectedResult).reason.code);
    expect(codes).toEqual(['docker_error', ...Array(4).fill('start_paused')]);
    expect(await others()).toEqual(Array(6).fill('ready'));
    expect(starts.mock.calls.filter(([{ copyId }]) => copyId === bad.copyId)).toHaveLength(1);
  });

  it('names the failed step and Docker status without any text from Docker', async () => {
    const log: LogEntry[] = [];
    const server = createController({
      copies: manager, gate: { setAccess: vi.fn(), revoke: vi.fn(), activity: vi.fn() }, places: manager.places, token: TOKEN,
      log: (entry) => log.push(entry),
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const failure = new ControllerError('docker_error', { dockerStatus: 500 });
    failure.cause = new Error(`secret ${FLAGS.C02}`);
    const cases: [string, () => unknown, object][] = [
      ['claim', () => vi.spyOn(docker, 'claimUsers').mockRejectedValueOnce(failure), { dockerStatus: 500 }],
      ['volume', () => vi.spyOn(docker, 'createVolume').mockRejectedValueOnce(failure), { dockerStatus: 500 }],
      ['container', () => vi.spyOn(docker, 'createContainer').mockRejectedValueOnce(failure), { dockerStatus: 500 }],
      ['start', () => vi.spyOn(docker, 'start').mockRejectedValueOnce(failure), { dockerStatus: 500 }],
      ['health', () => vi.spyOn(docker, 'start').mockResolvedValueOnce(), { state: 'failed' }],
    ];
    try {
      for (const [step, fail, expected] of cases) {
        const settings = makeSettings();
        const put = async () => {
          const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/copies/${settings.copyId}`, {
            method: 'PUT', headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(settings),
          });
          return { code: response.status, text: await response.text() };
        };
        fail();
        const { text } = await put();
        expect(text).not.toMatch(/secret|NEXUS|step|500/);
        const line = { time: expect.any(String), copyId: settings.copyId, action: 'ensure' };
        expect(log).toStrictEqual([{ ...line, state: 'docker_error', step, ...expected }]);
        log.length = 0;
        expect(await put()).toEqual({ code: 429, text: '{"error":"start_paused","retryAfter":5}' });
        expect(log).toStrictEqual([{ ...line, state: 'start_paused' }]);
        log.length = 0;
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  describe('that measures data', () => {
    it('stops only copies over 200 MB, running or asleep, and says so once', async () => {
      const [small, large, asleep] = [makeSettings(), makeSettings(), makeSettings()];
      for (const settings of [small, large, asleep]) await manager.ensure(settings);
      await manager.sleep(asleep.copyId);
      docker.sizes = new Map([[small.copyId, LIMIT], [large.copyId, LIMIT + 1], [asleep.copyId, LIMIT + 1]]);
      await manager.checkSizes();
      await manager.checkSizes();
      expect(docker.running).toEqual([small.copyId]);
      expect(await faults()).toEqual([['copy_full', large.copyId], ['copy_full', asleep.copyId]]);
      expect(await stateOf(small)).toBe('ready');
      for (const settings of [large, asleep]) {
        await expect(manager.ensure(settings)).rejects.toMatchObject(FULL);
        await expect(manager.ensure({ ...settings, seed: 'other' })).rejects.toMatchObject(FULL);
        expect((await manager.reset(settings)).state).toBe('ready');
        expect(await stateOf(settings)).toBe('ready');
      }
    });

    it('frees the place of a full copy', async () => {
      manager.places.setRules({ maxCopies: 1, idleSleepMinutes: 30 });
      const [full, next] = [makeSettings(), makeSettings()];
      await manager.ensure(full);
      docker.sizes.set(full.copyId, LIMIT + 1);
      await manager.checkSizes();
      expect(await stateOf(next)).toBe('ready');
    });

    it('stops a busy copy after the work that already runs, once, without delaying the others', async () => {
      const [busy, other] = [makeSettings(), makeSettings()];
      await manager.ensure(other);
      const start = docker.start.bind(docker);
      const wait = Promise.withResolvers<void>();
      vi.spyOn(docker, 'start').mockImplementationOnce(async (container) => (await wait.promise, start(container)));
      const entering = stateOf(busy);
      await vi.waitFor(() => expect(docker.start).toHaveBeenCalled());
      for (const { copyId } of [busy, other]) docker.sizes.set(copyId, LIMIT + 1);
      const checking = manager.checkSizes();
      await vi.waitFor(() => expect(docker.stopped).toEqual([other.copyId]));
      const find = vi.spyOn(docker, 'find');
      await manager.checkSizes(); // does not wait for the busy copy either
      const after = expect(manager.ensure(busy)).rejects.toMatchObject(FULL);
      wait.resolve();
      expect(await entering).toBe('ready');
      await Promise.all([checking, after]);
      expect(docker.stopped).toEqual([other.copyId, busy.copyId]);
      // Only for the one stop.
      expect(find.mock.calls.filter(([copyId]) => copyId === busy.copyId)).toHaveLength(1);
      expect(await faults()).toEqual([['copy_full', other.copyId], ['copy_full', busy.copyId]]);
    });

    it('stops a full copy although entries keep arriving', async () => {
      const settings = makeSettings();
      await manager.ensure(settings);
      docker.sizes.set(settings.copyId, LIMIT + 1);
      const enterAgainAndAgain = async () => {
        for (let time = 0; time < 100; time++) {
          try {
            await manager.ensure(settings);
          } catch (error) {
            return (error as ControllerError).code;
          }
        }
        return 'never refused';
      };
      // Two at once, so that one always runs or waits.
      const visitors = [enterAgainAndAgain(), enterAgainAndAgain()];
      await manager.checkSizes();
      expect(docker.running).toEqual([]);
      expect(await Promise.all(visitors)).toEqual(['copy_full', 'copy_full']);
      await manager.checkSizes();
      expect(await faults()).toEqual([['copy_full', settings.copyId]]);
      await expect(manager.ensure(settings)).rejects.toMatchObject(FULL);
    });

    /** The sizes of the fake Docker are there at once, but the stops may still wait. */
    const measured = () => new Promise((resolve) => setImmediate(resolve));

    /** A copy whose running entry waits for a slow health answer, with 50 more entries behind it. */
    const makeCrowd = async () => {
      const settings = makeSettings();
      await manager.ensure(settings);
      const answer = Promise.withResolvers<void>();
      const probed = vi.spyOn(docker, 'beforeAnswer').mockReturnValueOnce(answer.promise);
      const entering = stateOf(settings);
      await vi.waitFor(() => expect(probed).toHaveBeenCalledOnce());
      const crowd = Promise.allSettled(Array.from({ length: 50 }, () => manager.ensure(settings)))
        .then((results) => results.map((result) => (result.status === 'rejected' ? result.reason.code : result.value.state)));
      docker.sizes.set(settings.copyId, LIMIT + 1);
      return { settings, answer, probed, entering, crowd };
    };

    it('refuses every waiting entry without any work, so that the stop comes right after the running one', async () => {
      const { settings, answer, probed, entering, crowd } = await makeCrowd();
      const work = (['find', 'requireImage', 'claimUsers', 'start', 'isRunning', 'kill', 'stop'] as const)
        .map((name) => vi.spyOn(docker, name));
      const checking = manager.checkSizes();
      await measured();
      await expect(manager.ensure(settings)).rejects.toMatchObject(FULL); // at once, not in the queue
      expect(docker.running).toEqual([settings.copyId]);
      answer.resolve();
      expect(await entering).toBe('ready'); // just before the stop
      const probes = probed.mock.calls.length; // all by the running entry
      expect(await crowd).toEqual(Array(50).fill('copy_full'));
      await checking;
      expect(docker.running).toEqual([]);
      expect(probed).toHaveBeenCalledTimes(probes);
      expect(probes).toBe(2);
      // Only the stop asked Docker for anything.
      expect(work.map((call) => call.mock.calls.length)).toEqual([1, 0, 0, 0, 0, 0, 1]);
      await manager.checkSizes();
      expect(await faults()).toEqual([['copy_full', settings.copyId]]);
    });

    it('still resets a full copy behind many entries, and does not take the new one for full', async () => {
      const { settings, answer, entering, crowd } = await makeCrowd();
      const resetting = manager.reset(settings);
      const checking = manager.checkSizes();
      await measured();
      await expect(manager.ensure(settings)).rejects.toMatchObject(FULL);
      answer.resolve();
      expect(await entering).toBe('ready');
      expect(await crowd).toEqual(Array(50).fill('copy_full'));
      expect((await resetting).state).toBe('ready');
      await checking;
      expect(await stateOf(settings)).toBe('ready');
      expect(docker.running).toEqual([settings.copyId]);
      expect(docker.stopped).toEqual([]);
      expect(await faults()).toEqual([]);
    });

    it.each(['reset', 'delete'])('does not stop the new copy after a %s that came first', async (change) => {
      const settings = makeSettings();
      await manager.ensure(settings);
      docker.sizes.set(settings.copyId, LIMIT + 1);
      const stop = docker.stop.bind(docker);
      const wait = Promise.withResolvers<void>();
      vi.spyOn(docker, 'stop').mockImplementationOnce(async (container) => (await wait.promise, stop(container)));
      const sleeping = manager.sleep(settings.copyId);
      await vi.waitFor(() => expect(docker.stop).toHaveBeenCalled());
      const changing = change === 'reset' ? manager.reset(settings) : manager.remove(settings.copyId);
      const checking = manager.checkSizes();
      wait.resolve();
      await Promise.all([sleeping, changing]);
      const entering = stateOf(settings);
      await checking;
      expect(await entering).toBe('ready');
      expect(docker.running).toEqual([settings.copyId]);
      expect(await faults()).toEqual([]);
      docker.sizes.set(settings.copyId, LIMIT + 1);
      await manager.checkSizes();
      expect(docker.running).toEqual([]);
    });

    it('does not stop the new copy of a rebuild that already runs', async () => {
      const settings = makeSettings();
      await manager.ensure(settings);
      docker.sizes.set(settings.copyId, LIMIT + 1);
      const wait = Promise.withResolvers<void>();
      const asked = vi.spyOn(docker, 'requireImage').mockImplementationOnce(async (image) => (await wait.promise, image));
      const changed = { ...settings, seed: 'other' };
      const rebuilding = stateOf(changed);
      await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
      const checking = manager.checkSizes();
      await measured();
      await expect(manager.ensure(changed)).rejects.toMatchObject(FULL);
      wait.resolve();
      expect(await rebuilding).toBe('ready');
      await checking;
      expect(await stateOf(changed)).toBe('ready');
      expect(docker.stopped).toEqual([]);
      expect(await faults()).toEqual([]);
    });

    it('does not take data without a container for a full copy', async () => {
      const settings = makeSettings();
      await manager.ensure(settings);
      await docker.removeContainer(docker.containers.get(settings.copyId)!);
      docker.sizes.set(settings.copyId, LIMIT + 1);
      await manager.checkSizes();
      expect(await faults()).toEqual([]);
      expect(await stateOf(settings)).toBe('ready');
    });

    it('tries again to stop a full copy, even when it holds less by then', async () => {
      const settings = makeSettings();
      await manager.ensure(settings);
      docker.sizes.set(settings.copyId, LIMIT + 1);
      vi.spyOn(docker, 'stop').mockRejectedValueOnce(new ControllerError('docker_error'));
      await expect(manager.checkSizes()).rejects.toMatchObject({ code: 'docker_error' });
      docker.sizes.set(settings.copyId, 0);
      await manager.checkSizes();
      expect(docker.running).toEqual([]);
      await expect(manager.ensure(settings)).rejects.toMatchObject(FULL);
      expect(await faults()).toEqual([['copy_full', settings.copyId]]);
    });

    it('says that a copy is full, even during a pause', async () => {
      const settings = makeSettings();
      await manager.ensure(settings);
      await manager.sleep(settings.copyId);
      vi.spyOn(docker, 'start').mockRejectedValueOnce(new ControllerError('docker_error'));
      await expect(manager.ensure(settings)).rejects.toMatchObject({ code: 'docker_error' });
      await expect(manager.ensure(settings)).rejects.toMatchObject(paused(5));
      docker.sizes.set(settings.copyId, LIMIT + 1);
      await manager.checkSizes();
      await expect(manager.ensure(settings)).rejects.toMatchObject(FULL);
    });

    it('does not use a size from before a reset', async () => {
      const settings = makeSettings();
      await manager.ensure(settings);
      const measured = Promise.withResolvers<Map<string, number>>();
      vi.spyOn(docker, 'dataSizes').mockReturnValueOnce(measured.promise);
      const checking = manager.checkSizes();
      await manager.reset(settings);
      measured.resolve(new Map([[settings.copyId, LIMIT + 1]]));
      await checking;
      expect(await stateOf(settings)).toBe('ready');
      expect(docker.running).toEqual([settings.copyId]);
      expect(await faults()).toEqual([]);
    });

    it('does not overlap itself, and works again after a failure', async () => {
      const wait = Promise.withResolvers<Map<string, number>>();
      const sizes = vi.spyOn(docker, 'dataSizes').mockReturnValueOnce(wait.promise);
      const first = manager.checkSizes();
      await manager.checkSizes();
      expect(sizes).toHaveBeenCalledOnce();
      wait.reject(new ControllerError('docker_error'));
      await expect(first).rejects.toMatchObject({ code: 'docker_error' });
      await manager.checkSizes();
      expect(sizes).toHaveBeenCalledTimes(2);
    });

    it('refuses entry to a full copy that Docker cannot stop, handles the others, and tries again', async () => {
      const [stubborn, other] = [makeSettings(), makeSettings()];
      for (const { copyId } of [stubborn, other]) docker.sizes.set(copyId, LIMIT + 1);
      for (const settings of [stubborn, other]) await manager.ensure(settings);
      vi.spyOn(docker, 'stop').mockRejectedValueOnce(new ControllerError('docker_error'));
      await expect(manager.checkSizes()).rejects.toMatchObject({ code: 'docker_error' });
      expect(docker.running).toEqual([stubborn.copyId]);
      await expect(manager.ensure(stubborn)).rejects.toMatchObject(FULL);
      await manager.checkSizes();
      expect(docker.running).toEqual([]);
      expect(await faults()).toHaveLength(2);
    });

    const failure = new ControllerError('docker_error');

    it('has one size_unknown for each outage of the measuring, not for each round', async () => {
      await manager.ensure(makeSettings());
      const sizes = vi.spyOn(docker, 'dataSizes');
      for (const outage of [1, 2]) {
        for (let round = 0; round < 3; round++) {
          sizes.mockRejectedValueOnce(failure);
          await expect(manager.checkSizes()).rejects.toMatchObject({ code: 'docker_error' });
        }
        expect(await faults()).toEqual(Array(outage).fill(['size_unknown', null]));
        await manager.checkSizes();
      }
      vi.spyOn(docker, 'withData').mockRejectedValueOnce(failure);
      await expect(manager.checkSizes()).rejects.toMatchObject({ code: 'docker_error' });
      expect(await faults()).toHaveLength(3);
    });

    it('tries again to stop a copy known to be full, even when the measuring fails', async () => {
      const settings = makeSettings();
      await manager.ensure(settings);
      docker.sizes.set(settings.copyId, LIMIT + 1);
      vi.spyOn(docker, 'stop').mockRejectedValueOnce(failure);
      await expect(manager.checkSizes()).rejects.toMatchObject({ code: 'docker_error' });
      expect(docker.running).toEqual([settings.copyId]);
      vi.spyOn(docker, 'dataSizes').mockRejectedValueOnce(failure);
      await expect(manager.checkSizes()).rejects.toMatchObject({ code: 'docker_error' }); // still logged
      expect(docker.running).toEqual([]);
      expect(await faults()).toEqual([['copy_full', settings.copyId], ['size_unknown', null]]);
    });

    it('has one size_unknown for a copy that Docker leaves out, until it is measured again', async () => {
      const [left, measuredCopy] = [makeSettings(), makeSettings()];
      for (const settings of [left, measuredCopy]) await manager.ensure(settings);
      const unknown = ['size_unknown', left.copyId];
      docker.unmeasured.add(left.copyId);
      for (let round = 0; round < 3; round++) await manager.checkSizes();
      expect(await faults()).toEqual([unknown]);
      expect(await stateOf(left)).toBe('ready'); // told, not punished
      await manager.reset(left);
      await manager.checkSizes();
      expect(await faults()).toEqual([unknown]); // nobody has measured it since
      docker.unmeasured.clear();
      await manager.checkSizes();
      docker.unmeasured.add(left.copyId);
      await manager.checkSizes();
      expect(await faults()).toEqual([unknown, unknown]);
      await manager.remove(left.copyId);
      await manager.ensure(left); // another copy, with the same ID
      await manager.checkSizes();
      expect(await faults()).toEqual([unknown, unknown, unknown]);
    });

    it.each<[string, (settings: CopySettings) => Promise<unknown>]>([
      ['reset', (settings) => manager.reset(settings)],
      ['deleted', (settings) => manager.remove(settings.copyId)],
      ['rebuilt', (settings) => manager.ensure({ ...settings, seed: 'other' })],
    ])('says nothing about a copy that is %s while Docker measures', async (_name, change) => {
      const settings = makeSettings();
      await manager.ensure(settings);
      const sizes = Promise.withResolvers<Map<string, number>>();
      const asked = vi.spyOn(docker, 'dataSizes').mockReturnValueOnce(sizes.promise);
      const checking = manager.checkSizes();
      await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
      await change(settings);
      sizes.resolve(new Map());
      await checking;
      expect(await faults()).toEqual([]);
    });

    it('says nothing about a copy whose data goes just as Docker answers', async () => {
      const settings = makeSettings();
      await manager.ensure(settings);
      const sizes = Promise.withResolvers<Map<string, number>>();
      const asked = vi.spyOn(docker, 'dataSizes').mockReturnValueOnce(sizes.promise);
      const checking = manager.checkSizes();
      await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
      // Docker has removed the volume, but its answer to that arrives later than the sizes.
      const remove = docker.removeVolume.bind(docker);
      const answer = Promise.withResolvers<void>();
      const removed = vi.spyOn(docker, 'removeVolume')
        .mockImplementationOnce(async (volume) => (await remove(volume), answer.promise));
      const removing = manager.remove(settings.copyId);
      await vi.waitFor(() => expect(removed).toHaveBeenCalledOnce());
      sizes.resolve(new Map());
      await checking;
      answer.resolve();
      await removing;
      expect(await faults()).toEqual([]);
    });

    it('says nothing about a copy that is made while Docker measures', async () => {
      const settings = makeSettings();
      // The old data is gone before the measuring begins, and the new data comes only after Docker has looked.
      const create = docker.createVolume.bind(docker);
      const looked = Promise.withResolvers<void>();
      const creating = vi.spyOn(docker, 'createVolume')
        .mockImplementationOnce(async (...args) => (await looked.promise, create(...args)));
      const entering = stateOf(settings);
      await vi.waitFor(() => expect(creating).toHaveBeenCalledOnce());
      const sizes = Promise.withResolvers<Map<string, number>>();
      const asked = vi.spyOn(docker, 'dataSizes').mockReturnValueOnce(sizes.promise);
      const checking = manager.checkSizes();
      await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
      looked.resolve();
      expect(await entering).toBe('ready');
      sizes.resolve(new Map());
      await checking;
      expect(await faults()).toEqual([]);
    });

    it('forgets a deleted copy', async () => {
      const settings = makeSettings();
      await manager.ensure(settings);
      docker.sizes.set(settings.copyId, LIMIT + 1);
      await manager.checkSizes();
      await manager.remove(settings.copyId);
      expect(await stateOf(settings)).toBe('ready');
    });
  });

  describe('asked for its health', () => {
    it('gives capacity, memory of the computer and the start of the gateway', async () => {
      manager.places.setRules({ maxCopies: 7, idleSleepMinutes: 30 });
      const [awake, asleep] = [makeSettings(), makeSettings()];
      for (const settings of [awake, asleep]) await manager.ensure(settings);
      await manager.sleep(asleep.copyId);
      const health = labHealthSchema.parse(await manager.health());
      expect(health).toMatchObject({ status: 'ok', gateBoot: 'one', running: 1, maxCopies: 7, faults: [], orphans: [] });
      expect(health.freeMemoryBytes).toBeGreaterThan(1024 * 1024);
    });

    it('is degraded without the gateway, with one fault', async () => {
      const silent = new CopyManager({ token: TOKEN, socketsDir, docker, now: () => now }); // has no gateway
      for (let time = 0; time < 2; time++) {
        expect(await silent.health()).toMatchObject({
          status: 'degraded', gateBoot: null, faults: [{ kind: 'gate_unreachable', copyId: null }],
        });
      }
    });

    it.each<[string, () => Promise<never>]>([
      ['fails', () => Promise.reject(new ControllerError('docker_error'))],
      ['hangs', () => new Promise(() => {})],
    ])('is degraded within a few seconds when Docker %s, with the last known numbers', async (_name, survey) => {
      await manager.ensure(makeSettings());
      expect((await manager.health()).running).toBe(1);
      vi.spyOn(docker, 'survey').mockImplementation(survey);
      const started = performance.now();
      expect(await manager.health()).toMatchObject({ status: 'degraded', gateBoot: 'one', running: 1 });
      expect(performance.now() - started).toBeLessThan(4_000);
    });

    it('answers within a few seconds when the gateway hangs', async () => {
      const slow = new CopyManager({ token: TOKEN, socketsDir, docker, gate: { state: () => new Promise(() => {}) }, now: () => now });
      const answer = await Promise.race([slow.health(), sleep(4_000)]);
      expect(answer).toMatchObject({ status: 'degraded', gateBoot: null });
    });

    it('lists no volume of a copy that is being built or removed', async () => {
      const settings = makeSettings();
      const create = docker.createContainer.bind(docker);
      const wait = Promise.withResolvers<void>();
      vi.spyOn(docker, 'createContainer').mockImplementationOnce(async (...args) => (await wait.promise, create(...args)));
      const entering = stateOf(settings);
      await vi.waitFor(() => expect(docker.createContainer).toHaveBeenCalled());
      expect((await docker.survey()).loose).toHaveLength(1);
      expect((await manager.health()).orphans).toEqual([]);
      wait.resolve();
      expect(await entering).toBe('ready');
      await docker.removeContainer(docker.containers.get(settings.copyId)!);
      expect((await manager.health()).orphans).toEqual([settings.copyId]);
      expect((await docker.find(settings.copyId)).volume).toBeDefined(); // only listed
    });
  });
});
