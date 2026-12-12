import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../__tests__/deferred';
import { recordFailure, resetCircuits } from '../circuitBreaker';
import { createLxProvider } from '../lxProvider';
import type { LxSourceDeclaration } from '../protocol';
import type { LxSandbox, SandboxCallOutcome } from '../workerHost';
import { parseLyrics } from '../../../utils/lyrics';

interface CallRecord {
  source: string;
  action: string;
  info: Record<string, unknown>;
}

const createSandboxStub = (
  responder: (record: CallRecord) => SandboxCallOutcome | Promise<SandboxCallOutcome>,
) => {
  const calls: CallRecord[] = [];
  const sandbox = {
    calls,
    call: vi.fn(async (source: string, action: string, info: Record<string, unknown>) => {
      const record = { source, action, info };
      calls.push(record);
      return responder(record);
    }),
  };
  return sandbox as unknown as LxSandbox & { calls: CallRecord[] };
};

const urlOutcome = (url: unknown): SandboxCallOutcome => ({ ok: true, result: url, error: '' });

const createProvider = (
  sandbox: LxSandbox,
  declaration: LxSourceDeclaration,
  overrides: { nameMatchFallback?: boolean; metadataRequiresUrl?: boolean } = {},
) =>
  createLxProvider({
    scriptId: 'script-1',
    scriptName: '测试音源',
    appPlatform: 'kuwo',
    lxPlatform: 'kw',
    declaration,
    sandbox,
    nameMatchFallback: overrides.nameMatchFallback ?? false,
    metadataRequiresUrl: overrides.metadataRequiresUrl,
  });

const request = (overrides: Record<string, unknown> = {}) => ({
  platform: 'kuwo',
  id: 7,
  quality: '320k',
  name: '歌名',
  artist: '歌手',
  album: '专辑',
  ...overrides,
});

