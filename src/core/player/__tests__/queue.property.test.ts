import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { propertyConfig } from '../../__tests__/propertyConfig';
import { getSongKey } from '../../types';
import {
  getNextQueueIndex, getPrevQueueIndex, syncShuffleOrder,
} from '../../contexts/playerQueue';
import { resolveNextPlayableIndex, resolveQueueStepIndex } from '../queueNavigation';
import { createRuntimeDouble, song } from './playerTestDoubles';

const ids = fc.uniqueArray(fc.string({ minLength: 1, maxLength: 30 }), { maxLength: 80 });

describe('queue properties', () => {
  it('distinguishes one delimiter-bearing identity from two queue entries', () => {
    fc.assert(fc.property(fc.string(), fc.string(), (a, b) => {
      const split = [song(a), song(b)];
      const joined = [song(`${a}|${split[1].source}:${b}`)];
      const order = syncShuffleOrder(syncShuffleOrder(null, joined), split);
      expect(new Set(order.keys)).toEqual(new Set(split.map(getSongKey)));
    }), propertyConfig);
  });

  it('reconciles in-place identity changes, numeric IDs and queue permutations', () => {
    fc.assert(fc.property(fc.integer(), fc.string(), fc.string(), (id, source, suffix) => {
      const queue = [song(String(id), { source }), song(`other:${suffix}`)];
      const first = syncShuffleOrder(null, queue);
      queue[0].id = id;
      expect(syncShuffleOrder(first, queue)).toBe(first);
      queue[0].id = `${id}:${suffix}`;
      queue[0].source = `${source}%`;
      const changed = syncShuffleOrder(first, queue);
      expect(new Set(changed.keys)).toEqual(new Set(queue.map(getSongKey)));
      [queue[0], queue[1]] = [queue[1], queue[0]];
      const reversed = syncShuffleOrder(changed, queue);
      expect(reversed.keys).toEqual(changed.keys);
      queue.pop();
      expect(syncShuffleOrder(reversed, queue).keys).toEqual([getSongKey(queue[0])]);
    }), propertyConfig);
  });

  it('starts previous at the last entry when the current song is absent', () => {
    fc.assert(fc.property(ids, (values) => {
      const queue = values.map(value => song(value));
      expect(getPrevQueueIndex(queue, null, 'sequence') === queue.length - 1).toBe(true);
      expect(getNextQueueIndex(queue, null, 'sequence')).toBe(queue.length ? 0 : -1);
    }), propertyConfig);
  });

  it('next and previous are inverses and preload agrees with playback', () => {
    fc.assert(fc.property(ids, fc.nat(), fc.constantFrom('sequence', 'loop', 'shuffle'),
      (values, position, mode) => {
        if (!values.length) return;
        const queue = values.map(value => song(value));
        const { refs } = createRuntimeDouble({ queue });
        refs.playMode.current = mode;
        const start = position % queue.length;
        const next = resolveQueueStepIndex(refs, queue[start], 1);
        expect(resolveQueueStepIndex(refs, queue[start], 1)).toBe(next);
        expect(resolveQueueStepIndex(refs, queue[next], -1)).toBe(start);
      }), propertyConfig);
  });

  it('reconciliation preserves surviving shuffle order and covers new membership once', () => {
    fc.assert(fc.property(ids, ids, (before, after) => {
      const order = syncShuffleOrder(null, before.map(value => song(value)));
      const queue = after.map(value => song(value));
      const next = syncShuffleOrder(order, queue);
      const members = new Set(queue.map(getSongKey));
      const retained = order.keys.filter(key => members.has(key));
      expect(next.keys.slice(0, retained.length)).toEqual(retained);
      expect([...next.keys].sort()).toEqual([...members].sort());
      expect(syncShuffleOrder(next, queue.map(value => ({ ...value, url: 'updated' })))).toBe(next);
    }), propertyConfig);
  });

  it('finds the first unfailed entry within one cycle, including duplicate identities', () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 0, max: 20 }), { maxLength: 80 }),
      fc.array(fc.integer({ min: 0, max: 20 })), fc.nat(),
      fc.constantFrom('sequence', 'loop', 'shuffle'),
      (values, failures, position, mode) => {
        const queue = values.map(id => song(String(id)));
        const current = queue.length ? queue[position % queue.length] : song('missing');
        const { refs } = createRuntimeDouble({ queue });
        refs.playMode.current = mode;
        const failed = new Set(failures.map(id => getSongKey(song(String(id)))));
        if (mode === 'shuffle') resolveQueueStepIndex(refs, current, 1);
        const keys = refs.shuffleOrder.current?.keys ?? queue.map(getSongKey);
        const cursor = keys.indexOf(getSongKey(current));
        const traversal = [...keys.slice(cursor + 1), ...keys.slice(0, cursor + 1)];
        const expected = traversal.find(key => !failed.has(key));
        const index = resolveNextPlayableIndex(refs, current, failed);
        expect(index < 0 ? undefined : getSongKey(queue[index])).toBe(expected);
        expect(queue.map(value => value.id)).toEqual(values.map(String));
      }), propertyConfig);
  });
});
