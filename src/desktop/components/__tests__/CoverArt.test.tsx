import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { deferred } from '../../../core/__tests__/deferred';
import SongTable from '../SongTable';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('只给可见的酷我行查封面，慢图期间可播放，切歌不会显示旧图', async () => {
  const visibility: ((visible: boolean) => void)[] = [];
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      visibility.push((visible) => callback([{ isIntersecting: visible }]));
    }
    observe() {}
    disconnect() {}
  });
  const first = deferred<Response>();
  const leaving = deferred<Response>();
  const fetchMock = vi.fn<typeof fetch>().mockReturnValueOnce(first.promise).mockReturnValueOnce(leaving.promise)
    .mockResolvedValueOnce(new Response('https://img.test/53.jpg'));
  vi.stubGlobal('fetch', fetchMock);
  const onPlay = vi.fn();
  const song = { id: '51', source: 'kuwo', name: '夜曲', artist: '歌手', album: '' };
  const table = (id: string) => <SongTable songs={[
    { ...song, id }, { ...song, source: 'qq' }, { ...song, id: '55', pic: 'https://img.test/kept.jpg' },
  ]} onPlay={onPlay} />;
  const view = render(table('51'));
  expect(visibility).toHaveLength(1);
  expect(fetchMock).not.toHaveBeenCalled();
  visibility[0](true);
  visibility[0](true);
  expect(fetchMock).toHaveBeenCalledOnce();
  fireEvent.click(screen.getAllByRole('button', { name: '立即播放 夜曲' })[0]);
  expect(onPlay).toHaveBeenCalledWith(song);
  visibility[0](false);
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  visibility[0](true);
  view.rerender(table('53'));
  expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => {
    visibility[1](true);
    first.resolve(new Response('https://img.test/old.jpg'));
    leaving.resolve(new Response('https://img.test/old.jpg'));
  });
  expect([...view.container.querySelectorAll('.song-cover img')].map((image) => image.getAttribute('src')))
    .toEqual(['https://img.test/53.jpg', 'https://img.test/kept.jpg']);
  expect(fetchMock).toHaveBeenCalledTimes(3);
});
