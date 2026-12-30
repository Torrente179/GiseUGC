# Faster page load and video starts, and an idle page that rests

**Status:** On branch `perf/site-speed`, not deployed
**Date:** 2026-12-30
**Scope:** all pages. No change to video files, posters, layout, copy or animation timing.

## What changed

- **First paint** (`scripts/prerender.mjs`): the inlined critical CSS skipped every nested rule, so pages painted unstyled first. The first screen's real styles are now inlined, and the hero image is preloaded.
- **JavaScript:** pages no longer ship the copy of every other page. `client-bundle.test.ts` guards it.
- **Home:** below-fold sections wait for the hero image, or the first scroll, touch or key.
- **Navigation:** hovering an internal link prefetches that page's HTML.
- **Cache (`vercel.json`):** `/uploads/*` and `/gtm-loader.js` for 1 hour plus 1 day stale-while-revalidate. An image replaced under the same name can look old for about a day: use a new file name.
- **Videos:** the one on screen loads first, then the next loop, then the opening of the reel a tap would open. A loop still downloading plays from that download (`src/lib/progressive-loop.ts`). Reel playlists ship with the site (`src/data/feed-playlists.ts`, `scripts/stream-feed.mjs --playlists-only`).
- **Motion:** off-screen placeholders no longer animate; the reel and story progress bars use transforms instead of `width`.

## Results (merged build against main 6da6e72)

Headless Chrome, interleaved runs, medians, on a busy Mac. Video over a local server at 20 Mbps / 70 ms.

| | Before | After | Runs |
|---|---|---|---|
| Home heading in final style, slow phone | 3589 ms | 431 ms | 5 |
| Home LCP, slow phone | 1900 ms | 1484 ms | 5 |
| Home JavaScript, phone | 310 KB | 233 KB | 5 |
| Hero, first / second video, desktop | 366 / 1901 ms | 331 / 15 ms | 5 |
| Service reel opened, desktop | 1074 ms | 362 ms | 5 |
| Service card first video, phone | 976 ms | 349 ms | 3 |
| Portfolio jump, desktop | 1695 ms | 981 ms | 5 |
| Portfolio worst swipe, phone | 614 ms | 109 ms | 5 |
| Main-thread time, full home scroll, phone 4x CPU | 3.83 s | 3.01 s | 3 |
| Same, home at rest for 5 s | 0.66 s | 0.18 s | 3 |

- Text pages paint about 40 ms later (hub 396 to 440 ms), but styled.
- Slow frames during scroll were already rare (5 over 16.7 ms on the phone home scroll) and did not change.
- Screenshots at 5 scroll positions on 6 pages, phone and desktop: identical, except where the services marquee was at another point of its movement.

## Not verified

- iPhone / Safari. Loops there play through ManagedMediaSource. If the finished file is in and no frame has shown, the player falls back to the file in memory; that fallback has not been exercised in a browser.
- Vercel's real cache headers.
