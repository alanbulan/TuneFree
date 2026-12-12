import { expect, test, type Page } from '@playwright/test';
import { GD_MUSIC_SCRIPT } from '../src/core/services/sources/builtin/gdMusicScript';
import type { SandboxToHostMessage } from '../src/core/services/sources/protocol';
import { buildRuntimeSource } from '../src/core/services/sources/runtime/runtimeSource';

const runScript = (page: Page, code: string, responses: string[]) => page.evaluate(({ script, bodies }) => {
  const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
  const worker = new Worker(url);
  const actions = [
    { source: 'joox', action: 'search', info: { keyword: '歌曲' } },
    { source: 'wy', action: 'musicUrl', info: { musicInfo: { id: '42' }, type: 'flac' } },
  ];
  const methods: string[] = [];
  const results: unknown[] = [];
  return new Promise<{ methods: string[]; results: unknown[] }>((resolve, reject) => {
    worker.onerror = (error) => reject(new Error(error.message));
    worker.onmessage = ({ data }: MessageEvent<SandboxToHostMessage>) => {
      if (data.kind === 'error' || data.kind === 'load-error' || data.kind === 'invoke-error') {
        reject(new Error(data.message));
      } else if (data.kind === 'request') {
        const bodyBase64 = bodies[methods.length];
        if (!bodyBase64) return reject(new Error('Unexpected upstream request'));
        methods.push(data.payload.method);
        worker.postMessage({ kind: 'reply', callId: data.callId, envelope: {
          status: 200, statusText: 'OK', headers: {}, bodyBase64,
        } }, []);
      } else if (data.kind === 'loaded' || data.kind === 'invoke-result') {
        if (data.kind === 'invoke-result') results.push(data.result);
        if (results.length === actions.length) return resolve({ methods, results });
        worker.postMessage({
          kind: 'invoke', callId: String(results.length), event: 'request', payload: actions[results.length],
        }, []);
      }
    };
  }).finally(() => {
    worker.terminate();
    URL.revokeObjectURL(url);
  });
}, { script: buildRuntimeSource({ appVersion: 'test', code }), bodies: responses });

test('GD Worker 搜索识别 GB18030，播放解析复用时间同步', async ({ page }) => {
  const track = Buffer.concat([Buffer.from('[{"id":42,"name":"'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('"}]')]);
  const result = await runScript(page, GD_MUSIC_SCRIPT, [
    Buffer.from('1789380000').toString('base64'), track.toString('base64'),
    Buffer.from('{"url":"https://cdn.invalid/file.flac"}').toString('base64'),
  ]);
  expect(result.methods).toEqual(['GET', 'POST', 'POST']);
  expect(result.results).toMatchObject([[{ id: '42', name: '中文' }], 'https://cdn.invalid/file.flac']);
});

test('旧版 LX Worker 仍能读取自动解析结果和原始字节', async ({ page }) => {
  const result = await runScript(page, `
    lx.on('request', ({ action }) => new Promise((resolve, reject) => {
      lx.request('https://fixture.invalid/' + action, {}, (error, response) => {
        if (error) reject(error);
        else resolve(action === 'search' ? response.body : response.raw.toString('hex'));
      });
    }));
  `, [Buffer.from('[{"id":"42","name":"中文"}]').toString('base64'), Buffer.from([0, 0xff, 0x80]).toString('base64')]);
  expect(result.methods).toEqual(['GET', 'GET']);
  expect(result.results).toEqual([[{ id: '42', name: '中文' }], '00ff80']);
});
