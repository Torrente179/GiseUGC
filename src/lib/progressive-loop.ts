/**
 * Plays a preview loop from a download that is still running.
 *
 * A loop's file is a plain fast-start MP4 (one video track), which Media Source
 * does not take. Its header lists every frame's place, size and time, so as
 * bytes arrive the frames already in are handed over as MP4 fragments. The
 * frames themselves are copied as they are: no transcoding, same picture. The
 * same bytes then make the loop's blob, so nothing is downloaded twice.
 */

type Box = { type: string; start: number; body: number; end: number };

export type Sample = { offset: number; size: number; duration: number; composition: number; key: boolean };
export type LoopTrack = { init: Uint8Array; codec: string; seconds: number; samples: Sample[] };

/** The bytes in so far, from the start of the file. */
export type GrowingFile = {
  data: Uint8Array;
  loaded: number;
  onProgress: Set<() => void>;
  /** The download ended early: nothing more is coming. */
  failed?: boolean;
  /** Whether a player is showing it from here right now. */
  playing?: () => boolean;
};

const TRACK_ID = 1;
/** Frames in the first fragment at least, so playback opens with some ahead. */
const FIRST_FRAMES = 8;

const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);

const readBoxes = (data: Uint8Array, start: number, end: number): Box[] => {
  const bytes = view(data);
  const boxes: Box[] = [];
  let at = start;
  while (at + 8 <= end) {
    const size = bytes.getUint32(at);
    if (size < 8) break; // 64-bit and to-the-end sizes only occur on mdat, which is last.
    boxes.push({ type: String.fromCharCode(...data.subarray(at + 4, at + 8)), start: at, body: at + 8, end: at + size });
    at += size;
  }
  return boxes;
};

const u32 = (...values: number[]) => {
  const out = new Uint8Array(values.length * 4);
  values.forEach((value, index) => view(out).setInt32(index * 4, value | 0));
  return out;
};

const box = (type: string, ...parts: Uint8Array[]) => {
  const size = parts.reduce((sum, part) => sum + part.length, 8);
  const out = new Uint8Array(size);
  view(out).setUint32(0, size);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  let at = 8;
  parts.forEach((part) => {
    out.set(part, at);
    at += part.length;
  });
  return out;
};

const hex = (value: number) => value.toString(16).padStart(2, '0');

/**
 * The loop's track, once its header is in; `null` before that. Throws on a file
 * this does not understand (the caller then waits for the whole download).
 */
