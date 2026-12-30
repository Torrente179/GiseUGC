import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import Beasties from 'beasties';
import { JSDOM } from 'jsdom';

const projectRoot = process.cwd();
const serverEntry = path.join(projectRoot, 'dist-ssr', 'entry-server.js');
const { render } = await import(pathToFileURL(serverEntry).href);

const collectHtmlFiles = async (directory, files = []) => {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) await collectHtmlFiles(entryPath, files);
    if (entry.isFile() && entry.name === 'index.html') files.push(entryPath);
  }
  return files;
};

const distRoot = path.join(projectRoot, 'dist');
const deploymentConfig = JSON.parse(await fs.readFile(path.join(projectRoot, 'vercel.json'), 'utf8'));
const csp = deploymentConfig.headers
  .find((entry) => entry.source === '/(.*)')?.headers
  .find((header) => header.key.toLowerCase() === 'content-security-policy')?.value;
const scriptAttrPolicy = csp?.split(';').map((directive) => directive.trim())
  .find((directive) => directive.startsWith('script-src-attr '));
if (!scriptAttrPolicy?.includes("'unsafe-hashes'")) {
  throw new Error('Production CSP must explicitly hash generated inline event handlers');
}
const htmlFiles = await collectHtmlFiles(distRoot);
const manifest = JSON.parse(
  await fs.readFile(path.join(distRoot, '.vite', 'manifest.json'), 'utf8'),
);
const sourceStyles = await fs.readFile(path.join(projectRoot, 'src', 'index.css'), 'utf8');
const sourceTemplateCriticalStyles = await fs.readFile(
  path.join(projectRoot, 'src', 'styles', 'template-critical.css'),
  'utf8',
);
const criticalTemplateStyles = sourceTemplateCriticalStyles
  .replace(/\/\*[\s\S]*?\*\//gu, '')
  .replace(/\s+/gu, ' ')
  .replace(/\s*([{}:;,])\s*/gu, '$1')
  .trim();
const criticalFontFaces =
  "@font-face{font-family:'Cormorant Hero';font-style:normal;font-weight:700;font-display:swap;src:url('/fonts/cormorant-garamond-hero.woff2') format('woff2')}@font-face{font-family:'DM Sans';font-style:normal;font-weight:300 700;font-display:swap;src:url('/fonts/dm-sans-latin-var.woff2') format('woff2')}";
const darkTokenMatch = sourceStyles.match(/\.dark\s*\{([^}]+)\}/u);
if (!darkTokenMatch?.[1]) {
  throw new Error('Unable to extract the critical dark-theme token block');
}
const criticalDarkTokens = `.dark{${darkTokenMatch[1]
  .replace(/\/\*[\s\S]*?\*\//gu, '')
  .replace(/\s+/gu, ' ')
  .replace(/\s*([:;])\s*/gu, '$1')
  .trim()}}`;
const collectManifestCss = (moduleKey, visited = new Set()) => {
  if (!moduleKey || visited.has(moduleKey)) return [];
  visited.add(moduleKey);
  const entry = manifest[moduleKey];
  if (!entry) return [];
  return [
    ...(entry.css ?? []),
    ...(entry.imports ?? []).flatMap((importKey) => collectManifestCss(importKey, visited)),
  ];
};
/** How many top sections get their styles inlined: the hero and the one that can peek in under it. */
const CRITICAL_SECTIONS = 2;
const beasties = new Beasties({
  path: distRoot,
  publicPath: '/',
  // Keep the complete animation/interactivity sheet available immediately,
  // but below the lead image and critical fonts in the network scheduler.
  preload: 'swap-low',
  pruneSource: false,
  mergeStylesheets: true,
  reduceInlineStyles: true,
  fonts: false,
  compress: true,
  logLevel: 'silent',
});

