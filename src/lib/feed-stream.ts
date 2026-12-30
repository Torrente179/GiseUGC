import type HlsType from 'hls.js/light';
import type { HlsConfig, Loader, LoaderCallbacks, LoaderConfiguration, LoaderContext } from 'hls.js/light';
import type { CompactPlaylist, FEED_PLAYLISTS } from '@/data/feed-playlists';
import { FEED_MEDIA_VERSION } from '@/data/feed-renditions';
import { FEED_STREAM_VERSION, FEED_STREAMS } from '@/data/feed-streams';
import { R2_MEDIA_BASE_URL } from '@/data/portfolio-clips';

/**
 * The feed's reels as streams (scripts/stream-feed.mjs): the feed MP4s'
 * bit-identical audio and video in 1 s fragments, played through Media
 * Source with hls.js (ManagedMediaSource on iPhone).
 *
 * A plain <video> on iPhone loads nothing until it plays, and Safari never
 * reuses a video download, so a reel could only start buffering the moment it
 * was shown. Through Media Source the page does the loading itself:
 *   • a reel about to be shown (the next, the previous, the first reel while
 *     the section is a screen away) loads its first seconds and waits, and
 *     only while the reel that plays has enough buffered ahead;
 *   • the reel that plays buffers ahead of the playhead and keeps what it has
 *     played, so its loop back to 0 does not stall on a refetch (measured: a
 *     1 s freeze per loop with a 6 s back buffer, ~0.1 s without). Memory
 *     stays bounded all the same: ManagedMediaSource lets iOS evict under
 *     pressure, and a reel that leaves the screen is cut back to its head
 *     (FeedPlayerPool.acquire).
 *
 * A stream starts in one request, not three in a row: the playlists ship with
 * the site (src/data/feed-playlists.ts), and the init segment comes in the same
 * range request as the first segments (StreamHead).
 *
 * Measured in WebKit at 20 Mbps: a reel whose head was loaded starts in
 * ~0.16 s, where the same file as a plain <video> took 1.2 s (3 Mbps reel) to
 * 7.6 s (24 Mbps reel).
 */

type Hls = InstanceType<typeof HlsType>;
export type HlsConstructor = typeof HlsType;
export type StreamCodec = 'hevc' | 'avc';

/** Loaded ahead for a reel that is about to be shown. */
const HEAD_SECONDS = 2;
/**
 * The reel that plays owns the connection until it has this much buffered
 * ahead: the reels around it stop loading meanwhile (FeedPlayerPool). At
 * 20 Mbps, a 15 Mbps reel stalled for seconds when the next reel's head
 * loaded at the same time.
 */
const HUNGRY_SECONDS = 4;
/** Kept ahead of the playhead while a reel plays. */
const PLAYING_SECONDS = 20;
/** Cap on what one reel holds ahead, whatever its bitrate. */
const MAX_BUFFER_BYTES = 40 * 1000 * 1000;

const HEVC_STREAM_TYPE = 'video/mp4; codecs="hvc1.1.6.L150.B0"';

type MediaSourceLike = { isTypeSupported: (type: string) => boolean };

const mediaSource = (): MediaSourceLike | null => {
  if (typeof window === 'undefined') return null;
  const scope = window as Window & { ManagedMediaSource?: MediaSourceLike; MediaSource?: MediaSourceLike };
  return scope.ManagedMediaSource ?? scope.MediaSource ?? null;
};

/** Reels whose stream failed this visit: they play their MP4 instead. */
const failed = new Set<string>();

/** The codec to stream this reel in, or `null` to play its MP4. */
export const streamCodecFor = (slug: string): StreamCodec | null => {
  const codecs = FEED_STREAMS[slug];
  const source = mediaSource();
  if (!codecs || !source || failed.has(slug)) return null;
  if (codecs.includes('hevc') && source.isTypeSupported(HEVC_STREAM_TYPE)) return 'hevc';
  return codecs.includes('avc') ? 'avc' : null;
};

export const markStreamFailed = (slug: string) => {
  failed.add(slug);
};

export const feedStreamSrc = (slug: string, codec: StreamCodec) =>
  `${R2_MEDIA_BASE_URL}/videos/feed/${FEED_MEDIA_VERSION}/${slug}/${FEED_STREAM_VERSION}/${codec}.m3u8`;