export const readLoopTrack = (data: Uint8Array, loaded: number): LoopTrack | null => {
  const top = readBoxes(data, 0, loaded);
  const moov = top.find(({ type }) => type === 'moov');
  if (!moov || moov.end > loaded) return null;
  const bytes = view(data);
  const children = (parent: Box) => readBoxes(data, parent.body, parent.end);
  const need = (parent: Box, type: string) => {
    const found = children(parent).find((item) => item.type === type);
    if (!found) throw new Error(`Loop: no ${type}`);
    return found;
  };
  const raw = (item: Box) => data.slice(item.start, item.end);

  const traks = children(moov).filter(({ type }) => type === 'trak');
  if (traks.length !== 1) throw new Error('Loop: expected one track');
  const [trak] = traks;
  const tkhd = need(trak, 'tkhd');
  if (data[tkhd.body] !== 0 || bytes.getUint32(tkhd.body + 12) !== TRACK_ID) throw new Error('Loop: track header');
  const mdia = need(trak, 'mdia');
  const mdhd = need(mdia, 'mdhd');
  if (data[mdhd.body] !== 0) throw new Error('Loop: media header');
  const timescale = bytes.getUint32(mdhd.body + 12);
  const minf = need(mdia, 'minf');
  const stbl = need(minf, 'stbl');
  const tables = children(stbl);

  /** A table's rows, each of `width` 32-bit numbers, after `skip` header bytes. */
  const rows = (type: string, width: number, skip = 4) => {
    const table = tables.find((item) => item.type === type);
    if (!table) return null;
    const count = bytes.getUint32(table.body + skip);
    return Array.from({ length: count }, (_row, row) =>
      Array.from({ length: width }, (_cell, cell) => bytes.getInt32(table.body + skip + 4 + (row * width + cell) * 4)));
  };
  const spread = (runs: number[][]) => runs.flatMap(([count, value]) => Array<number>(count).fill(value));

  const stsz = need(stbl, 'stsz');
  if (bytes.getUint32(stsz.body + 4) !== 0) throw new Error('Loop: fixed sample size');
  const sizes = rows('stsz', 1, 8)!.flat();
  const durations = spread(rows('stts', 2) ?? []);
  const compositions = spread(rows('ctts', 2) ?? [[sizes.length, 0]]);
  const keys = rows('stss', 1)?.flat();
  const chunks = rows('stco', 1)?.flat();
  const runs = rows('stsc', 3);
  if (!chunks || !runs || durations.length !== sizes.length || compositions.length !== sizes.length) {
    throw new Error('Loop: sample tables');
  }

  // The edit list says where the first picture sits (frames are reordered);
  // taking it off here puts that picture at 0, where the poster hands over.
  const edts = children(trak).find(({ type }) => type === 'edts');
  let firstPicture = 0;
  if (edts) {
    const elst = need(edts, 'elst');
    if (data[elst.body] !== 0 || bytes.getUint32(elst.body + 4) !== 1) throw new Error('Loop: edit list');
    firstPicture = bytes.getInt32(elst.body + 12);
  }

  const samples: Sample[] = [];
  chunks.forEach((chunk, index) => {
    let run = runs[0];
    for (const candidate of runs) if (candidate[0] <= index + 1) run = candidate;
    let offset = chunk;
    for (let i = 0; i < run[1] && samples.length < sizes.length; i += 1) {
      const n = samples.length;
      samples.push({
        offset,
        size: sizes[n],
        duration: durations[n],
        composition: compositions[n] - firstPicture,
        key: !keys || keys.includes(n + 1),
      });
      offset += sizes[n];
    }
  });
  if (samples.length !== sizes.length) throw new Error('Loop: samples without a chunk');

  const stsd = need(stbl, 'stsd');
  const entry = readBoxes(data, stsd.body + 8, stsd.end)[0];
  let codec = 'hvc1.1.6.L150.B0';
  if (entry.type === 'avc1') {
    const avcC = readBoxes(data, entry.body + 78, entry.end).find(({ type }) => type === 'avcC');
    if (!avcC) throw new Error('Loop: avcC');
    codec = `avc1.${hex(data[avcC.body + 1])}${hex(data[avcC.body + 2])}${hex(data[avcC.body + 3])}`;
  } else if (entry.type !== 'hvc1') {
    throw new Error(`Loop: ${entry.type}`);
  }

  const emptyTables = [
    box('stts', u32(0, 0)),
    box('stsc', u32(0, 0)),
    box('stsz', u32(0, 0, 0)),
    box('stco', u32(0, 0)),
  ];
  const others = (parent: Box, ...skip: string[]) => children(parent).filter(({ type }) => !skip.includes(type)).map(raw);
  const init = [
    raw(top[0]),
    box(
      'moov',
      raw(need(moov, 'mvhd')),
      box(
        'trak',
        raw(tkhd),
        box(
          'mdia',
          raw(mdhd),
          raw(need(mdia, 'hdlr')),
          box('minf', ...others(minf, 'stbl'), box('stbl', raw(stsd), ...emptyTables)),
        ),
      ),
      box('mvex', box('trex', u32(0, TRACK_ID, 1, 0, 0, 0))),
    ),
  ];
  const joined = new Uint8Array(init[0].length + init[1].length);
  joined.set(init[0]);
  joined.set(init[1], init[0].length);

  return {
    init: joined,
    codec,
    seconds: durations.reduce((sum, value) => sum + value, 0) / timescale,
    samples,
  };
};