for (const htmlPath of htmlFiles) {
  const relative = path.relative(distRoot, htmlPath);
  const route = relative === 'index.html'
    ? '/'
    : `/${relative.replace(/index\.html$/u, '').replaceAll(path.sep, '/')}`;
  const markup = await render(route);
  const html = await fs.readFile(htmlPath, 'utf8');
  const dom = new JSDOM(html);
  const root = dom.window.document.getElementById('root');
  if (!root) throw new Error(`Missing #root in ${relative}`);
  root.innerHTML = markup;
  root.dataset.prerendered = 'true';

  const isHubRoute = /^(?:\/servicios|\/recursos|\/en\/services|\/en\/resources)\/$/u.test(
    route,
  );
  const routeModule = isHubRoute
    ? null
    : route.includes('/servicios/') || route.includes('/services/')
      ? 'src/components/ServiceLandingPage.tsx'
      : route.includes('/recursos/') || route.includes('/resources/')
          ? 'src/components/ResourcePage.tsx'
          : null;
  const routeCssFiles = routeModule
    ? [...new Set(collectManifestCss(routeModule))]
    : [];
  const mainStylesheet = dom.window.document.head.querySelector(
    'link[rel="stylesheet"][href*="/assets/"]',
  );
  for (const cssFile of routeCssFiles) {
    if (dom.window.document.querySelector(`link[href="/${cssFile}"]`)) continue;
    const routeStylesheet = dom.window.document.createElement('link');
    routeStylesheet.rel = 'stylesheet';
    routeStylesheet.href = `/${cssFile}`;
    routeStylesheet.dataset.routeStyles = '';
    mainStylesheet?.insertAdjacentElement('afterend', routeStylesheet);
  }

  // Structured data is just as discoverable at the end of <body>, while
  // moving it out of <head> lets browsers discover the visual route markup
  // several kilobytes earlier in the response stream. This is especially
  // valuable on media-rich routes whose VideoObject graph is intentionally
  // comprehensive.
  for (const schema of dom.window.document.head.querySelectorAll(
    'script[type="application/ld+json"]',
  )) {
    dom.window.document.body.append(schema);
  }

  // PageSeo already renders FAQPage from page.faqs. Boot-shell graphs used to
  // keep a second copy, so every service route emitted FAQPage twice.
  // The same goes for BreadcrumbList: two lists under one @id, with different
  // hub names, is a conflicting trail. Keep the PageSeo block (data-route-schema)
  // and strip FAQPage, plus BreadcrumbList when PageSeo has one, from the rest.
  const routeSchema = dom.window.document.querySelector(
    'script[data-route-schema][type="application/ld+json"]',
  );
  if (routeSchema) {
    const ownedTypes = new Set(['FAQPage']);
    try {
      const routeData = JSON.parse(routeSchema.textContent ?? '');
      const routeGraph = Array.isArray(routeData['@graph']) ? routeData['@graph'] : [routeData];
      if (routeGraph.some((node) => node['@type'] === 'BreadcrumbList')) ownedTypes.add('BreadcrumbList');
    } catch {
      // Malformed route schema: only FAQPage is treated as owned.
    }
    for (const script of dom.window.document.querySelectorAll(
      'script[type="application/ld+json"]',
    )) {
      if (script === routeSchema) continue;
      try {
        const data = JSON.parse(script.textContent ?? '');
        const graph = Array.isArray(data['@graph']) ? data['@graph'] : null;
        if (!graph) continue;
        const next = graph.filter((node) => !ownedTypes.has(node['@type']));
        if (next.length === graph.length) continue;
        if (next.length === 0) {
          script.remove();
          continue;
        }
        data['@graph'] = next;
        script.textContent = JSON.stringify(data);
      } catch {
        // Leave malformed boot schema untouched rather than fail the build.
      }
    }
  }

  // Beasties is selector-based rather than viewport-aware, so give it only the
  // navigation and the sections the first screen can reach, and put the rest
  // back afterwards. The ancestors stay in place: marking the sections as
  // `data-beasties-container` instead made it skip every rule written from an
  // ancestor (`.gd .gd-h1`, `#home .feed-hero__title`), and pages painted
  // unstyled until the full stylesheets arrived.
  const document = dom.window.document;
  const criticalRegions = [
    document.querySelector('#root nav.fixed.top-0'),
    ...document.querySelectorAll('#root main section'),
  ].filter((region) => {
    if (!region) return false;
    if (region.matches('nav')) return true;
    // A service page holds a phone and a desktop layout; each has its own top.
    const layout = region.closest('.viewport-layout--mobile, .viewport-layout--desktop')
      ?? region.closest('main');
    const sections = [...layout.querySelectorAll('section')]
      .filter((section) => !section.parentElement.closest('section'));
    return sections.indexOf(region) >= 0 && sections.indexOf(region) < CRITICAL_SECTIONS;
  });
  const belowFold = [];
  const setAside = (parent) => {
    for (const child of [...parent.children]) {
      if (criticalRegions.includes(child)) continue;
      if (criticalRegions.some((region) => child.contains(region))) {
        setAside(child);
        continue;
      }
      const marker = document.createElement('x-below-fold');
      marker.id = String(belowFold.length);
      belowFold.push(child.outerHTML);
      child.replaceWith(marker);
    }
  };
  setAside(root);

  for (const script of dom.window.document.querySelectorAll('script[type="module"][src]')) {
    script.setAttribute('fetchpriority', 'low');
  }
  const bodyFontPreload = dom.window.document.querySelector(
    'link[rel="preload"][href="/fonts/dm-sans-latin-var.woff2"]',
  );
  bodyFontPreload?.setAttribute('fetchpriority', 'high');
  // Announce the hero image before the scripts and stylesheets. Each picture
  // marked fetchpriority="high" gets a preload with its own first source, so
  // the browser fetches the file it was going to show and nothing else.
  const heroImagePreloads = [
    ...dom.window.document.querySelectorAll('#root main img[fetchpriority="high"]'),
  ].flatMap((image) => {
    const source = image.closest('picture')?.querySelector('source[srcset]');
    if (!source) return [];
    return [{
      type: source.getAttribute('type'),
      media: source.getAttribute('media'),
      srcset: source.getAttribute('srcset'),
      sizes: source.getAttribute('sizes') ?? image.getAttribute('sizes') ?? '100vw',
    }];
  });
  if (heroImagePreloads.length === 0 && (route === '/' || routeModule === 'src/components/ServiceLandingPage.tsx')) {
    throw new Error(`No hero image to preload in ${relative}`);
  }

  // Phones mount the tab bar right after hydration. Fetch its chunk alongside
  // the entry instead of one round trip later.
  const appShell = manifest['src/components/mobile/MobileAppShell.tsx'];
  if (!appShell) throw new Error('MobileAppShell is missing from the build manifest');
  const appShellPreload = dom.window.document.createElement('link');
  appShellPreload.rel = 'modulepreload';
  appShellPreload.setAttribute('crossorigin', '');
  appShellPreload.setAttribute('href', `/${appShell.file}`);
  appShellPreload.setAttribute('media', '(max-width: 767px)');
  appShellPreload.setAttribute('fetchpriority', 'low');
  dom.window.document.head.append(appShellPreload);

  // Fetch the next page's HTML when a visitor shows intent on a link (hover on
  // desktop, dwell or press on phones). Prefetch, not prerender: a prerendered
  // page would run its analytics, entrance animations and hero timers before
  // anyone sees it.
  const speculationRules = dom.window.document.createElement('script');
  speculationRules.type = 'speculationrules';
  speculationRules.textContent = JSON.stringify({
    prefetch: [{ where: { selector_matches: 'a[href^="/"]' }, eagerness: 'moderate' }],
  });
  dom.window.document.body.append(speculationRules);

  const inlined = (await beasties.process(dom.serialize())).replace(
    /<x-below-fold id="(\d+)"><\/x-below-fold>/gu,
    (_marker, index) => belowFold[Number(index)],
  );
  if (inlined.includes('<x-below-fold')) throw new Error(`Below-fold markup lost in ${relative}`);
  const heroPreloadTags = heroImagePreloads.map(({ type, media, srcset, sizes }) => {
    const attributes = { type, media, imagesrcset: srcset, imagesizes: sizes, fetchpriority: 'high' };
    const rendered = Object.entries(attributes)
      .filter(([, value]) => value)
      .map(([name, value]) => `${name}="${value.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"`);
    return `<link rel="preload" as="image" ${rendered.join(' ')}>`;
  }).join('');
  const viewportMeta = /<meta name="viewport"[^>]*>/u;
  if (!viewportMeta.test(inlined)) throw new Error(`Missing viewport meta in ${relative}`);
  const withHeroPreloads = inlined.replace(viewportMeta, (tag) => `${tag}${heroPreloadTags}`);
  const routeCriticalStyles =
    routeModule === 'src/components/ServiceLandingPage.tsx'
      ? `<style data-critical-template>${criticalTemplateStyles}</style>`
      : '';
  const withCriticalTheme = withHeroPreloads.replace(
    '</head>',
    `<style data-critical-fonts>${criticalFontFaces}</style>${routeCriticalStyles}<style data-critical-theme>${criticalDarkTokens}</style></head>`,
  );
  // Beasties uses an onload handler to activate deferred stylesheets. Fail the
  // build if its output ever changes without a matching, reviewed CSP hash.
  const finalDom = new JSDOM(withCriticalTheme);
  for (const element of finalDom.window.document.querySelectorAll('*')) {
    for (const attribute of element.attributes) {
      if (!/^on[a-z]+$/iu.test(attribute.name)) continue;
      const hash = `sha256-${createHash('sha256').update(attribute.value).digest('base64')}`;
      if (!scriptAttrPolicy.includes(`'${hash}'`)) {
        throw new Error(`CSP does not allow ${attribute.name} handler ${hash} in ${relative}`);
      }
    }
  }
  finalDom.window.close();
  await fs.writeFile(htmlPath, withCriticalTheme);
}

console.log(`Prerendered ${htmlFiles.length} registered route(s)`);
