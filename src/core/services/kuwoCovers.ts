import { BoundedCache } from '../utils/boundedCache';
import { stableMusicUrl } from './musicUrl';
import { proxyFetchDecoded } from './proxy';

interface CoverRequest {
  readers: Set<(url: string) => void>;
  controller?: AbortController;
}

const covers = new BoundedCache<string, string>(256, 30 * 60_000);
const requests = new Map<string, CoverRequest>();
const MAX_IN_FLIGHT = 4;
let active = 0;

const startWaiting = () => {
  for (const [id, request] of requests) {
    if (active >= MAX_IN_FLIGHT) break;
    if (request.controller) continue;
    const controller = new AbortController();
    request.controller = controller;
    active += 1;
    const target = `http://artistpicserver.kuwo.cn/pic.web?corp=kuwo&type=rid_pic&pictype=500&size=500&rid=${id}`;
    void proxyFetchDecoded(target, async (response) => {
      const url = stableMusicUrl(await response.text());
      return /^https?:\/\//.test(url) ? url : '';
    }, controller.signal, 5000).catch(() => '').then((url) => {
      active -= 1;
      if (!controller.signal.aborted) {
        requests.delete(id);
        if (url) covers.set(id, url);
        for (const finish of request.readers) finish(url ?? '');
      }
      startWaiting();
    });
  }
};

export const fetchKuwoCover = async (rid: string | number, signal?: AbortSignal): Promise<string> => {
  const id = String(rid);
  if (!/^[1-9]\d*$/.test(id) || signal?.aborted) return '';
  const cached = covers.get(id);
  if (cached) return cached;
  const request: CoverRequest = requests.get(id) ?? { readers: new Set() };
  requests.set(id, request);
  return new Promise((resolve) => {
    const cancel = () => {
      request.readers.delete(finish);
      if (!request.readers.size) {
        requests.delete(id);
        request.controller?.abort();
      }
      resolve('');
    };
    const finish = (url: string) => {
      signal?.removeEventListener('abort', cancel);
      resolve(url);
    };
    request.readers.add(finish);
    signal?.addEventListener('abort', cancel, { once: true });
    startWaiting();
  });
};
