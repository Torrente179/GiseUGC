import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Each page's copy reaches the browser as its own HTML and #route-data. These
 * modules hold the copy of every page in both languages; one runtime import
 * anywhere below an entry ships all of it on every visit, which is how
 * PageSeo → og-image.ts once added 77 KB (gzip) to each page.
 */
const SERVER_ONLY = [
  'src/data/service-pages.ts',
  'src/data/service-page-tailoring.ts',
  'src/data/resource-pages.ts',
  'src/data/legal-pages.ts',
  'src/lib/og-image.ts',
];
/** Fine in a chunk loaded on demand, not in what a page needs to start. */
const NOT_IN_ENTRY = ['src/data/fiverr-reviews.ts'];

const root = process.cwd();
const STATIC_IMPORT = /^(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gmu;
const DYNAMIC_IMPORT = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/gu;

const resolveModule = (from: string, specifier: string): string | null => {
  const base = specifier.startsWith('@/')
    ? resolve(root, 'src', specifier.slice(2))
    : specifier.startsWith('.')
      ? resolve(dirname(from), specifier)
      : null;
  if (!base) return null;
  return (
    [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    ) ?? null
  );
};

const reachable = (entry: string, followDynamic: boolean) => {
  const seen = new Set<string>();
  const queue = [resolve(root, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.tsx?$/u.test(file)) continue;
    const source = readFileSync(file, 'utf8');
    const specifiers = [
      ...source.matchAll(STATIC_IMPORT),
      ...(followDynamic ? source.matchAll(DYNAMIC_IMPORT) : []),
    ].map((match) => match[1]);
    for (const specifier of specifiers) {
      const target = resolveModule(file, specifier);
      if (target) queue.push(target);
    }
  }
  return new Set([...seen].map((file) => relative(root, file)));
};

describe('browser entries do not carry other pages', () => {
  it.each(['home', 'service', 'hub', 'resource', 'legal'])('entry-%s', (family) => {
    const entry = `src/entry-${family}.tsx`;
    const all = reachable(entry, true);
    expect(all.has('src/components/PageSeo.tsx')).toBe(true);
    expect(SERVER_ONLY.filter((file) => all.has(file))).toEqual([]);

    const initial = reachable(entry, false);
    expect(NOT_IN_ENTRY.filter((file) => initial.has(file))).toEqual([]);
  });
});