describe('lxProvider', () => {
  afterEach(() => resetCircuits());

  it('暴露标识与平台能力', () => {
    const provider = createProvider(createSandboxStub(() => urlOutcome('u')), {});
    expect(provider.kind).toBe('lx');
    expect(provider.id).toBe('lx:script-1:kw');
    expect(provider.label).toBe('测试音源');
    expect(provider.platforms).toEqual(['kuwo']);
  });

  it('解析 URL：字符串与对象结果都认，并命中缓存', async () => {
    const sandbox = createSandboxStub((record) =>
      urlOutcome(record.info.type === 'flac' ? { url: 'https://cdn.test/flac.mp3' } : 'https://cdn.test/320.mp3'),
    );
    const provider = createProvider(sandbox, { qualitys: ['128k', '320k', 'flac'] });

    await expect(provider.getUrl!(request())).resolves.toBe('https://cdn.test/320.mp3');
    await expect(provider.getUrl!(request())).resolves.toBe('https://cdn.test/320.mp3');
    expect(sandbox.calls).toHaveLength(1);
    expect(sandbox.calls[0]).toMatchObject({
      source: 'kw',
      action: 'musicUrl',
      info: { type: '320k', musicInfo: { songmid: '7', name: '歌名', singer: '歌手' } },
    });

    // forceRefresh 重新请求。
    await provider.getUrl!(request({ forceRefresh: true, quality: 'flac' }));
    expect(sandbox.calls).toHaveLength(2);
    expect(sandbox.calls[1].info.type).toBe('flac');
  });

  it('请求音质不在声明内时按降级顺序挑选', async () => {
    const sandbox = createSandboxStub(() => urlOutcome('https://cdn.test/song.mp3'));
    const provider = createProvider(sandbox, { qualitys: ['128k', '320k'] });
    await provider.getUrl!(request({ quality: 'flac24bit' }));
    expect(sandbox.calls[0].info.type).toBe('320k');
  });

  it('播放、在途预加载和缓存命中都能读到已协商的同一档位', async () => {
    const pending = deferred<SandboxCallOutcome>();
    const sandbox = createSandboxStub(() => pending.promise);
    const provider = createProvider(sandbox, { qualitys: ['128k'] });
    const callbacks = [vi.fn(), vi.fn(), vi.fn()];
    const resolve = (index: number) => provider.getUrl!(request({ onResolvedQuality: callbacks[index] }));
    const preload = resolve(0);
    const play = resolve(1);
    pending.resolve(urlOutcome('https://cdn.test/audio'));
    await Promise.all([preload, play]);
    await resolve(2);
    expect(sandbox.calls).toHaveLength(1);
    expect(sandbox.calls[0].info.type).toBe('128k');
    for (const callback of callbacks) expect(callback.mock.calls).toEqual([['128k']]);
  });

  it.each([
    [{ bitrate: 128000 }, '128k'],
    [{ quality: 'FLAC' }, 'flac'],
    [{ quality: 'Hi-Res' }, 'flac24bit'],
    [{ quality: 'other', br: '999' }, '320k'],
  ] as const)('显式音质优先，无法识别时沿用脚本协商档位 %o', async (report, expected) => {
    const sandbox = createSandboxStub(() => urlOutcome({ url: 'https://cdn.test/audio', ...report }));
    const provider = createProvider(sandbox, { qualitys: ['320k'] });
    const onResolvedQuality = vi.fn();
    await provider.getUrl!(request({ onResolvedQuality }));
    expect(onResolvedQuality).toHaveBeenCalledWith(expected);
  });

  it('未经媒体核验的缓存不会用于严格播放解析', async () => {
    const url = 'https://cdn.test/preview.mp3';
    const sandbox = createSandboxStub(() => urlOutcome(url));
    const provider = createProvider(sandbox, {});
    await expect(provider.getUrl!(request())).resolves.toBe(url);
    sandbox.call = vi.fn(async (_source, _action, _info, options) => {
      await options?.verifyMusicUrl?.(url);
      return { ok: false, mediaRejected: true, result: null, error: '只有试听' };
    });
    const verifyMedia = vi.fn(async () => 60);
    await expect(provider.getUrl!(request({ verifyMedia, durationSeconds: 260 }))).rejects.toThrow('只有试听');
    expect(verifyMedia).toHaveBeenCalledWith(url, 260, undefined);
  });

  it('声明的音质列表为空或未声明 musicUrl 时直接返回 null', async () => {
    const empty = createSandboxStub(() => urlOutcome('u'));
    expect(await createProvider(empty, { qualitys: [] }).getUrl!(request())).toBeNull();
    expect(empty.calls).toHaveLength(0);

    const noAction = createSandboxStub(() => urlOutcome('u'));
    expect(await createProvider(noAction, { actions: ['lyric'] }).getUrl!(request())).toBeNull();
    expect(noAction.calls).toHaveLength(0);
  });

  it('空值和畸形地址不能成为解析成功，脚本报错保持原原因', async () => {
    const emptyResult = createSandboxStub(() => urlOutcome(null));
    await expect(createProvider(emptyResult, {}).getUrl!(request())).rejects.toThrow('解析结果格式错误');

    const objectWithoutUrl = createSandboxStub(() => urlOutcome({ lyric: 'x' }));
    await expect(createProvider(objectWithoutUrl, {}).getUrl!(request())).rejects.toThrow('解析结果格式错误');
    for (const value of ['接口维护中', 'ftp://cdn.test/song.mp3', { url: '/relative.mp3' }]) {
      await expect(createProvider(createSandboxStub(() => urlOutcome(value)), {}).getUrl!(request()))
        .rejects.toThrow('解析结果格式错误');
    }

    const failing = createSandboxStub(() => ({ ok: false, result: null, error: '源接口 500' }));
    await expect(createProvider(failing, {}).getUrl!(request())).rejects.toThrow('源接口 500');

    const failingWithoutMessage = createSandboxStub(() => ({ ok: false, result: null, error: '' }));
    await expect(createProvider(failingWithoutMessage, {}).getUrl!(request())).rejects.toThrow('音源解析失败');
  });

  it('缺少 id 时只有开启按歌名匹配才继续', async () => {
    const sandbox = createSandboxStub(() => urlOutcome('https://cdn.test/song.mp3'));
    const strict = createProvider(sandbox, {});
    expect(await strict.getUrl!(request({ id: '' }))).toBeNull();
    expect(sandbox.calls).toHaveLength(0);

    const loose = createProvider(sandbox, {}, { nameMatchFallback: true });
    await expect(loose.getUrl!(request({ id: '' }))).resolves.toBe('https://cdn.test/song.mp3');
    expect(loose.nameMatch).toBe(true);
  });

  it('按歌名匹配的缓存区分歌名、歌手和专辑', async () => {
    const sandbox = createSandboxStub(({ info }) => {
      const meta = info.musicInfo as { name: string; singer: string; albumName: string };
      return urlOutcome(`https://cdn.test/${meta.name}/${meta.singer}/${meta.albumName}.mp3`);
    });
    const provider = createProvider(sandbox, {}, { nameMatchFallback: true });
    const inputs = [
      request({ id: '', name: '第一首' }),
      request({ id: '', name: '第二首' }),
      request({ id: '', name: '第二首', artist: '另一位歌手' }),
      request({ id: '', name: '第二首', artist: '另一位歌手', album: '现场专辑' }),
    ];
    const urls = await Promise.all(inputs.map((input) => provider.getUrl!(input)));
    for (let index = 0; index < inputs.length; index += 1) {
      await expect(provider.getUrl!(inputs[index])).resolves.toBe(urls[index]);
    }
    expect(new Set(urls).size).toBe(4);
    expect(sandbox.calls).toHaveLength(4);
  });

  it('同一调用方并发取链接、歌词和封面时只准备一次 musicUrl', async () => {
    const prepared = deferred<SandboxCallOutcome>();
    const sandbox = createSandboxStub(({ action }) =>
      action === 'musicUrl' ? prepared.promise : urlOutcome(action));
    const provider = createProvider(sandbox, { actions: ['musicUrl', 'lyric', 'pic'] });
    const controller = new AbortController();
    const input = request({ signal: controller.signal });
    const pending = Promise.all([provider.getUrl!(input), provider.getLyrics!(input), provider.getPic!(input)]);
    prepared.resolve(urlOutcome('https://cdn.test/one.mp3'));
    await pending;
    expect(sandbox.calls.filter(({ action }) => action === 'musicUrl')).toHaveLength(1);
  });

  it('歌词：声明了 lyric 时先确保 musicUrl 跑过一次', async () => {
    const sandbox = createSandboxStub((record) => {
      if (record.action === 'musicUrl') return urlOutcome('https://cdn.test/a.mp3');
      return { ok: true, result: { lyric: '[00:00]歌词', tlyric: 'translation' }, error: '' };
    });
    const provider = createProvider(sandbox, { actions: ['musicUrl', 'lyric'] });

    // 脚本返回 {lyric, tlyric} 时按应用格式合并（翻译以分段标记附着在主歌词后）
    const merged = await provider.getLyrics!(request());
    expect(merged).toContain('[00:00]歌词');
    expect(merged).toContain('translation');
    expect(sandbox.calls.map((call) => call.action)).toEqual(['musicUrl', 'lyric']);

    // 第二次调用已记录过 musicUrl，不再重复请求。
    await expect(provider.getLyrics!(request())).resolves.toContain('[00:00]歌词');
    expect(sandbox.calls.map((call) => call.action)).toEqual(['musicUrl', 'lyric', 'lyric']);
  });

  it('FE-2：播放与预加载共享同一 cacheKey 的在途脚本调用，单独取消不互相影响，全取消才中止底层', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const pending = deferred<SandboxCallOutcome>();
    const sandbox = {
      calls: [] as CallRecord[],
      call: vi.fn((source: string, action: string, info: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
        sandbox.calls.push({ source, action, info });
        signals.push(options?.signal);
        return pending.promise;
      }),
    } as unknown as LxSandbox & { calls: CallRecord[] };
    const provider = createProvider(sandbox, { actions: ['musicUrl'] });

    // 播放 + 预加载各自持信号，只触发一次脚本调用；取消预加载不影响播放
    const playAbort = new AbortController();
    const preloadAbort = new AbortController();
    const playPromise = provider.getUrl!(request({ signal: playAbort.signal }));
    const preloadPromise = provider.getUrl!(request({ signal: preloadAbort.signal }));
    expect(sandbox.calls).toHaveLength(1);

    preloadAbort.abort();
    await expect(preloadPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(signals[0]?.aborted).toBe(false);

    pending.resolve(urlOutcome('https://cdn.test/shared.mp3'));
    await expect(playPromise).resolves.toBe('https://cdn.test/shared.mp3');

    // 两个调用方全部取消后才真正中止底层脚本调用
    const secondPending = deferred<SandboxCallOutcome>();
    sandbox.call = vi.fn((source: string, action: string, info: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
      sandbox.calls.push({ source, action, info });
      signals.push(options?.signal);
      return secondPending.promise;
    });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = provider.getUrl!(request({ id: 99, signal: c1.signal }));
    const p2 = provider.getUrl!(request({ id: 99, signal: c2.signal }));
    expect(sandbox.calls).toHaveLength(2);

    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(signals[1]?.aborted).toBe(false);

    c2.abort();
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    expect(signals[1]?.aborted).toBe(true);
    secondPending.reject(new Error('aborted'));
    await Promise.resolve();
  });

  it('歌词：字符串结果、显式失败抛错与空成功结果的区别', async () => {
    const stringLyric = createSandboxStub((record) =>
      record.action === 'lyric' ? { ok: true, result: '纯文本歌词', error: '' } : urlOutcome('u'),
    );
    expect(await createProvider(stringLyric, { actions: ['musicUrl', 'lyric'] }).getLyrics!(request())).toBe(
      '纯文本歌词',
    );

    // FE-4：脚本显式失败必须抛错，才能被上层熔断器计入失败
    const failing = createSandboxStub((record) =>
      record.action === 'lyric' ? { ok: false, result: null, error: '炸' } : urlOutcome('u'),
    );
    await expect(createProvider(failing, { actions: ['musicUrl', 'lyric'] }).getLyrics!(request())).rejects.toThrow('炸');

    const failingEmpty = createSandboxStub((record) =>
      record.action === 'lyric' ? { ok: false, result: null, error: '' } : urlOutcome('u'),
    );
    await expect(createProvider(failingEmpty, { actions: ['musicUrl', 'lyric'] }).getLyrics!(request())).rejects.toThrow('音源歌词获取失败');

    // 空但成功的结果返回空字符串而非抛错
    const emptyOk = createSandboxStub((record) =>
      record.action === 'lyric' ? { ok: true, result: null, error: '' } : urlOutcome('u'),
    );
    expect(await createProvider(emptyOk, { actions: ['musicUrl', 'lyric'] }).getLyrics!(request())).toBe('');

    const unsupported = createSandboxStub(() => urlOutcome('u'));
    expect(await createProvider(unsupported, { actions: ['musicUrl'] }).getLyrics!(request())).toBe('');
    expect(unsupported.calls).toHaveLength(0);
  });

  it('FE-4：url 熔断打开时，ensureUrlRequested 跳过前置 musicUrl 调用', async () => {
    for (let i = 0; i < 3; i += 1) recordFailure('lx:script-1:kw', 'kuwo', 'url', new Error('挂了'));
    const sandbox = createSandboxStub((record) =>
      record.action === 'lyric' ? { ok: true, result: '[00:01]直出歌词', error: '' } : urlOutcome('https://cdn.test/a.mp3'),
    );
    const provider = createProvider(sandbox, { actions: ['musicUrl', 'lyric'] });
    await expect(provider.getLyrics!(request())).resolves.toBe('[00:01]直出歌词');
    expect(sandbox.calls.map((call) => call.action)).toEqual(['lyric']);
  });

  it('内置脚本可独立补歌词与封面，不占用 musicUrl 请求', async () => {
    const sandbox = createSandboxStub(({ action }) => urlOutcome(action));
    const provider = createProvider(sandbox, { actions: ['musicUrl', 'lyric', 'pic'] }, {
      metadataRequiresUrl: false,
    });
    await Promise.all([provider.getLyrics!(request()), provider.getPic!(request())]);
    expect(sandbox.calls.map(({ action }) => action)).toEqual(['lyric', 'pic']);
  });

  it('脚本的 XML 逐字轨不能吞掉独立的原文、翻译、罗马音和无逐字覆盖的行', async () => {
    const sandbox = createSandboxStub(() => urlOutcome({
      lyric: '[00:01]你好\n[00:03]再见', tlyric: '[00:01]Hello\n[00:03]Goodbye', rlyric: '[00:01]Ni hao',
      qrc: '<QrcInfos><LyricInfo LyricContent="[1000,1000]你(1000,500)好(1500,500)" /></QrcInfos>',
    }));
    const provider = createProvider(sandbox, { actions: ['lyric'] });
    const result = await provider.getLyrics!(request());
    expect(parseLyrics(result)).toMatchObject([
      { text: '你好', translation: 'Hello', romanization: 'Ni hao', words: [{ start: 1 }, { start: 1.5 }] },
      { text: '再见', translation: 'Goodbye' },
    ]);
  });

  it.each(['klyric', 'mrc'])('保留 %s 字段提供的逐字歌词', async (field) => {
    const sandbox = createSandboxStub(() => urlOutcome({ lyric: '[00:01]歌曲', [field]: '[1000,1000]歌(0,1000)' }));
    const provider = createProvider(sandbox, { actions: ['lyric'] });
    expect(await provider.getLyrics!(request())).toContain('[tunefree:karaoke]\n[1000,1000]歌(0,1000)');
  });

  it('KRC1 hex字段解码为真实词时标，搜索结果和musicInfo保留录音时长', async () => {
    // 固定独立KRC1包：内容 [1000,1000]<0,500,0>你<500,500,0>好。
    const { deflate } = await import('pako');
    const key = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];
    const compressed = deflate(new TextEncoder().encode('[1000,1000]<0,500,0>你<500,500,0>好'));
    const krc = '6b726331' + Array.from(compressed, (byte, index) => (byte ^ key[index % key.length]).toString(16).padStart(2, '0')).join('');
    const sandbox = createSandboxStub(({ action }) => action === 'search'
      ? urlOutcome([{ id: 42, name: '你好', durationSeconds: 120 }])
      : urlOutcome({ krc }));
    const provider = createProvider(sandbox, { actions: ['lyric', 'search'] });
    expect(parseLyrics(await provider.getLyrics!(request({ durationSeconds: 120 })))[0].words?.map((word) => word.start)).toEqual([1, 1.5]);
    expect(await provider.search!('你好', 'kuwo', 1, 5)).toEqual([expect.objectContaining({ durationSeconds: 120 })]);
    expect(sandbox.calls[0].info.musicInfo).toMatchObject({ interval: 120, duration: 120 });
  });

  it('歌词：musicUrl 报错不阻断歌词，但结果为空', async () => {
    const sandbox = createSandboxStub((record) =>
      record.action === 'musicUrl'
        ? { ok: false, result: null, error: '源接口 502' }
        : { ok: true, result: null, error: '' },
    );
    const provider = createProvider(sandbox, { actions: ['musicUrl', 'lyric'] });
    await expect(provider.getLyrics!(request())).resolves.toBe('');
    expect(sandbox.calls.map((call) => call.action)).toEqual(['musicUrl', 'lyric']);
  });

  it('搜索：只有声明了 search 的脚本才提供搜索，结果会被收窄成歌曲', async () => {
    const sandbox = createSandboxStub((record) =>
      record.action === 'search'
        ? {
            ok: true,
            result: [
              { id: 'S1', name: '晴天', artist: '周杰伦', album: '叶惠美', pic: 'https://img.test/a.jpg', urlId: 'u1', lyricId: 'l1' },
              { id: '', name: '缺 id 被丢弃' },
              null,
              '不是对象',
            ],
            error: '',
          }
        : urlOutcome('u'),
    );

    const withoutSearch = createProvider(sandbox, { actions: ['musicUrl'] });
    expect(withoutSearch.searchPlatforms).toBeUndefined();
    expect(withoutSearch.search).toBeUndefined();

    const provider = createProvider(sandbox, { actions: ['musicUrl', 'search'] });
    expect(provider.searchPlatforms).toEqual(['kuwo']);
    await expect(provider.search!('晴天', 'kuwo', 2, 10)).resolves.toEqual([
      {
        id: 'S1',
        name: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        pic: 'https://img.test/a.jpg',
        urlId: 'u1',
        lyricId: 'l1',
        source: 'kuwo',
      },
    ]);
    expect(sandbox.calls[0]).toEqual({ source: 'kw', action: 'search', info: { keyword: '晴天', page: 2, limit: 10 } });
  });

  it('搜索：脚本返回非数组按空结果处理，失败则抛出', async () => {
    const weird = createSandboxStub(() => ({ ok: true, result: '不是数组', error: '' }));
    await expect(createProvider(weird, { actions: ['search'] }).search!('词', 'kuwo', 1, 5)).resolves.toEqual([]);

    const failing = createSandboxStub(() => ({ ok: false, result: null, error: '搜索被限流' }));
    await expect(createProvider(failing, { actions: ['search'] }).search!('词', 'kuwo', 1, 5)).rejects.toThrow(
      '搜索被限流',
    );

    const failingWithoutMessage = createSandboxStub(() => ({ ok: false, result: null, error: '' }));
    await expect(
      createProvider(failingWithoutMessage, { actions: ['search'] }).search!('词', 'kuwo', 1, 5),
    ).rejects.toThrow('音源搜索失败');
  });

  it('内置脚本字段透传到 provider 声明（优先级 / 频次 / 兜底方式）', () => {
    const sandbox = createSandboxStub(() => urlOutcome('u'));
    const builtin = createLxProvider({
      scriptId: 'builtin:gd',
      scriptName: 'GD音乐台',
      appPlatform: 'joox',
      lxPlatform: 'joox',
      declaration: { actions: ['musicUrl', 'lyric', 'pic', 'search'] },
      sandbox,
      nameMatchFallback: false,
      priority: 10,
      lyricsPriority: 20,
      fallback: true,
      gdStudioQuota: true,
    });
    expect(builtin).toMatchObject({
      priority: 10,
      lyricsPriority: 20,
      fallback: true,
      gdStudioQuota: true,
      searchPlatforms: ['joox'],
    });

    const plain = createProvider(createSandboxStub(() => urlOutcome('u')), {});
    expect(plain.priority).toBeUndefined();
    expect(plain.gdStudioQuota).toBeUndefined();
    expect(plain.fallback).toBeUndefined();
  });

  it('封面：声明了 pic 时返回地址，显式失败则抛错以计入熔断', async () => {
    const sandbox = createSandboxStub((record) =>
      record.action === 'pic' ? { ok: true, result: 'https://img.test/cover.jpg', error: '' } : urlOutcome('u'),
    );
    const provider = createProvider(sandbox, { actions: ['musicUrl', 'pic'] });
    await expect(provider.getPic!(request())).resolves.toBe('https://img.test/cover.jpg');

    const failingPic = createSandboxStub((record) =>
      record.action === 'pic' ? { ok: false, result: null, error: '炸' } : urlOutcome('u'),
    );
    await expect(createProvider(failingPic, { actions: ['musicUrl', 'pic'] }).getPic!(request())).rejects.toThrow('炸');

    const failingPicEmpty = createSandboxStub((record) =>
      record.action === 'pic' ? { ok: false, result: null, error: '' } : urlOutcome('u'),
    );
    await expect(createProvider(failingPicEmpty, { actions: ['musicUrl', 'pic'] }).getPic!(request())).rejects.toThrow('音源封面获取失败');

    const unsupported = createSandboxStub(() => urlOutcome('u'));
    expect(await createProvider(unsupported, { actions: ['musicUrl'] }).getPic!(request())).toBe('');
  });

  it('待机音源的第一次解析先唤醒拿到实时声明，再按最新音质发起调用', async () => {
    let status: 'standby' | 'ready' = 'standby';
    let sources: Record<string, { actions?: string[]; qualitys?: string[] }> = {
      kw: { actions: ['musicUrl', 'lyric'], qualitys: ['128k'] },
    };
    const calls: CallRecord[] = [];
    const sandbox = {
      getSnapshot: () => ({ status, sources }),
      ensureReady: vi.fn(async () => {
        status = 'ready';
        sources = {
          kw: { actions: ['musicUrl', 'lyric'], qualitys: ['128k', '320k', 'flac'] },
        };
      }),
      call: vi.fn(async (source: string, action: string, info: Record<string, unknown>) => {
        calls.push({ source, action, info });
        return action === 'lyric'
          ? { ok: true, result: '[00:01]歌词', error: '' }
          : urlOutcome('https://cdn.test/flac.mp3');
      }),
    } as unknown as LxSandbox;

    // 注册时仍持旧的缓存声明（仅 ['128k']）
    const provider = createProvider(sandbox, { actions: ['musicUrl', 'lyric'], qualitys: ['128k'] });
    await expect(provider.getUrl!(request({ quality: 'flac' }))).resolves.toBe('https://cdn.test/flac.mp3');
    expect(calls[0]).toMatchObject({ action: 'musicUrl', info: { type: 'flac' } });

    // 待机态直接查歌词（metadataRequiresUrl: false）也会先唤醒再使用实时音质
    status = 'standby';
    sources = { kw: { actions: ['musicUrl', 'lyric'], qualitys: ['128k'] } };
    const independent = createLxProvider({
      scriptId: 'gd', scriptName: 'GD', appPlatform: 'kuwo', lxPlatform: 'kw',
      declaration: { actions: ['musicUrl', 'lyric'], qualitys: ['128k'] },
      sandbox, nameMatchFallback: false, metadataRequiresUrl: false,
    });
    await expect(independent.getLyrics!(request({ quality: 'flac' }))).resolves.toBe('[00:01]歌词');
    expect(calls[1]).toMatchObject({ action: 'lyric', info: { type: 'flac' } });

    // 若唤醒后实时声明移除了 musicUrl 或清空了音质列表，首次调用安全返回 null
    const revokedSandbox = {
      getSnapshot: () => ({ status: revokedStatus, sources: revokedSources }),
      ensureReady: vi.fn(async () => {
        revokedStatus = 'ready';
        revokedSources = { kw: { actions: ['lyric'], qualitys: [] } };
      }),
      call: vi.fn(async () => urlOutcome('https://cdn.test/never.mp3')),
    };
    let revokedStatus: 'standby' | 'ready' = 'standby';
    let revokedSources: Record<string, { actions?: string[]; qualitys?: string[] }> = {
      kw: { actions: ['musicUrl', 'lyric'], qualitys: ['320k'] },
    };
    const revokedProvider = createProvider(
      revokedSandbox as unknown as LxSandbox,
      { actions: ['musicUrl', 'lyric'], qualitys: ['320k'] },
    );
    await expect(revokedProvider.getUrl!(request({ quality: '320k' }))).resolves.toBeNull();
    expect(revokedSandbox.call).not.toHaveBeenCalled();

    // 若唤醒后实时声明清空了音质但保留 musicUrl，同样返回 null
    revokedStatus = 'standby';
    revokedSandbox.ensureReady = vi.fn(async () => {
      revokedStatus = 'ready';
      revokedSources = { kw: { actions: ['musicUrl'], qualitys: [] } };
    });
    await expect(revokedProvider.getUrl!(request({ quality: '320k' }))).resolves.toBeNull();
    // 若唤醒后实时声明移除了 lyric，歌词调用返回空串
    await expect(revokedProvider.getLyrics!(request({ quality: '320k' }))).resolves.toBe('');
  });

  it('旧缓存仅声明歌词时，点击播放仍会唤醒待机自定义脚本并使用恢复后的音质', async () => {
    let status: 'standby' | 'ready' = 'standby';
    let sources: Record<string, { actions?: string[]; qualitys?: string[] }> = {
      kw: { actions: ['lyric'], qualitys: [] },
    };
    const calls: CallRecord[] = [];
    const sandbox = {
      getSnapshot: () => ({ status, sources }),
      ensureReady: vi.fn(async () => {
        status = 'ready';
        sources = { kw: { actions: ['musicUrl', 'lyric'], qualitys: ['128k'] } };
      }),
      call: vi.fn(async (source: string, action: string, info: Record<string, unknown>) => {
        calls.push({ source, action, info });
        return action === 'lyric'
          ? { ok: true, result: '[00:01]新歌词', error: '' }
          : urlOutcome('https://cdn.test/128.mp3');
      }),
    } as unknown as LxSandbox;

    const provider = createProvider(sandbox, { actions: ['lyric'], qualitys: [] });
    expect(provider.canResolveUrl).toBe(false);
    await expect(provider.getUrl!(request({ quality: '320k' }))).resolves.toBe('https://cdn.test/128.mp3');
    expect(sandbox.ensureReady).toHaveBeenCalledTimes(1);
    expect(calls[0]).toMatchObject({ source: 'kw', action: 'musicUrl', info: { type: '128k' } });

    // 旧缓存仅声明 musicUrl 时，查歌词也会唤醒待机自定义脚本以获取新增的 lyric 能力
    status = 'standby';
    sources = { kw: { actions: ['musicUrl'], qualitys: ['128k'] } };
    const lyricProvider = createProvider(sandbox, { actions: ['musicUrl'], qualitys: ['128k'] }, {
      metadataRequiresUrl: false,
    });
    expect(lyricProvider.canResolveUrl).toBe(true);
    await expect(lyricProvider.getLyrics!(request({ quality: '320k' }))).resolves.toBe('[00:01]新歌词');
    expect(calls[1]).toMatchObject({ source: 'kw', action: 'lyric', info: { type: '128k' } });
  });

  it('待机音源唤醒后若已撤销某平台，首次播放与歌词立即跳过而不向脚本发请求', async () => {
    let status: 'standby' | 'ready' = 'standby';
    let sources: Record<string, { actions?: string[]; qualitys?: string[] }> = {
      kg: { actions: ['musicUrl', 'lyric'], qualitys: ['320k'] },
    };
    const sandbox = {
      getSnapshot: () => ({ status, sources }),
      ensureReady: vi.fn(async () => {
        status = 'ready';
        // 本次初始化只保留 tx，不再声明 kg
        sources = { tx: { actions: ['musicUrl'], qualitys: ['320k'] } };
      }),
      call: vi.fn(async () => urlOutcome('https://cdn.test/never.mp3')),
    };

    const provider = createLxProvider({
      scriptId: 'script-revoked',
      scriptName: '撤销平台音源',
      appPlatform: 'kugou',
      lxPlatform: 'kg',
      declaration: { actions: ['musicUrl', 'lyric'], qualitys: ['320k'] },
      sandbox: sandbox as unknown as LxSandbox,
      nameMatchFallback: false,
    });

    await expect(provider.getUrl!(request({ platform: 'kugou', quality: '320k' }))).resolves.toBeNull();
    await expect(provider.getLyrics!(request({ platform: 'kugou', quality: '320k' }))).resolves.toBe('');
    expect(sandbox.ensureReady).toHaveBeenCalledTimes(1);
    expect(sandbox.call).not.toHaveBeenCalled();

    // 内置脚本在无播放能力的平台待机时不额外唤醒沙箱
    const builtinSandbox = {
      getSnapshot: () => ({ status: 'standby' as const, sources: {} }),
      ensureReady: vi.fn(async () => {}),
      call: vi.fn(async () => urlOutcome('https://cdn.test/never.mp3')),
    };
    const builtinJoox = createLxProvider({
      scriptId: 'builtin:gd',
      scriptName: 'GD',
      appPlatform: 'joox',
      lxPlatform: 'joox',
      declaration: { actions: ['lyric', 'search'], qualitys: [] },
      sandbox: builtinSandbox as unknown as LxSandbox,
      nameMatchFallback: false,
      builtin: true,
    });
    expect(builtinJoox.canResolveUrl).toBe(false);
    await expect(builtinJoox.getUrl!(request({ platform: 'joox', quality: '320k' }))).resolves.toBeNull();
    await expect(builtinJoox.getPic!(request({ platform: 'joox' }))).resolves.toBe('');
    expect(builtinSandbox.ensureReady).not.toHaveBeenCalled();
    expect(builtinSandbox.call).not.toHaveBeenCalled();
  });

  it('脚本连续超时后，首次并发补取歌词和封面会等待重建并读取新增的能力', async () => {
    const cached = { actions: ['musicUrl'], qualitys: ['320k'] };
    const wake = deferred<void>();
    let status: 'failed' | 'loading' | 'ready' = 'failed';
    let declaration = cached;
    const image = 'https://img.test/recovered.jpg';
    const lyric = '[00:01]重建后歌词';
    const sandbox = {
      getSnapshot: () => ({ status, sources: { kw: declaration } }),
      canRecover: () => status === 'failed',
      ensureReady: () => { status = 'loading'; return wake.promise; },
      call: vi.fn(async (_source: string, action: string, _info: Record<string, unknown>) => {
        if (action === 'musicUrl') return urlOutcome('https://cdn.test/song.mp3');
        return urlOutcome(action === 'lyric' ? lyric : image);
      }),
    };
    const provider = createProvider(sandbox as unknown as LxSandbox, cached);
    const pending = Promise.all([provider.getLyrics!(request()), provider.getPic!(request())]);
    expect(sandbox.call).not.toHaveBeenCalled();
    status = 'ready';
    declaration = { actions: ['musicUrl', 'lyric', 'pic'], qualitys: ['128k'] };
    wake.resolve();
    await expect(pending).resolves.toEqual([lyric, image]);
    const calls = sandbox.call.mock.calls.map(([, action, info]) => [action, info.type]);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual(['musicUrl', '128k']);
    expect(calls.slice(1)).toEqual(expect.arrayContaining([['lyric', '128k'], ['pic', '128k']]));
  });

  it('超时进入可恢复 failed 状态后，首次下载/播放会先等待重建再按新音质请求', async () => {
    let status: 'failed' | 'ready' = 'failed';
    let recoverable = true;
    let sources: Record<string, { actions?: string[]; qualitys?: string[] }> = {
      kw: { actions: ['musicUrl', 'lyric'], qualitys: ['128k', '320k'] },
    };
    const calls: CallRecord[] = [];
    const sandbox = {
      getSnapshot: () => ({ status, sources }),
      canRecover: () => recoverable,
      ensureReady: vi.fn(async () => {
        status = 'ready';
        recoverable = false;
        // 重建后只声明 128k
        sources = { kw: { actions: ['musicUrl', 'lyric'], qualitys: ['128k'] } };
      }),
      call: vi.fn(async (source: string, action: string, info: Record<string, unknown>) => {
        calls.push({ source, action, info });
        return action === 'lyric'
          ? { ok: true, result: '[00:01]重建后歌词', error: '' }
          : urlOutcome('https://cdn.test/recovered-128.mp3');
      }),
    };

    const provider = createProvider(
      sandbox as unknown as LxSandbox,
      { actions: ['musicUrl', 'lyric'], qualitys: ['128k', '320k'] },
    );

    // 首次解析必须等待重建完成并降级到 128k，而不是发送旧的 320k
    await expect(provider.getUrl!(request({ quality: '320k' }))).resolves.toBe('https://cdn.test/recovered-128.mp3');
    expect(sandbox.ensureReady).toHaveBeenCalledTimes(1);
    expect(calls[0]).toMatchObject({ source: 'kw', action: 'musicUrl', info: { type: '128k' } });

    // 再次进入可恢复 failed 状态时，歌词解析也会先等待重建再使用新音质
    status = 'failed';
    recoverable = true;
    sources = { kw: { actions: ['musicUrl', 'lyric'], qualitys: ['128k', '320k'] } };
    const lyricOnly = createProvider(
      sandbox as unknown as LxSandbox,
      { actions: ['musicUrl', 'lyric'], qualitys: ['128k', '320k'] },
      { metadataRequiresUrl: false },
    );
    await expect(lyricOnly.getLyrics!(request({ quality: '320k' }))).resolves.toBe('[00:01]重建后歌词');
    expect(sandbox.ensureReady).toHaveBeenCalledTimes(2);
    expect(calls[1]).toMatchObject({ source: 'kw', action: 'lyric', info: { type: '128k' } });

    // 不可恢复的 failed 状态不会触发 ensureReady
    status = 'failed';
    recoverable = false;
    sandbox.call = vi.fn(async () => ({ ok: false, result: null, error: '沙箱不可用' }));
    await expect(provider.getUrl!(request({ forceRefresh: true, quality: '320k' }))).rejects.toThrow('沙箱不可用');
    expect(sandbox.ensureReady).toHaveBeenCalledTimes(2);
  });

  it('超时后旧的纯歌词声明不会挡住已恢复的播放能力，撤销搜索时 search 返回 null 供上层回落内置搜索', async () => {
    let status: 'failed' | 'standby' | 'ready' = 'failed';
    let recoverable = true;
    let sources: Record<string, { actions?: string[]; qualitys?: string[] }> = {
      kw: { actions: ['lyric'], qualitys: [] },
    };
    const calls: CallRecord[] = [];
    const sandbox = {
      getSnapshot: () => ({ status, sources }),
      canRecover: () => recoverable,
      ensureReady: vi.fn(async () => {
        status = 'ready';
        recoverable = false;
        sources = { kw: { actions: ['musicUrl', 'lyric'], qualitys: ['128k'] } };
      }),
      call: vi.fn(async (source: string, action: string, info: Record<string, unknown>) => {
        calls.push({ source, action, info });
        return action === 'search'
          ? { ok: true, result: [{ id: 'S9', name: '搜索曲' }], error: '' }
          : urlOutcome('https://cdn.test/recovered-from-lyric.mp3');
      }),
    };

    const recoveredPlay = createProvider(
      sandbox as unknown as LxSandbox,
      { actions: ['lyric'], qualitys: [] },
    );
    await expect(recoveredPlay.getUrl!(request({ quality: '320k' }))).resolves.toBe(
      'https://cdn.test/recovered-from-lyric.mp3',
    );
    expect(sandbox.ensureReady).toHaveBeenCalledTimes(1);
    expect(calls[0]).toMatchObject({ source: 'kw', action: 'musicUrl', info: { type: '128k' } });

    // 待机或超时恢复后若脚本撤销了 search，search() 先唤醒再返回 null，不向脚本发 search 请求
    status = 'standby';
    sources = { kw: { actions: ['search', 'musicUrl'], qualitys: ['320k'] } };
    const revokedSearch = createProvider(
      sandbox as unknown as LxSandbox,
      { actions: ['search', 'musicUrl'], qualitys: ['320k'] },
    );
    await expect(revokedSearch.search!('晴天', 'kuwo', 1, 5)).resolves.toBeNull();
    expect(sandbox.ensureReady).toHaveBeenCalledTimes(2);
    expect(calls.filter((call) => call.action === 'search')).toHaveLength(0);

    // 唤醒后仍保留 search 时正常调用脚本并返回结果
    status = 'standby';
    sandbox.ensureReady = vi.fn(async () => {
      status = 'ready';
      sources = { kw: { actions: ['search', 'musicUrl'], qualitys: ['128k'] } };
    });
    await expect(revokedSearch.search!('晴天', 'kuwo', 1, 5)).resolves.toEqual([
      expect.objectContaining({ id: 'S9', name: '搜索曲', source: 'kuwo' }),
    ]);
  });
});
