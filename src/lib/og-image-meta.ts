/**
 * Per-page Open Graph image lookup for the browser: the generated manifest and
 * nothing else. The page copy the images are drawn from is in og-image.ts.
 */
import ogImageManifest from '@/data/og-image-manifest.json';

export const OG_SITE_ORIGIN = 'https://www.giselasaldarriaga.com';
export const OG_FALLBACK_PATH = '/og-image-es-en-20260219.jpg';
export const OG_FALLBACK_URL = `${OG_SITE_ORIGIN}${OG_FALLBACK_PATH}?v=20260219`;
export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;

export type OgImageMeta = {
  path: string;
  url: string;
  width: number;
  height: number;
  alt: string;
  fallback: boolean;
};

export const fallbackOgImageMeta = (alt: string): OgImageMeta => ({
  path: OG_FALLBACK_PATH,
  url: OG_FALLBACK_URL,
  width: OG_IMAGE_WIDTH,
  height: OG_IMAGE_HEIGHT,
  alt,
  fallback: true,
});

const manifestMap = ogImageManifest as Record<string, OgImageMeta>;

export const getOgImageMeta = (localePath: string, alt?: string): OgImageMeta =>
  manifestMap[localePath] ?? fallbackOgImageMeta(alt ?? 'Gisela Saldarriaga');

export const getOgImageMetaForCanonical = (canonical: string, alt?: string): OgImageMeta => {
  const { pathname } = new URL(canonical);
  return getOgImageMeta(pathname.endsWith('/') ? pathname : `${pathname}/`, alt);
};
