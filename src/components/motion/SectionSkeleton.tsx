import type { ReactNode } from 'react';

interface SectionSkeletonProps {
  id?: string;
  minHeightClass?: string;
  /** Visual variant — determines the skeleton shape */
  variant?: 'default' | 'cards' | 'hero-intro' | 'testimonial' | 'footer';
  /** Real crawlable content. When present the section is not aria-hidden. */
  children?: ReactNode;
}

const SectionSkeleton = ({
  id,
  minHeightClass = 'min-h-[240px]',
  variant = 'default',
  children,
}: SectionSkeletonProps) => (
  <section
    id={id}
    aria-hidden={children ? undefined : true}
    className={`${minHeightClass} relative overflow-hidden`}
    // Its height must be exactly its min-height, the height of the section it
    // stands in for. As a Suspense fallback it sits right under <main>, where
    // index.css gives sections `content-visibility: auto` with a 900px
    // intrinsic size: off screen it then measured 900px, and the page jumped
    // 833 → 900 → 833 px on phones while the portfolio loaded.
    style={{ contentVisibility: 'visible' }}
  >
    {children}
    <div
      className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-8"
      aria-hidden={children ? true : undefined}
      // The shimmer moves a background, which only the main thread can draw, so
      // every placeholder waiting further down the page repainted 60 times a
      // second. Skipped until it comes near the screen. The box is absolute, so
      // the section's height does not depend on it.
      style={{ contentVisibility: 'auto' }}
    >
      {variant === 'cards' && (
        <div className="w-full max-w-5xl grid grid-cols-2 md:grid-cols-3 gap-4">
          {[...Array(6)].map((_, i) => (
            <div
              key={i}
              className="skeleton-shimmer h-32 md:h-44 rounded-2xl bg-muted/30"
              style={{ animationDelay: `${i * 120}ms` }}
            />
          ))}
        </div>
      )}
      {variant === 'testimonial' && (
        <div className="w-full max-w-3xl">
          <div className="skeleton-shimmer h-48 md:h-64 rounded-2xl bg-muted/30" />
          <div className="mt-4 flex gap-2 justify-center">
            {[...Array(5)].map((_, i) => (
              <div
                key={i}
                className="skeleton-shimmer h-12 w-16 rounded-lg bg-muted/25"
                style={{ animationDelay: `${i * 80}ms` }}
              />
            ))}
          </div>
        </div>
      )}
      {variant === 'hero-intro' && (
        <div className="w-full max-w-4xl grid md:grid-cols-2 gap-8">
          <div className="space-y-3">
            <div className="skeleton-shimmer h-3 w-24 rounded bg-muted/30" />
            <div className="skeleton-shimmer h-10 w-3/4 rounded bg-muted/30" style={{ animationDelay: '80ms' }} />
          </div>
          <div className="space-y-2">
            <div className="skeleton-shimmer h-4 w-full rounded bg-muted/25" style={{ animationDelay: '160ms' }} />
            <div className="skeleton-shimmer h-4 w-5/6 rounded bg-muted/25" style={{ animationDelay: '240ms' }} />
          </div>
        </div>
      )}
      {variant === 'footer' && (
        <div className="w-full max-w-lg text-center space-y-4">
          <div className="skeleton-shimmer mx-auto h-10 w-48 rounded bg-muted/30" />
          <div className="skeleton-shimmer mx-auto h-4 w-72 rounded bg-muted/25" style={{ animationDelay: '100ms' }} />
          <div className="flex gap-2 justify-center mt-4">
            {[...Array(6)].map((_, i) => (
              <div
                key={i}
                className="skeleton-shimmer h-9 w-9 rounded-full bg-muted/25"
                style={{ animationDelay: `${i * 60}ms` }}
              />
            ))}
          </div>
        </div>
      )}
      {variant === 'default' && (
        <div className="w-full max-w-3xl space-y-4">
          <div className="skeleton-shimmer h-3 w-20 rounded bg-muted/30" />
          <div className="skeleton-shimmer h-8 w-2/3 rounded bg-muted/30" style={{ animationDelay: '100ms' }} />
          <div className="skeleton-shimmer h-px w-full bg-muted/20 mt-6" style={{ animationDelay: '200ms' }} />
        </div>
      )}
    </div>
  </section>
);

export default SectionSkeleton;
