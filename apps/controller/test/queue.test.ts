import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { KeyedQueue, Slots } from '../src/queue.ts';

describe('KeyedQueue', () => {
  it('runs tasks with the same key in order, even after a failure', async () => {
    const queue = new KeyedQueue();
    const events: string[] = [];
    const task = (name: string, ms: number, fails = false) => async () => {
      events.push(`${name} starts`);
      await sleep(ms);
      events.push(`${name} ends`);
      if (fails) throw new Error(name);
      return name;
    };
    const first = queue.run('a', task('first', 20, true));
    const second = queue.run('a', task('second', 1));
    await expect(first).rejects.toThrow('first');
    await expect(second).resolves.toBe('second');
    expect(events).toEqual(['first starts', 'first ends', 'second starts', 'second ends']);
  });

  it('runs tasks with different keys in parallel', async () => {
    const queue = new KeyedQueue();
    const { promise, resolve } = Promise.withResolvers<void>();
    const waiting = queue.run('a', () => promise);
    await queue.run('b', async () => resolve());
    await waiting;
  });

  it('counts the tasks of a key that run or wait', async () => {
    const queue = new KeyedQueue();
    const { promise, resolve } = Promise.withResolvers<void>();
    const first = queue.run('a', () => promise);
    const second = queue.run('a', () => Promise.reject(new Error('second')));
    expect([queue.count('a'), queue.count('b')]).toEqual([2, 0]);
    resolve();
    await first;
    expect(queue.count('a')).toBe(1);
    await expect(second).rejects.toThrow('second');
    expect(queue.count('a')).toBe(0);
  });
});

describe('Slots', () => {
  it('never runs more tasks than it has slots, and frees the slot of a failed task', async () => {
    const slots = new Slots(4);
    let running = 0;
    let most = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, index) =>
        slots.run(async () => {
          most = Math.max(most, ++running);
          await sleep(5);
          running--;
          if (index % 2) throw new Error('failed');
        }),
      ),
    );
    expect(most).toBe(4);
    expect(running).toBe(0);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(6);
  });
});
