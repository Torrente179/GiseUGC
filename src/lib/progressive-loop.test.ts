import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildFragment, playWhileLoading, readLoopTrack, type GrowingFile } from '@/lib/progressive-loop';

const bytes = (...values: number[]) => Uint8Array.from(values);
const u32 = (...values: number[]) => {
  const out = new Uint8Array(values.length * 4);
  values.forEach((value, index) => new DataView(out.buffer).setInt32(index * 4, value));
  return out;
};
const join = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((part) => [...part]));
const box = (type: string, ...parts: Uint8Array[]) => {
  const body = join(...parts);
  return join(u32(body.length + 8), bytes(...[...type].map((char) => char.charCodeAt(0))), body);
};

/** Four frames in two chunks, reordered as x264 writes them. */
const makeLoop = (tracks = 1) => {
  const sizes = [5, 3, 2, 4];
  const frames = sizes.map((size, index) => new Uint8Array(size).fill(index + 1));
  const build = (chunks: number[]) => {
    const avcC = box('avcC', bytes(1, 0x64, 0, 0x2a));
    const stbl = box(
      'stbl',
      box('stsd', u32(0, 1), box('avc1', new Uint8Array(78), avcC)),
      box('stts', u32(0, 1, 4, 512)),
      box('ctts', u32(0, 4, 1, 1024, 1, 2560, 1, 1024, 1, 0)),
      box('stss', u32(0, 1, 1)),
      box('stsc', u32(0, 1, 1, 2, 1)),
      box('stsz', u32(0, 0, 4, ...sizes)),
      box('stco', u32(0, 2, ...chunks)),
    );
    const trak = box(
      'trak',
      box('tkhd', u32(0, 0, 0, 1), new Uint8Array(68)),
      box('edts', box('elst', u32(0, 1, 6000, 1024, 0x10000))),
      box('mdia', box('mdhd', u32(0, 0, 0, 15360, 2048, 0)), box('hdlr', u32(0)), box('minf', box('vmhd', u32(0)), stbl)),
    );
    return join(box('ftyp', u32(0)), box('moov', box('mvhd', new Uint8Array(100)), ...Array(tracks).fill(trak)));
  };
  const at = build([0, 0]).length + 8;
  // Another chunk's worth of padding between the two: offsets come from stco.
  const file = join(build([at, at + 8 + 6]), box('mdat', frames[0], frames[1], new Uint8Array(6), frames[2], frames[3]));
  return { file, frames, header: at - 8 };
};

describe('a loop played while it downloads', () => {
  it('waits for the header, then finds every frame', () => {
    const { file, frames, header } = makeLoop();
    expect(readLoopTrack(file, header - 1)).toBeNull();
    const track = readLoopTrack(file, header)!;
    expect(track.codec).toBe('avc1.64002a');
    expect(track.seconds).toBeCloseTo(2048 / 15360);
    track.samples.forEach(({ offset, size }, index) => {
      expect(file.slice(offset, offset + size)).toEqual(frames[index]);
    });
    expect(track.samples.map(({ key }) => key)).toEqual([true, false, false, false]);
  });

  it('shows the first picture at 0, where the poster hands over', () => {
    const { file, header } = makeLoop();
    const { samples } = readLoopTrack(file, header)!;
    let decode = 0;
    const shown = samples.map(({ composition, duration }) => {
      const at = decode + composition;
      decode += duration;
      return at;
    });
    expect(shown).toEqual([0, 2048, 1024, 512]);
  });

  it('hands frames over untouched', () => {
    const { file, frames, header } = makeLoop();
    const { samples } = readLoopTrack(file, header)!;
    const fragment = buildFragment(file, samples, 1, 4);
    const data = join(frames[1], frames[2], frames[3]);
    expect(fragment.slice(-data.length)).toEqual(data);
    expect(new DataView(fragment.buffer).getUint32(0) + data.length + 8).toBe(fragment.length);
  });

  it('refuses a file it does not understand', () => {
    const { file } = makeLoop(2);
    expect(() => readLoopTrack(file, file.length)).toThrow('one track');
  });

  describe('in a player', () => {
    class FakeBuffer extends EventTarget {
      updating = false;
      appended: Uint8Array[] = [];
      appendBuffer(data: Uint8Array) {
        this.appended.push(data);
        this.dispatchEvent(new Event('updateend'));
      }
    }
    class FakeSource extends EventTarget {
      static last: FakeSource;
      static isTypeSupported = () => true;
      readyState = 'closed';
      sourceBuffers: FakeBuffer[] = [];
      ended: (string | undefined)[] = [];
      duration = 0;
      constructor() {
        super();
        FakeSource.last = this;
      }
      addSourceBuffer() {
        const buffer = new FakeBuffer();
        this.sourceBuffers = [buffer];
        return buffer;
      }
      endOfStream(reason?: string) {
        this.readyState = 'ended';
        this.ended.push(reason);
      }
      open() {
        this.readyState = 'open';
        this.dispatchEvent(new Event('sourceopen'));
      }
      close() {
        this.readyState = 'closed';
        this.sourceBuffers = [];
      }
    }
    const play = (loaded?: number) => {
      vi.stubGlobal('MediaSource', FakeSource);
      vi.stubGlobal('URL', { createObjectURL: () => 'blob:loop', revokeObjectURL: vi.fn() });
      const { file: data, header } = makeLoop();
      const file: GrowingFile = { data, loaded: loaded ?? header, onProgress: new Set() };
      const player = playWhileLoading(file)!;
      const source = FakeSource.last;
      source.open();
      return { file, player, source };
    };
    const report = (file: GrowingFile) => file.onProgress.forEach((call) => call());

    afterEach(() => vi.unstubAllGlobals());

    it('hands over the frames as they arrive, then ends', () => {
      const { file, source } = play();
      expect(source.sourceBuffers[0].appended).toHaveLength(1);
      file.loaded = file.data.length;
      report(file);
      expect(source.sourceBuffers[0].appended).toHaveLength(2);
      expect(source.ended).toEqual([undefined]);
    });

    it('reports a download that failed, so the player streams the file', () => {
      const { file, source } = play();
      file.failed = true;
      report(file);
      expect(source.ended).toEqual(['network']);
    });

    it('fills again after a page restore, and after iOS takes frames back', () => {
      const { file, source } = play();
      file.loaded = file.data.length;
      report(file);
      source.close();
      expect(file.playing!()).toBe(false);
      source.open();
      expect(file.playing!()).toBe(true);
      const [buffer] = source.sourceBuffers;
      expect(buffer.appended).toHaveLength(2);
      buffer.dispatchEvent(Object.assign(new Event('bufferedchange'), { removedRanges: { length: 1 } }));
      expect(buffer.appended).toHaveLength(3);
    });
  });
});
