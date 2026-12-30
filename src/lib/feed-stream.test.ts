import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FEED_MEDIA } from '@/data/feed-renditions';
import { FEED_STREAMS } from '@/data/feed-streams';

type Listener = (event: string, data: { fatal: boolean }) => void;

const instances: FakeHls[] = [];

type Callbacks = { onSuccess: (response: { data: string | ArrayBuffer }) => void; onAbort?: () => void };
type Request = { url: string; rangeStart?: number; rangeEnd?: number };

/** hls.js's own loader: what the shipped playlist and head cannot answer. */
const sent: Request[] = [];
class FakeLoader {
  stats = { aborted: false, loading: {} };
  load(context: Request) {
    sent.push(context);
  }
  abort() {}
  destroy() {}
}

class FakeHls {
  static Events = { ERROR: 'hlsError' };
  static isSupported = () => true;
  static DefaultConfig = { loader: FakeLoader };
  config: Record<string, number | boolean>;
  source = '';
  media: HTMLVideoElement | null = null;
  destroyed = false;
  private listeners: Listener[] = [];
  constructor(config: Record<string, number | boolean>) {
    this.config = { ...config };
    instances.push(this);
  }
  on(_event: string, listener: Listener) {
    this.listeners.push(listener);
  }
  loadSource(source: string) {
    this.source = source;
  }
  attachMedia(media: HTMLVideoElement) {
    this.media = media;
  }
  destroy() {
    this.destroyed = true;
  }
  /** Buffers ahead (hls.js caps maxBufferLength by maxMaxBufferLength). */
  get loading() {
    return Number(this.config.maxMaxBufferLength) > 0;
  }
  fail() {
    this.listeners.forEach((listener) => listener('hlsError', { fatal: true }));
  }
}

vi.mock('hls.js/light', () => ({ default: FakeHls }));

const BASE = 'https://media.giselasaldarriaga.com/videos/feed/v1';
const hevcSlug = Object.keys(FEED_MEDIA).find((slug) => FEED_MEDIA[slug].hevc)!;
const avcSlug = Object.keys(FEED_MEDIA).find((slug) => !FEED_MEDIA[slug].hevc)!;

const withMediaSource = (hevc: boolean) => {
  vi.stubGlobal('ManagedMediaSource', { isTypeSupported: (type: string) => hevc || !type.includes('hvc1') });
};

const load = async () => {
  vi.resetModules();
  instances.length = 0;
  return {
    stream: await import('@/lib/feed-stream'),
    media: await import('@/lib/feed-media'),
  };
};

/** The pool attaches streams once hls.js has loaded. */
const settle = async (stream: typeof import('@/lib/feed-stream')) => {
  await stream.loadHls();
  await Promise.resolve();
};