let hlsModule: Promise<HlsConstructor | null> | null = null;
let playlists: typeof FEED_PLAYLISTS = {};

/** hls.js and the playlists, once per page; `null` where Media Source is missing. */
export const loadHls = () => {
  hlsModule ??= Promise.all([
    import('hls.js/light'),
    // Without them every stream fetches its playlist from R2.
    import('@/data/feed-playlists').then((data) => {
      playlists = data.FEED_PLAYLISTS;
    }, () => undefined),
  ])
    .then(([{ default: Hls }]) => (Hls.isSupported() ? Hls : null))
    .catch(() => null);
  return hlsModule;
};

/** The .m3u8 that scripts/lib/fmp4-playlist.mjs wrote to R2, word for word. */
export const expandPlaylist = ([init, sizes, durations]: CompactPlaylist, uri: string) => {
  let offset = init;
  const segments = sizes.flatMap((size, index) => {
    const lines = [`#EXTINF:${(durations[index] / 1e6).toFixed(6)},`, `#EXT-X-BYTERANGE:${size}@${offset}`, uri];
    offset += size;
    return lines;
  });
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...durations) / 1e6)}`,
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-MEDIA-SEQUENCE:0',
    `#EXT-X-MAP:URI="${uri}",BYTERANGE="${init}@0"`,
    ...segments,
    '#EXT-X-ENDLIST',
    '',
  ].join('\n');
};

/** Gives up on a stalled head; hls.js then loads the parts itself, with retries. */
const HEAD_TIMEOUT_MS = 20_000;

/** Segments in a head: browsers start playing once the second one is in. */
const HEAD_SEGMENTS = 2;

/**
 * A stream's init segment and first segments in one range request. Each part is
 * handed over as soon as it is in.
 */
class StreamHead {
  readonly parts: { start: number; end: number; data: Promise<ArrayBuffer> }[];
  readonly bytes: number;
  loaded = false;
  /** Settles when the download is over; rejects if it failed. */
  readonly done: Promise<void>;
  private readonly controller = new AbortController();

  constructor(url: string, [init, sizes]: CompactPlaylist) {
    let end = 0;
    const deliver: ((data: ArrayBuffer) => void)[] = [];
    const fail: ((error: unknown) => void)[] = [];
    this.parts = [init, ...sizes.slice(0, HEAD_SEGMENTS)].map((size) => {
      const start = end;
      end += size;
      const data = new Promise<ArrayBuffer>((resolve, reject) => {
        deliver.push(resolve);
        fail.push(reject);
      });
      data.catch(() => undefined);
      return { start, end, data };
    });
    this.bytes = end;
    this.done = this.download(url, deliver);
    this.done.catch((error: unknown) => fail.forEach((reject) => reject(error)));
  }

  private async download(url: string, deliver: ((data: ArrayBuffer) => void)[]) {
    const timeout = globalThis.setTimeout(() => this.controller.abort(), HEAD_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        credentials: 'omit',
        headers: { Range: `bytes=0-${this.bytes - 1}` },
        signal: this.controller.signal,
      });
      if (response.status !== 206 || !response.body) throw new Error(`Head: ${response.status}`);
      const reader = response.body.getReader();
      const buffers = this.parts.map(({ start, end }) => new Uint8Array(end - start));
      let at = 0;
      let part = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let rest = value;
        while (rest.length && part < buffers.length) {
          const { start, end } = this.parts[part];
          const piece = rest.subarray(0, end - at);
          buffers[part].set(piece, at - start);
          at += piece.length;
          rest = rest.subarray(piece.length);
          if (at === end) {
            deliver[part](buffers[part].buffer);
            part += 1;
          }
        }
      }
      if (at !== this.bytes) throw new Error(`Head: ${at} of ${this.bytes} bytes`);
      this.loaded = true;
    } finally {
      globalThis.clearTimeout(timeout);
    }
  }

  abort() {
    this.controller.abort();
  }
}

/**
 * Heads loaded ahead for reels the visitor may open, kept so that a rotating
 * card does not download them again every turn.
 */
const spareHeads = new Map<string, StreamHead>();
const SPARE_HEAD_BYTES = 16 * 1024 * 1024;

const streamFile = (src: string) => src.replace(/m3u8$/u, 'mp4');

const playlistFor = (slug: string, codec: StreamCodec) => playlists[slug]?.[codec];