/** One MP4 fragment with the samples from `from` up to `to`. */
export const buildFragment = (data: Uint8Array, samples: Sample[], from: number, to: number) => {
  let time = 0;
  for (let i = 0; i < from; i += 1) time += samples[i].duration;
  const part = samples.slice(from, to);
  const moof = (dataOffset: number) =>
    box(
      'moof',
      box('mfhd', u32(0, from + 1)),
      box(
        'traf',
        box('tfhd', u32(0x020000, TRACK_ID)), // offsets count from the moof
        box('tfdt', u32(0, time)),
        // Version 1: signed composition offsets. Each row: duration, size, flags, offset.
        box(
          'trun',
          u32(
            0x01000f01,
            part.length,
            dataOffset,
            ...part.flatMap(({ duration, size, key, composition }) => [duration, size, key ? 0x02000000 : 0x01010000, composition]),
          ),
        ),
      ),
    );
  const { length } = moof(0);
  const header = moof(length + 8);
  const frames = part.map(({ offset, size }) => data.subarray(offset, offset + size));
  const mdat = box('mdat', ...frames);
  const out = new Uint8Array(length + mdat.length);
  out.set(header);
  out.set(mdat, length);
  return out;
};

type MediaSourceClass = { new (): MediaSource; isTypeSupported: (type: string) => boolean };

/**
 * A URL that plays the file as it downloads, or `null` when this browser or
 * file cannot, or too little is in to know yet.
 */
export const playWhileLoading = (file: GrowingFile): { url: string; stop: () => void } | null => {
  const scope = window as Window & { ManagedMediaSource?: MediaSourceClass; MediaSource?: MediaSourceClass };
  const Source = scope.ManagedMediaSource ?? scope.MediaSource;
  if (!Source) return null;
  let track: LoopTrack | null = null;
  try {
    track = readLoopTrack(file.data, file.loaded);
  } catch {
    return null;
  }
  const type = `video/mp4; codecs="${track?.codec}"`;
  if (!track || !Source.isTypeSupported(type)) return null;

  const { init, samples, seconds } = track;
  const source = new Source();
  const url = URL.createObjectURL(source);
  let buffer: SourceBuffer | null = null;
  let next = 0;

  const stop = () => {
    file.onProgress.delete(feed);
    file.playing = undefined;
    URL.revokeObjectURL(url);
  };
  const feed = () => {
    if (!buffer || buffer.updating || source.readyState === 'closed') return;
    if (next === samples.length) {
      if (source.readyState === 'open') source.endOfStream();
      file.onProgress.delete(feed);
      return;
    }
    let end = next;
    while (end < samples.length && samples[end].offset + samples[end].size <= file.loaded) end += 1;
    if (end === next || (next === 0 && end < Math.min(FIRST_FRAMES, samples.length))) {
      // The player reports the error and streams the file itself.
      if (file.failed && source.readyState === 'open') source.endOfStream('network');
      return;
    }
    try {
      const fragment = buildFragment(file.data, samples, next, end);
      next = end;
      buffer.appendBuffer(fragment);
    } catch {
      if (source.readyState === 'open') source.endOfStream('decode');
    }
  };
  // Opens again, empty, when the page comes back from the back/forward cache.
  // (Appending more after the end reopens it too, with its buffer in place.)
  source.addEventListener('sourceopen', () => {
    if (source.sourceBuffers.length) return;
    try {
      buffer = source.addSourceBuffer(type);
      next = 0;
      source.duration = seconds;
      buffer.addEventListener('updateend', feed);
      // iOS may take frames back when memory is short: hand them over again.
      buffer.addEventListener('bufferedchange', (event) => {
        if (!(event as Event & { removedRanges?: TimeRanges }).removedRanges?.length) return;
        next = 0;
        feed();
      });
      buffer.appendBuffer(init);
      file.onProgress.add(feed);
    } catch {
      if (source.readyState === 'open') source.endOfStream('decode');
    }
  });
  file.playing = () => source.readyState !== 'closed';
  return { url, stop };
};
