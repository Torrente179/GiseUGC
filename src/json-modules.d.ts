declare module '@/data/og-image-manifest.json' {
  import type { OgImageMeta } from '@/lib/og-image-meta';
  const manifest: Record<string, OgImageMeta>;
  export default manifest;
}
