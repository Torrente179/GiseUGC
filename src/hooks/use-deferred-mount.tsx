import { startTransition, useEffect, useRef, useState, type RefObject } from 'react';
import { mark, measure } from '@/lib/perf-debug';

type UseDeferredMountOptions = {
  enabled?: boolean;
  rootMargin?: string;
  queueDelayMs?: number;
  mountId: string;
};

type DeferredMountState = {
  shouldMount: boolean;
  placeholderRef: RefObject<HTMLDivElement>;
};

let nextQueueSlotAt = 0;

/**
 * Runs `callback` once the hero image (the page's one eager, high-priority
 * image) has finished, or at the first sign the visitor is moving on. A section
 * below the fold otherwise starts its posters and hls.js the moment the page
 * hydrates, and on a slow connection they take bandwidth from the hero.
 */
const afterHeroImage = (callback: () => void): (() => void) => {
  const hero = Array.from(
    document.querySelectorAll<HTMLImageElement>('main img[fetchpriority="high"]'),
  ).find((image) => image.getClientRects().length > 0);
  if (!hero || hero.complete || window.scrollY > 0) {
    callback();
    return () => {};
  }

  const windowEvents = ['scroll', 'touchstart', 'pointerdown', 'wheel', 'keydown'] as const;
  const stop = () => {
    hero.removeEventListener('load', run);
    hero.removeEventListener('error', run);
    windowEvents.forEach((name) => window.removeEventListener(name, run));
  };
  const run = () => {
    stop();
    callback();
  };
  hero.addEventListener('load', run);
  hero.addEventListener('error', run);
  windowEvents.forEach((name) => window.addEventListener(name, run, { passive: true }));
  return stop;
};

// Sections that have been mounted at least once survive SPA navigation.
// When the user returns to a page, sections render immediately instead of
// cycling through skeleton → lazy-load → reveal.
const persistedMountedSections = new Set<string>();

export const useDeferredMount = ({
  enabled = true,
  rootMargin = '700px 0px',
  queueDelayMs = 300,
  mountId,
}: UseDeferredMountOptions): DeferredMountState => {
  const placeholderRef = useRef<HTMLDivElement>(null);
  const timeoutRef = useRef<number | null>(null);
  const scheduledRef = useRef(false);
  // Initialise as already-mounted when the section was previously shown in
  // this browser session (survives SPA navigations away and back).
  const [shouldMount, setShouldMount] = useState(() => persistedMountedSections.has(mountId));

  useEffect(() => {
    if (!enabled) {
      setShouldMount(false);
      scheduledRef.current = false;
      if (timeoutRef.current !== null) {
        window.clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      return;
    }

    if (shouldMount) return;

    const node = placeholderRef.current;
    if (!node) return;

    const scheduleMount = () => {
      if (scheduledRef.current) return;
      scheduledRef.current = true;

      const now = performance.now();
      const delay = Math.max(0, nextQueueSlotAt - now);
      nextQueueSlotAt = Math.max(nextQueueSlotAt, now) + queueDelayMs;

      const queuedMark = `${mountId}:queued`;
      const mountedMark = `${mountId}:mounted`;

      mark(queuedMark);

      timeoutRef.current = window.setTimeout(() => {
        startTransition(() => {
          setShouldMount(true);
        });
        persistedMountedSections.add(mountId);
        mark(mountedMark);
        measure(queuedMark, mountedMark, `${mountId}:deferred-mount`);
        timeoutRef.current = null;
      }, delay);
    };

    if (typeof window.IntersectionObserver === 'undefined') {
      scheduleMount();
      return undefined;
    }

    let stopWaiting = () => {};

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        stopWaiting = afterHeroImage(scheduleMount);
      },
      { rootMargin },
    );

    observer.observe(node);

    return () => {
      observer.disconnect();
      stopWaiting();
      if (timeoutRef.current !== null) {
        window.clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    };
  }, [enabled, mountId, queueDelayMs, rootMargin, shouldMount]);

  return { shouldMount, placeholderRef };
};