const startHead = (src: string, playlist: CompactPlaylist) => new StreamHead(streamFile(src), playlist);

/**
 * Loads a reel's opening into memory, for the reel a tap would open. When
 * memory is full it does nothing, so a card left turning stops downloading;
 * with `makeRoom` (the tap is coming) the oldest heads go instead.
 * Settles when the download is over.
 */
export const prefetchStreamHead = async (slug: string, makeRoom = false) => {
  if (!(await loadHls())) return;
  const codec = streamCodecFor(slug);
  const playlist = codec && playlistFor(slug, codec);
  if (!playlist) return;
  const src = feedStreamSrc(slug, codec);
  let head = spareHeads.get(src);
  if (!head) {
    const [init, sizes] = playlist;
    let total = sizes.slice(0, HEAD_SEGMENTS).reduce((sum, size) => sum + size, init);
    spareHeads.forEach(({ bytes }) => {
      total += bytes;
    });
    if (total > SPARE_HEAD_BYTES && !makeRoom) return;
    for (const [other, { bytes }] of spareHeads) {
      if (total <= SPARE_HEAD_BYTES) break;
      dropHead(other);
      total -= bytes;
    }
    head = startHead(src, playlist);
    spareHeads.set(src, head);
  }
  await head.done.catch(() => {
    if (spareHeads.get(src) === head) spareHeads.delete(src);
  });
};

const dropHead = (src: string) => {
  spareHeads.get(src)?.abort();
  spareHeads.delete(src);
};

/** Stops heads still loading, except this reel's: it is the one on screen. */
export const stopOtherHeads = (slug: string | undefined) => {
  spareHeads.forEach((head, src) => {
    if (!head.loaded && !(slug && src.includes(`/${slug}/`))) dropHead(src);
  });
};

/** Frees the heads loaded ahead (the page is leaving). */
export const dropStreamHeads = () => {
  [...spareHeads.keys()].forEach(dropHead);
};

/** hls.js loaders that answer from the shipped playlist and the stream's head. */
const createLoaders = (Hls: HlsConstructor, src: string, playlist: CompactPlaylist) => {
  const file = streamFile(src);
  const uri = file.slice(file.lastIndexOf('/') + 1);
  let head: StreamHead | null = spareHeads.get(src) ?? null;
  /** The head this stream started itself; a kept one may still serve others. */
  let own: StreamHead | null = null;

  /** What this request can be answered with, or `null` to send it as usual. */
  const answer = (context: LoaderContext): Promise<string | ArrayBuffer> | null => {
    if (context.url === src) return Promise.resolve(expandPlaylist(playlist, uri));
    if (context.rangeStart === 0 && context.rangeEnd === playlist[0] && !head) {
      head = startHead(src, playlist);
      own = head;
    }
    const from = head;
    const index = from?.parts.findIndex(({ start, end }) => context.rangeStart === start && context.rangeEnd === end) ?? -1;
    if (!from || index < 0) return null;
    // Media Source has it all from here on; a refetch goes to the browser cache.
    if (index === from.parts.length - 1) head = null;
    // hls.js may rewrite a segment's timestamps in place; a kept head stays as is.
    const { data } = from.parts[index];
    return spareHeads.get(src) === from ? data.then((part) => part.slice(0)) : data;
  };

  const Base = Hls.DefaultConfig.loader;
  class HeadLoader implements Loader<LoaderContext> {
    private readonly inner: Loader<LoaderContext>;
    private cancel: (() => void) | null = null;
    readonly stats: Loader<LoaderContext>['stats'];
    context: LoaderContext | null = null;

    constructor(config: HlsConfig) {
      this.inner = new Base(config);
      this.stats = this.inner.stats;
    }

    load(context: LoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>) {
      this.context = context;
      const pending = answer(context);
      if (!pending) {
        this.inner.load(context, config, callbacks);
        return;
      }
      const start = performance.now();
      let live = true;
      this.cancel = () => {
        live = false;
        this.cancel = null;
        this.stats.aborted = true;
        callbacks.onAbort?.(this.stats, context, null);
      };
      pending.then(
        (data) => {
          if (!live) return;
          this.cancel = null;
          const now = performance.now();
          const size = typeof data === 'string' ? data.length : data.byteLength;
          Object.assign(this.stats, { loaded: size, total: size });
          Object.assign(this.stats.loading, { start, first: now, end: now });
          callbacks.onSuccess({ url: context.url, data, code: 200 }, this.stats, context, null);
        },
        () => {
          if (!live) return;
          // The head failed: hls.js loads this part itself, with its retries.
          this.cancel = null;
          head = null;
          this.inner.load(context, config, callbacks);
        },
      );
    }

    abort() {
      if (this.cancel) this.cancel();
      else this.inner.abort();
    }

    destroy() {
      this.cancel?.();
      this.inner.destroy();
    }

    getCacheAge() {
      return this.inner.getCacheAge?.() ?? null;
    }

    getResponseHeader(name: string) {
      return this.inner.getResponseHeader?.(name) ?? null;
    }
  }

  const abort = () => own?.abort();
  return { loader: HeadLoader, abort };
};

