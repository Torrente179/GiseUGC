import { R2_MEDIA_BASE_URL } from '@/data/portfolio-clips';
import { FEED_MEDIA, FEED_MEDIA_VERSION, type FeedRendition } from '@/data/feed-renditions';
import type { GrowingFile } from '@/lib/progressive-loop';
import { getConnectionProfile } from '@/lib/media-playback-scheduler';
import {
  dropStreamHeads,
  FeedStream,
  loadHls,
  markStreamFailed,
  prefetchStreamHead,
  stopOtherHeads,
  streamCodecFor,
  type HlsConstructor,
} from '@/lib/feed-stream';
import {
  markManagedVideo,
  onVideosResumed,
  onVideosSuspended,
  playAfterRestore,
  releaseVideo,
  trackOffPageVideo,
  unmarkManagedVideo,
  untrackOffPageVideo,
} from '@/lib/video-lifecycle';

/**
 * The site's video files (encoded by scripts/encode-feed.mjs): one
 * progressive, fast-start MP4 per reel, at the master's own quality. The
 * original stream itself wherever the master allows it, near-transparent
 * otherwise. A single request reaches the first frame at full resolution, where
 * the HLS ladders took four sequential requests and opened on a 360–540p rung.
 * HEVC goes to every browser that decodes it in hardware (Safari / iOS, Chrome
 * on most phones and Macs) when the master is HEVC; H.264 to everything else.
 *
 * Every part of the site still names its videos by their R2 URLs (main, mobile,
 * preview, HLS). `resolveFeedSource` maps any of those to the matching file
 * here, which is how AdaptiveVideo upgrades every player at once.
 *
 * The portfolio feed adds a small pool of reused <video> elements:
 *   • the next reel is already loading before a swipe lands, and the previous
 *     one has its first frame;
 *   • a reel's element moves between the in-page card and the full-screen
 *     feed, so opening it does not restart or reload the video;
 *   • iOS lets an element play with sound only once a tap has "blessed" it, so
 *     a tap blesses the whole pool and sound survives every swipe after it.
 *
 * Phones hold little decoded video at once, so the pool keeps three players at
 * most and only one of them buffers a whole reel: the one on screen, then the
 * next once the one on screen can play through.
 *
 * Where the browser has Media Source, the pool plays each reel's stream
 * (src/lib/feed-stream.ts) instead of its MP4: same bytes, but the first
 * seconds of the reels around the one on screen are loaded ahead, so a swipe
 * or the first view starts at once, iPhone included. The MP4 stands in
 * wherever streams are missing or fail.
 */

export type FeedCodec = 'hevc' | 'avc';
/** The whole reel, or the 6 s silent loop of its opening that cards and the hero play. */
export type FeedKind = 'full' | 'preview';
export type FeedMedia = FeedRendition & { slug: string };

// Main@5.0 covers the 1440 × 2560 master; every HEVC-capable phone decodes it.
export const HEVC_TYPE = 'video/mp4; codecs="hvc1.1.6.L150.B0"';
/** Active reel + the next + the previous, and one spare for the hand-over. */
const POOL_SIZE = 4;
/**
 * Preview loops held in memory for the next turn of a rotating card (each is a
 * 6 s file of 3–20 MB). Four of the largest fit; the oldest unused one goes.
 */
const PREVIEW_CACHE_BYTES = 64 * 1024 * 1024;
const PREVIEW_PATH = /\/preview\.(?:hevc|avc)\.mp4$/u;

/** Same rule as `slugify` in scripts/encode-feed.mjs. */
export const slugifyMediaName = (name: string) =>
  name
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '');