describe('feed streams', () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('has a stream for every reel with feed files', () => {
    expect(Object.keys(FEED_MEDIA).filter((slug) => !FEED_STREAMS[slug])).toEqual([]);
    Object.entries(FEED_STREAMS).forEach(([slug, codecs]) => {
      expect(codecs).toContain('avc');
      expect(codecs.includes('hevc')).toBe(FEED_MEDIA[slug].hevc);
    });
  });

  it('streams HEVC where Media Source decodes it, H.264 otherwise, nothing without Media Source', async () => {
    const { stream } = await load();
    expect(stream.streamCodecFor(hevcSlug)).toBeNull();

    withMediaSource(true);
    expect(stream.streamCodecFor(hevcSlug)).toBe('hevc');
    expect(stream.streamCodecFor(avcSlug)).toBe('avc');
    expect(stream.streamCodecFor('not-a-reel')).toBeNull();
    expect(stream.feedStreamSrc(hevcSlug, 'hevc')).toBe(`${BASE}/${hevcSlug}/s1/hevc.m3u8`);

    withMediaSource(false);
    expect(stream.streamCodecFor(hevcSlug)).toBe('avc');

    stream.markStreamFailed(hevcSlug);
    expect(stream.streamCodecFor(hevcSlug)).toBeNull();
  });

  it('gives pooled reels a stream that loads only their first seconds until they play', async () => {
    withMediaSource(true);
    const { stream, media } = await load();
    const pool = new media.FeedPlayerPool();
    const video = pool.acquire(hevcSlug)!;
    await settle(stream);

    expect(video.hasAttribute('src')).toBe(false);
    expect(instances).toHaveLength(1);
    const [hls] = instances;
    expect(hls.source).toBe(`${BASE}/${hevcSlug}/s1/hevc.m3u8`);
    expect(hls.media).toBe(video);
    expect(hls.config.maxBufferLength).toBe(2);
    expect(hls.config.enableWorker).toBe(false);

    video.dispatchEvent(new Event('playing'));
    expect(hls.config.maxBufferLength).toBe(20);

    pool.retain([]);
    expect(hls.destroyed).toBe(true);
  });

  it('holds the reels around the one playing while it is short of buffer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    withMediaSource(true);
    const { stream, media } = await load();
    const pool = new media.FeedPlayerPool();
    const watched = pool.acquire(hevcSlug)!;
    pool.acquire(avcSlug, 'metadata');
    await settle(stream);
    const [onScreen, next] = instances;

    // Playing with nothing buffered ahead: the next reel waits.
    Object.defineProperty(watched, 'paused', { configurable: true, get: () => false });
    vi.advanceTimersByTime(500);
    expect(onScreen.loading).toBe(true);
    expect(next.loading).toBe(false);

    // Paused again (nothing to protect): the next reel loads its head.
    Object.defineProperty(watched, 'paused', { configurable: true, get: () => true });
    vi.advanceTimersByTime(500);
    expect(next.loading).toBe(true);

    pool.destroy();
    vi.useRealTimers();
  });

  it('plays the MP4 when a stream fails, and for the rest of the visit', async () => {
    withMediaSource(true);
    const { stream, media } = await load();
    const pool = new media.FeedPlayerPool();
    const video = pool.acquire(avcSlug)!;
    await settle(stream);

    instances[0].fail();
    expect(instances[0].destroyed).toBe(true);
    expect(video.getAttribute('src')).toBe(`${BASE}/${avcSlug}/avc.mp4`);

    pool.retain([]);
    pool.acquire(avcSlug);
    expect(instances).toHaveLength(1);
  });

  it('drops a stream that left the screen back to its first seconds', async () => {
    withMediaSource(true);
    const { stream, media } = await load();
    const pool = new media.FeedPlayerPool();
    const video = pool.acquire(avcSlug, 'auto')!;
    await settle(stream);
    video.dispatchEvent(new Event('playing'));

    pool.acquire(avcSlug, 'metadata');
    expect(instances[0].destroyed).toBe(true);
    expect(instances).toHaveLength(2);
    expect(instances[1].config.maxBufferLength).toBe(2);
  });

  it('lets streams go on the tap that leaves the page, and still restores them after pagehide', async () => {
    withMediaSource(true);
    const { stream, media } = await load();
    const lifecycle = await import('@/lib/video-lifecycle');
    lifecycle.installVideoPageLifecycle();
    const pool = new media.FeedPlayerPool();
    pool.acquire(avcSlug);
    await settle(stream);

    lifecycle.releaseStreamsForNavigation();
    expect(instances[0].destroyed).toBe(true);
    const pageEvent = (type: string, persisted: boolean) => {
      const event = new Event(type);
      Object.defineProperty(event, 'persisted', { value: persisted });
      window.dispatchEvent(event);
    };
    pageEvent('pagehide', true);
    pageEvent('pageshow', true);
    expect(instances).toHaveLength(2);
    expect(instances[1].destroyed).toBe(false);
    pool.destroy();
  });

  it('lets streams go on pagehide and picks them up on a back/forward restore', async () => {
    withMediaSource(true);
    const { stream, media } = await load();
    const { installVideoPageLifecycle } = await import('@/lib/video-lifecycle');
    installVideoPageLifecycle();
    const pool = new media.FeedPlayerPool();
    pool.acquire(avcSlug);
    await settle(stream);

    const pageEvent = (type: string, persisted: boolean) => {
      const event = new Event(type);
      Object.defineProperty(event, 'persisted', { value: persisted });
      window.dispatchEvent(event);
    };
    pageEvent('pagehide', true);
    expect(instances[0].destroyed).toBe(true);
    pageEvent('pageshow', true);
    expect(instances).toHaveLength(2);
    expect(instances[1].destroyed).toBe(false);
  });

  it('ships every playlist, word for word as on R2', async () => {
    const { stream } = await load();
    const { FEED_PLAYLISTS } = await import('@/data/feed-playlists');
    expect(Object.keys(FEED_PLAYLISTS)).toEqual(Object.keys(FEED_STREAMS));
    Object.entries(FEED_STREAMS).forEach(([slug, codecs]) => {
      expect(Object.keys(FEED_PLAYLISTS[slug])).toEqual([...codecs]);
    });
    expect(stream.expandPlaylist([800, [500, 300], [1_000_000, 466_667]], 'avc.mp4')).toBe(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-TARGETDURATION:1',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-MAP:URI="avc.mp4",BYTERANGE="800@0"',
        '#EXTINF:1.000000,',
        '#EXT-X-BYTERANGE:500@800',
        'avc.mp4',
        '#EXTINF:0.466667,',
        '#EXT-X-BYTERANGE:300@1300',
        'avc.mp4',
        '#EXT-X-ENDLIST',
        '',
      ].join('\n'),
    );
  });

  describe('the first request', () => {
    const file = `${BASE}/${avcSlug}/s1/avc.mp4`;
    const request = (rangeStart: number, rangeEnd: number, url = file) =>
      new Promise<string | ArrayBuffer>((resolve, reject) => {
        const Loader = instances[0].config.loader as unknown as new (config: object) => {
          load: (context: Request, config: object, callbacks: Callbacks) => void;
        };
        new Loader({}).load({ url, rangeStart, rangeEnd }, {}, {
          onSuccess: ({ data }) => resolve(data),
          onAbort: () => reject(new Error('aborted')),
        });
      });
    const start = async () => {
      withMediaSource(false);
      const { stream, media } = await load();
      const { FEED_PLAYLISTS } = await import('@/data/feed-playlists');
      const [init, sizes] = FEED_PLAYLISTS[avcSlug].avc!;
      await settle(stream);
      sent.length = 0;
      return { stream, media, init, first: sizes[0], second: sizes[1] };
    };

    it('brings the init and first segments together, and no playlist', async () => {
      const { media, init, first, second } = await start();
      const fetchMock = vi.fn(async () => new Response(new Uint8Array(init + first + second).fill(7), { status: 206 }));
      vi.stubGlobal('fetch', fetchMock);
      new media.FeedPlayerPool().acquire(avcSlug);
      await vi.waitFor(() => expect(instances).toHaveLength(1));

      expect(await request(0, 0, `${BASE}/${avcSlug}/s1/avc.m3u8`)).toContain('#EXTM3U');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(((await request(0, init)) as ArrayBuffer).byteLength).toBe(init);
      expect(((await request(init, init + first)) as ArrayBuffer).byteLength).toBe(first);
      expect(((await request(init + first, init + first + second)) as ArrayBuffer).byteLength).toBe(second);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(file, expect.objectContaining({ headers: { Range: `bytes=0-${init + first + second - 1}` } }));
      expect(sent).toEqual([]);
    });

    it('goes back to hls.js’s own requests when it fails', async () => {
      const { media, init } = await start();
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
      new media.FeedPlayerPool().acquire(avcSlug);
      await vi.waitFor(() => expect(instances).toHaveLength(1));
      void request(0, init);
      await vi.waitFor(() => expect(sent).toEqual([{ url: file, rangeStart: 0, rangeEnd: init }]));
    });

    it('uses a head loaded ahead, again and again', async () => {
      const { stream, media, init, first, second } = await start();
      const fetchMock = vi.fn(async () => new Response(new Uint8Array(init + first + second), { status: 206 }));
      vi.stubGlobal('fetch', fetchMock);
      await stream.prefetchStreamHead(avcSlug);
      await stream.prefetchStreamHead(avcSlug);
      new media.FeedPlayerPool().acquire(avcSlug);
      await vi.waitFor(() => expect(instances).toHaveLength(1));
      await request(0, init);
      await request(init, init + first);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it('stops loading openings ahead once memory is full, except for a tap', async () => {
    withMediaSource(true);
    const { stream } = await load();
    const { FEED_PLAYLISTS } = await import('@/data/feed-playlists');
    let asked = 0;
    let bytes = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, { headers }: { headers: { Range: string } }) => {
      const size = Number(headers.Range.split('-')[1]) + 1;
      asked += 1;
      bytes += size;
      return new Response(new Uint8Array(size), { status: 206 });
    }));
    const slugs = Object.keys(FEED_PLAYLISTS);
    for (const slug of slugs) await stream.prefetchStreamHead(slug);
    const first = asked;
    expect(bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    for (const slug of slugs) await stream.prefetchStreamHead(slug);
    expect(asked).toBe(first);
    for (const slug of slugs) await stream.prefetchStreamHead(slug, true);
    expect(asked).toBeGreaterThan(first);
  });

  it('holds the reels around the one on screen until its opening is in', async () => {
    withMediaSource(true);
    const { stream, media } = await load();
    const pool = new media.FeedPlayerPool();
    await settle(stream);
    pool.focus(avcSlug);
    pool.acquire(hevcSlug, 'metadata');
    const active = pool.acquire(avcSlug)!;
    const [around, onScreen] = instances;
    expect(around.loading).toBe(false);
    expect(onScreen.loading).toBe(true);

    Object.defineProperty(active, 'buffered', { value: { length: 1, start: () => 0, end: () => 2 } });
    pool.focus(undefined);
    pool.focus(avcSlug);
    expect(around.loading).toBe(true);
    pool.destroy();
  });
});