/** One reel's stream on one pooled <video>. */
export class FeedStream {
  private readonly hls: Hls;
  /** Holding for the reel that plays: fetches nothing more meanwhile. */
  private held = false;
  /** Has played: buffers PLAYING_SECONDS ahead from then on. */
  private started = false;
  private readonly abortHead: () => void;

  constructor(
    Hls: HlsConstructor,
    private readonly video: HTMLVideoElement,
    slug: string,
    codec: StreamCodec,
    onFailure: () => void,
  ) {
    const src = feedStreamSrc(slug, codec);
    const playlist = playlistFor(slug, codec);
    const loaders = playlist ? createLoaders(Hls, src, playlist) : null;
    this.abortHead = loaders?.abort ?? (() => undefined);
    this.hls = new Hls({
      ...(loaders ? { loader: loaders.loader } : {}),
      // The site's CSP has no worker-src for blob: workers, and fMP4 needs
      // no transmuxing, so the main thread does the little there is.
      enableWorker: false,
      startPosition: 0,
      autoStartLoad: true,
      maxBufferLength: HEAD_SECONDS,
      maxMaxBufferLength: HEAD_SECONDS,
      maxBufferSize: MAX_BUFFER_BYTES,
      capLevelToPlayerSize: false,
      testBandwidth: false,
    });
    this.hls.on(Hls.Events.ERROR, (_event, data) => {
      if (data.fatal) onFailure();
    });
    video.addEventListener('playing', this.bufferAhead);
    this.hls.loadSource(src);
    this.hls.attachMedia(video);
  }

  /**
   * What the stream buffers ahead: nothing while held, its head before it
   * plays, PLAYING_SECONDS once it has. hls.js reads these on every tick.
   * (Holding by buffer target, not stopLoad(): a stopLoad() before the
   * playlist arrives aborts it, and that reel never loads again.)
   */
  private applyTarget() {
    const seconds = this.held ? 0 : this.started ? PLAYING_SECONDS : HEAD_SECONDS;
    this.hls.config.maxBufferLength = seconds;
    this.hls.config.maxMaxBufferLength = seconds;
  }

  private readonly bufferAhead = () => {
    this.started = true;
    this.applyTarget();
  };

  /** Playing, or meant to be (a stalled reel still counts). */
  get playing() {
    return !this.video.paused;
  }

  /** Playing with less than HUNGRY_SECONDS ahead, and more still to load. */
  get hungry() {
    if (!this.playing) return false;
    const { buffered, currentTime, duration } = this.video;
    for (let i = 0; i < buffered.length; i += 1) {
      // The first frame of some reels sits at 0.1 s, so allow a small hole.
      if (buffered.start(i) - 0.25 > currentTime || buffered.end(i) < currentTime) continue;
      const end = buffered.end(i);
      return end - currentTime < HUNGRY_SECONDS && !(duration - end < 0.25);
    }
    return true;
  }

  /** Has enough of its opening for playback to start at once. */
  get headLoaded() {
    const { buffered, duration } = this.video;
    if (!buffered.length) return false;
    const end = buffered.end(buffered.length - 1);
    return end >= HEAD_SECONDS / 2 || duration - end < 0.25;
  }

  /** Lets the stream load, or holds it while another reel needs the connection. */
  setLoading(loading: boolean) {
    if (loading === !this.held) return;
    this.held = !loading;
    this.applyTarget();
  }

  destroy() {
    this.video.removeEventListener('playing', this.bufferAhead);
    this.hls.destroy();
    this.abortHead();
  }
}