const R2_VIDEO_PATH =
  /\/videos\/(?:(main|mobile|previews)\/([^/?#]+?)(?:-mobile|-preview)?\.[a-z0-9]+|hls\/([^/?#]+)\/(main|mobile|preview)\/master\.m3u8)(?:[?#]|$)/iu;

/** The master a site video URL belongs to, and which cut of it the URL asked for. */
export const parseMediaUrl = (url: string | undefined): { slug: string; kind: FeedKind } | null => {
  if (!url) return null;
  let path = url;
  try {
    path = decodeURIComponent(url);
  } catch {
    // Leave a malformed escape as it is; the pattern simply won't match it.
  }
  const match = R2_VIDEO_PATH.exec(path);
  if (!match) return null;
  const [, folder, file, hlsBase, hlsRendition] = match;
  const name = file ?? hlsBase;
  if (!name) return null;
  const preview = folder === 'previews' || hlsRendition === 'preview';
  return { slug: slugifyMediaName(name), kind: preview ? 'preview' : 'full' };
};

export const getFeedMedia = (slug: string | undefined): FeedMedia | null => {
  if (!slug) return null;
  const rendition = FEED_MEDIA[slug];
  return rendition ? { ...rendition, slug } : null;
};

/** A reel's files, found through its master URL. */
export const getClipFeedMedia = (clip: { mainSrc: string }) => getFeedMedia(parseMediaUrl(clip.mainSrc)?.slug);

/** Landscape reels play whole, over a blurred fill, instead of as a sliver. */
export const isLandscapeRendition = (media: FeedRendition) => media.width > media.height;

let hevcSupport: boolean | null = null;

/** Whether this browser decodes `HEVC_TYPE` (cached per page). */
export const canPlayHevc = () => {
  if (hevcSupport !== null) return hevcSupport;
  if (typeof document === 'undefined') return false;
  hevcSupport = document.createElement('video').canPlayType(HEVC_TYPE) !== '';
  return hevcSupport;
};

export const getFeedCodec = (media: FeedRendition): FeedCodec => (media.hevc && canPlayHevc() ? 'hevc' : 'avc');

export const feedVideoSrc = (media: FeedMedia, kind: FeedKind = 'full', codec: FeedCodec = getFeedCodec(media)) =>
  `${R2_MEDIA_BASE_URL}/videos/feed/${FEED_MEDIA_VERSION}/${media.slug}/${kind === 'preview' ? 'preview.' : ''}${codec}.mp4`;

/** Frame 0 of the master, so the hand-over from poster to video is invisible. */
export const feedPosterSrc = (media: FeedMedia, size: 'full' | 'small' = 'full') =>
  `/uploads/videos/feed/${FEED_MEDIA_VERSION}/${media.slug}${size === 'small' ? '-sm' : ''}.webp`;

/**
 * The feed file for any site video URL (main, mobile, preview MP4 or HLS
 * master), or `null` for a video without feed files. Client-only: the codec
 * depends on the browser.
 */
export const resolveFeedSource = (src?: string, hlsSrc?: string) => {
  const parsed = parseMediaUrl(src) ?? parseMediaUrl(hlsSrc);
  const media = getFeedMedia(parsed?.slug);
  if (!parsed || !media) return null;
  return { media, kind: parsed.kind, src: feedVideoSrc(media, parsed.kind) };
};

type Download = {
  controller: AbortController;
  /** What is in so far; there from the first bytes on. */
  file?: GrowingFile;
  /** The rest of the file: when it began, and how long the file is. */
  rest?: { startedAt: number; from: number; total: number };
  /** Set while only the opening is in: call it to fetch the rest. */
  resume?: () => void;
};

type PreviewEntry = {
  /** The loop as a blob: URL once it has downloaded. */
  objectUrl?: string;
  bytes: number;
  pending?: Promise<void>;
  /** The download in progress. */
  download?: Download;
  /** Players showing it right now; an entry in use is never revoked. */
  users: number;
  usedAt: number;
};

const previews = new Map<string, PreviewEntry>();

const trimPreviews = (budget = PREVIEW_CACHE_BYTES) => {
  let total = 0;
  previews.forEach((entry) => {
    total += entry.bytes;
  });
  const oldestFirst = [...previews.entries()].sort(([, a], [, b]) => a.usedAt - b.usedAt);
  for (const [url, entry] of oldestFirst) {
    if (total <= budget) break;
    if (entry.users > 0 || !entry.objectUrl) continue;
    URL.revokeObjectURL(entry.objectUrl);
    previews.delete(url);
    total -= entry.bytes;
  }
};

/*
 * One connection, one order: the video on screen first, then the loop that
 * shows next, then the opening seconds of the reel a tap would open. Loading
 * them side by side made each start late (measured at 20 Mbps: a service
 * page's first loop stalled 3-5 times while the next one downloaded beside it).
 */

/** A loop on screen needs the connection until it has this much ahead. */
const LOOP_AHEAD_SECONDS = 3;
/** A download this close to done is worth waiting for, or finishing. */
const NEARLY_DONE_MS = 250;
/**
 * The next loop's opening, loaded even while the loop on screen is hungry (one
 * of 20 Mbps on a slower link always is), so the turn still starts at once.
 */
const OPENING_BYTES = 1024 * 1024;
/** The loop on screen has played this long before the opening may load. */
const OPENING_AFTER_SECONDS = 1;
/** A new player has asked for its video by then. */
const SETTLE_MS = 250;

/** Loops on screen that play from the network, not from memory. */
const streamingLoops = new Set<HTMLVideoElement>();
const LOOP_EVENTS = ['progress', 'timeupdate', 'canplaythrough', 'suspend'] as const;
/** What loads next once the connection is free; only the latest of each. */
const waiting: { loop?: string; head?: string } = {};
let headLoading = false;

const needsConnection = (video: HTMLVideoElement) => {
  const { buffered, currentTime, duration, networkState, readyState } = video;
  // The browser has stopped fetching: it holds all it wants.
  if (networkState === HTMLMediaElement.NETWORK_IDLE && readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return false;
  if (!buffered.length) return true;
  const end = buffered.end(buffered.length - 1);
  return end - currentTime < LOOP_AHEAD_SECONDS && !(duration - end < 0.25);
};

const openingMayLoad = () =>
  ![...livePools].some((pool) => pool.hungry) &&
  [...streamingLoops].every((video) => video.currentTime >= OPENING_AFTER_SECONDS || !needsConnection(video));

const screenNeedsConnection = () =>
  [...streamingLoops].some(needsConnection) || [...livePools].some((pool) => pool.hungry);

const nearlyDone = ({ download }: PreviewEntry) => {
  if (!download?.rest || !download.file) return false;
  const { startedAt, from, total } = download.rest;
  const got = download.file.loaded - from;
  return got > 0 && ((total - download.file.loaded) / got) * (performance.now() - startedAt) < NEARLY_DONE_MS;
};

/** progressive-loop.ts, fetched along with the first loop that loads ahead. */
let playWhileLoading: typeof import('@/lib/progressive-loop').playWhileLoading | null = null;

const downloadPreview = async (url: string, download: Download, openingFirst: boolean) => {
  const { signal } = download.controller;
  const request = async (range?: string) => {
    const response = await fetch(url, { mode: 'cors', credentials: 'omit', signal, ...(range ? { headers: { Range: range } } : {}) });
    if (!response.ok) throw new Error(String(response.status));
    return response;
  };
  /** Reads a response into the file, after what is already there. */
  const read = async (response: Response) => {
    const from = download.file?.loaded ?? 0;
    const total = from + Number(response.headers?.get('content-length'));
    const startedAt = performance.now();
    const data = new Uint8Array(total);
    if (download.file) data.set(download.file.data);
    const file: GrowingFile = download.file ?? { data, loaded: 0, onProgress: new Set() };
    file.data = data;
    download.file = file;
    if (from || !openingFirst) download.rest = { startedAt, from, total };
    const reader = response.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      data.set(value, file.loaded);
      file.loaded += value.length;
      file.onProgress.forEach((report) => report());
    }
    if (file.loaded !== total) throw new Error(`${file.loaded} of ${total} bytes`);
  };

  const first = await request(openingFirst ? `bytes=0-${OPENING_BYTES - 1}` : undefined);
  if (!first.body || !Number(first.headers?.get('content-length'))) {
    if (first.status !== 200) throw new Error(String(first.status));
    return first.blob();
  }
  await read(first);
  if (first.status === 206 && download.file!.loaded === OPENING_BYTES) {
    await new Promise<void>((resolve, reject) => {
      download.resume = resolve;
      signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
      loadWaiting();
    });
    download.resume = undefined;
    await read(await request(`bytes=${OPENING_BYTES}-`));
  }
  return new Blob([download.file!.data], { type: 'video/mp4' });
};

const startPreview = (url: string, openingFirst: boolean) => {
  const download: Download = { controller: new AbortController() };
  if (!playWhileLoading) {
    void import('@/lib/progressive-loop').then((module) => {
      playWhileLoading = module.playWhileLoading;
    }, () => undefined);
  }
  const entry: PreviewEntry = { bytes: 0, users: 0, usedAt: performance.now(), download };
  previews.set(url, entry);
  entry.pending = downloadPreview(url, download, openingFirst)
    .then((blob) => {
      if (previews.get(url) !== entry) return;
      entry.objectUrl = URL.createObjectURL(blob);
      entry.bytes = blob.size;
      trimPreviews();
    })
    .catch(() => {
      if (previews.get(url) === entry) previews.delete(url);
      const { file } = download;
      if (!file) return;
      file.failed = true;
      file.onProgress.forEach((report) => report());
    })
    .finally(() => {
      entry.pending = undefined;
      entry.download = undefined;
      loadWaiting();
    });
};

/** Starts what is waiting, one download at a time, once the screen is served. */
const loadWaiting = () => {
  const busy = screenNeedsConnection();
  const loading = [...previews.values()].filter((entry) => entry.pending);
  if (!busy) loading.forEach((entry) => entry.download?.resume?.());
  if (loading.length || headLoading) return;
  if (waiting.loop && (!busy || openingMayLoad())) {
    const url = waiting.loop;
    waiting.loop = undefined;
    startPreview(url, busy);
    return;
  }
  if (busy || !waiting.head) return;
  const slug = waiting.head;
  waiting.head = undefined;
  headLoading = true;
  void prefetchStreamHead(slug).finally(() => {
    headLoading = false;
    loadWaiting();
  });
};

/** A card asks ahead as it turns; its new player gets to ask first. */
const loadWaitingSoon = () => {
  window.setTimeout(() => {
    // Still held at its opening while another loop is asked for: the card
    // moved on without showing it.
    previews.forEach((entry, url) => {
      if (!entry.download?.resume || !waiting.loop || waiting.loop === url) return;
      previews.delete(url);
      entry.download.controller.abort();
    });
    loadWaiting();
  }, SETTLE_MS);
};

/** Stops background downloads that would slow down what is now on screen. */
const yieldConnection = (slug?: string) => {
  stopOtherHeads(slug);
  waiting.loop = undefined;
  waiting.head = undefined;
  previews.forEach((entry, url) => {
    // One that a player on screen is showing goes on.
    if (!entry.download || entry.download.file?.playing?.() || nearlyDone(entry)) return;
    previews.delete(url);
    entry.download.controller.abort();
  });
};

/** A loop on screen plays from the network, or is about to; returns the call that ends that. */
export const trackStreamingLoop = (video: HTMLVideoElement) => {
  streamingLoops.add(video);
  LOOP_EVENTS.forEach((name) => video.addEventListener(name, loadWaiting));
  return () => {
    streamingLoops.delete(video);
    LOOP_EVENTS.forEach((name) => video.removeEventListener(name, loadWaiting));
    loadWaitingSoon();
  };
};

/**
 * Downloads the preview loop a rotating card shows next (the hero's next reel,
 * the next cut in a deck, the next story), once, and keeps it in memory so the
 * turn plays at once and every later turn costs nothing. It starts when the
 * loop on screen no longer needs the connection.
 *
 * Safari never caches the range requests a <video> makes, so the old warm-up,
 * a hidden <video> buffering the same URL, downloaded every loop twice there
 * and gave the real player nothing (measured in WebKit). A whole-file fetch is
 * one download that every browser can play from.
 */
export const warmFeedVideo = (url: string | null | undefined) => {
  if (!url || !PREVIEW_PATH.test(url) || typeof window === 'undefined' || typeof fetch === 'undefined') return;
  const existing = previews.get(url);
  if (existing) {
    existing.usedAt = performance.now();
    return;
  }
  if (getConnectionProfile().constrained) return;
  waiting.loop = url;
  loadWaitingSoon();
};

/**
 * Loads the opening seconds of the reel a tap would open, after everything the
 * screen needs, so the theater starts on it at once.
 */
export const warmReelHead = (slug: string | undefined) => {
  if (!slug || typeof window === 'undefined' || typeof fetch === 'undefined' || getConnectionProfile().slow) return;
  waiting.head = slug;
  loadWaitingSoon();
};

/** The same, at once: the mouse button is down on the reel's card. */
export const loadReelHead = (slug: string | undefined) => {
  if (slug) void prefetchStreamHead(slug, true);
};

/**
 * The downloaded loop for a preview URL, held for one player until
 * `releaseFeedPreview`. `null` if it has not been warmed.
 */
export const holdFeedPreview = (url: string) => {
  const entry = previews.get(url);
  if (!entry?.objectUrl) return null;
  entry.users += 1;
  entry.usedAt = performance.now();
  return entry.objectUrl;
};

export const releaseFeedPreview = (url: string) => {
  const entry = previews.get(url);
  if (!entry) return;
  entry.users = Math.max(0, entry.users - 1);
  trimPreviews();
};

/** Settles when a warm-up of this URL that is still downloading is done. */
export const pendingFeedPreview = (url: string) => previews.get(url)?.pending ?? null;

/**
 * The loop is on screen while its warm-up still has a way to go: a URL that
 * plays it from the bytes as they come in, so it starts on its first frames and
 * is still downloaded once. `null` when it is about to finish anyway, or cannot
 * play this way; then wait for `pendingFeedPreview`.
 */
export const playPendingPreview = (url: string) => {
  const entry = previews.get(url);
  entry?.download?.resume?.();
  if (!entry?.download?.file || nearlyDone(entry)) return null;
  return playWhileLoading?.(entry.download.file) ?? null;
};

const createVideo = () => {
  const video = document.createElement('video');
  video.className = 'rf-media-video';
  video.muted = true;
  video.defaultMuted = true;
  video.setAttribute('muted', '');
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.disablePictureInPicture = true;
  video.setAttribute('disableremoteplayback', '');
  video.addEventListener('loadeddata', () => {
    video.dataset.ready = 'true';
  });
  video.addEventListener('emptied', () => {
    delete video.dataset.ready;
  });
  trackOffPageVideo(video);
  return video;
};

type Suspended = { slug: string; time: number; playing: boolean };

const livePools = new Set<FeedPlayerPool>();

if (typeof window !== 'undefined') {
  onVideosSuspended(() => {
    livePools.forEach((pool) => pool.suspend());
    // A page going into the back/forward cache keeps only the loops on screen.
    yieldConnection();
    dropStreamHeads();
    trimPreviews(0);
  });
  onVideosResumed(() => livePools.forEach((pool) => pool.resume()));
}

/** The portfolio feed's reused <video> elements, keyed by master slug. */
export class FeedPlayerPool {
  private readonly assigned = new Map<string, HTMLVideoElement>();
  private readonly free: HTMLVideoElement[] = [];
  private readonly streams = new Map<HTMLVideoElement, FeedStream>();
  private Hls: HlsConstructor | null = null;
  private hlsSettled = false;
  private scheduler: number | null = null;
  private suspended: Suspended[] = [];
  private blessed = false;
  /** The reel on screen, or about to be: its opening loads before any other. */
  private focused: string | undefined;

  constructor() {
    if (typeof window === 'undefined') return;
    livePools.add(this);
    void loadHls().then((Hls) => {
      this.Hls = Hls;
      this.hlsSettled = true;
      // Reels acquired while hls.js was loading get their source now.
      this.assigned.forEach((video, slug) => {
        if (!this.streams.has(video) && !video.hasAttribute('src')) this.attach(slug, video);
      });
    });
  }

  /**
   * The reel's element, loading. `null` when the reel has no feed files.
   * `metadata` loads the first frame only (a stream: its first seconds).
   * Asked of a reel that has left the screen, it also drops what that reel had
   * buffered, so the element going back to "previous" does not hold a whole
   * reel in memory.
   */
  acquire(slug: string, preload: 'auto' | 'metadata' = 'auto'): HTMLVideoElement | null {
    const existing = this.assigned.get(slug);
    if (existing) {
      if (preload === 'auto') {
        existing.preload = 'auto';
      } else if (existing.preload === 'auto' && !existing.isConnected) {
        this.detach(existing);
        existing.preload = 'metadata';
        this.attach(slug, existing);
      }
      return existing;
    }
    if (!getFeedMedia(slug) || typeof document === 'undefined') return null;

    const video = this.free.pop() ?? createVideo();
    video.preload = preload;
    video.muted = true;
    this.assigned.set(slug, video);
    this.attach(slug, video);
    return video;
  }

  peek(slug: string) {
    return this.assigned.get(slug) ?? null;
  }

  /** Gives the element its source: the reel's stream, else its MP4. */
  private attach(slug: string, video: HTMLVideoElement) {
    const media = getFeedMedia(slug);
    if (!media) return;
    const codec = streamCodecFor(slug);
    if (codec && !this.hlsSettled) return; // attached once hls.js is in
    if (codec && this.Hls) {
      markManagedVideo(video);
      this.streams.set(video, new FeedStream(this.Hls, video, slug, codec, () => this.fallBack(slug, video)));
      this.prioritise();
      return;
    }
    video.src = feedVideoSrc(media);
  }

  /** Takes the source away: the stream torn down, or the MP4 released. */
  private detach(video: HTMLVideoElement) {
    const stream = this.streams.get(video);
    if (stream) {
      stream.destroy();
      this.streams.delete(video);
      unmarkManagedVideo(video);
    }
    releaseVideo(video);
  }

  /** Names the reel on screen. Call it before acquiring the ones around it. */
  focus(slug: string | undefined) {
    if (this.focused === slug) return;
    this.focused = slug;
    this.prioritise();
    if (this.hungry) yieldConnection(slug);
  }

  /** The reel on screen is still loading its opening, or runs low as it plays. */
  get hungry() {
    if ([...this.streams.values()].some((stream) => stream.hungry)) return true;
    const video = this.focused === undefined ? undefined : this.assigned.get(this.focused);
    if (!video || !streamCodecFor(this.focused!) || (this.hlsSettled && !this.Hls)) return false;
    return !this.streams.get(video)?.headLoaded;
  }

  /**
   * The reel on screen comes first: until its opening is in, and while it
   * plays with little buffered ahead, the reels around it hold their loading,
   * so it never waits for a head that may never be watched. Checked twice a
   * second while streams exist.
   */
  private readonly prioritise = () => {
    const { hungry } = this;
    this.streams.forEach((stream, video) => {
      const first = stream.playing || (this.focused !== undefined && this.assigned.get(this.focused) === video);
      stream.setLoading(first || !hungry);
    });
    if (!hungry) loadWaiting();
    if (this.streams.size && this.scheduler === null) {
      this.scheduler = window.setInterval(this.prioritise, 500);
    } else if (!this.streams.size && this.scheduler !== null) {
      window.clearInterval(this.scheduler);
      this.scheduler = null;
    }
  };

  /** A stream failed: this reel plays its MP4 for the rest of the visit. */
  private fallBack(slug: string, video: HTMLVideoElement) {
    markStreamFailed(slug);
    if (this.assigned.get(slug) !== video) return;
    const playing = !video.paused;
    this.detach(video);
    this.attach(slug, video);
    if (playing) void video.play().catch(() => undefined);
  }

  /** Keeps these reels loaded and returns every other element to the pool. */
  retain(slugs: Iterable<string>) {
    const keep = new Set(slugs);
    this.assigned.forEach((video, slug) => {
      if (keep.has(slug)) return;
      this.assigned.delete(slug);
      this.detach(video);
      video.remove();
      if (this.free.length < POOL_SIZE) this.free.push(video);
      else untrackOffPageVideo(video);
    });
  }

  /**
   * `pagehide`: streams let go of their Media Source (the MP4 elements are
   * released by video-lifecycle.ts), remembering where they were.
   */
  suspend() {
    // Called on the tap that leaves the page and again on pagehide: the
    // second call finds nothing streaming and keeps what the first saved.
    this.assigned.forEach((video, slug) => {
      if (!this.streams.has(video)) return;
      this.suspended.push({ slug, time: video.currentTime, playing: !video.paused });
      this.detach(video);
    });
  }

  /** A restore from the back/forward cache: streams pick up where they were. */
  resume() {
    this.suspended.forEach(({ slug, time, playing }) => {
      const video = this.assigned.get(slug);
      if (!video || this.streams.has(video)) return;
      this.attach(slug, video);
      if (time > 0) {
        video.addEventListener('loadedmetadata', () => {
          video.currentTime = time;
        }, { once: true });
      }
      if (playing) playAfterRestore(video);
    });
    this.suspended = [];
  }

  /**
   * Call inside a tap. iOS only plays an element with sound once a gesture has
   * started it, element by element, so every element the feed will use gets a
   * play() → pause() here. The element on screen is left playing.
   */
  bless(playingSlug?: string) {
    if (this.blessed || typeof document === 'undefined') return;
    this.blessed = true;
    while (this.assigned.size + this.free.length < POOL_SIZE) this.free.push(createVideo());
    const onScreen = playingSlug === undefined ? null : this.assigned.get(playingSlug) ?? null;
    [...this.assigned.values(), ...this.free].forEach((video) => {
      if (video === onScreen) return;
      const attempt = video.play();
      video.pause();
      attempt?.catch(() => undefined);
    });
  }

  destroy() {
    this.retain([]);
    this.prioritise();
    this.free.forEach(untrackOffPageVideo);
    this.free.length = 0;
    livePools.delete(this);
  }
}
