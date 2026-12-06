import { expect, it } from 'vitest';
import { decideRecovery, type RecoveryStage, type RecoveryTrigger } from '../playbackRecovery';

it('exhausts all recovery input classes without repeats, ineligible retries or escaping the terminal state', () => {
  const stages: RecoveryStage[] = ['initial', 'corsCompatRetry', 'cacheRefresh', 'qualityFallback', 'songSkip', 'failed'];
  const triggers: RecoveryTrigger[] = ['mediaError', 'playRejected', 'missingUrl'];
  for (const stage of stages) for (const trigger of triggers) {
    for (const quality of ['128k', '320k', 'flac', 'flac24bit', 'unknown']) {
      for (const canRetryWithoutCors of [true, false, undefined]) {
        const context = { quality, canRetryWithoutCors };
        let current = stage;
        const visited = new Set<RecoveryStage>();
        for (let step = 0; step < stages.length; step += 1) {
          const next = decideRecovery(current, trigger, context);
          if (current === 'failed') {
            expect(next).toEqual({ nextStage: 'failed', action: 'giveUp' });
            break;
          }
          expect(stages.indexOf(next.nextStage)).toBeGreaterThan(stages.indexOf(current));
          expect(visited.has(next.nextStage)).toBe(false);
          if (next.action === 'retryNoCors') {
            expect(canRetryWithoutCors).toBe(true);
            expect(trigger).not.toBe('missingUrl');
          }
          if (next.action === 'retryRefresh') expect(trigger).not.toBe('missingUrl');
          if (next.action === 'downgradeQuality') expect(quality).not.toBe('128k');
          visited.add(next.nextStage);
          current = next.nextStage;
        }
        expect(current).toBe('failed');
      }
    }
  }
});
