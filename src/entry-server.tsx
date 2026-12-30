import { PassThrough } from 'node:stream';
import { renderToPipeableStream } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom/server';
import { ThemeProvider } from 'next-themes';
import App, { type AppRouteComponents } from '@/App';
import { LocaleProvider } from '@/lib/locale-context';
import Index from '@/pages/Index';
import NotFound from '@/pages/NotFound';
import TestimonialsReviewQuotes from '@/components/TestimonialsReviewQuotes';
import ServiceLandingPage from '@/components/ServiceLandingPage';
import ResourcePage from '@/components/ResourcePage';
import LegalPage from '@/components/LegalPage';
import HubPage from '@/components/HubPage';
import {
  buildLegalRouteData,
  buildResourceLandingRouteData,
  buildServiceLandingRouteData,
} from '@/data/landing-route-data.server';
import type {
  LegalPageId,
  ServicePageId,
  ResourcePageId,
  SiteLocale,
} from '@/lib/locale-path';

const ServerIndex = ({ locale }: { locale: SiteLocale }) => (
  <Index locale={locale} reviewQuotes={<TestimonialsReviewQuotes locale={locale} />} />
);

const ServerResourcePage = ({
  resourceId,
  locale,
}: {
  resourceId: ResourcePageId;
  locale: SiteLocale;
}) => (
  <ResourcePage
    resourceId={resourceId}
    locale={locale}
    routeData={buildResourceLandingRouteData(resourceId, locale)}
  />
);

const ServerServiceLandingPage = ({
  serviceId,
  locale,
}: {
  serviceId: ServicePageId;
  locale: SiteLocale;
}) => (
  <ServiceLandingPage
    serviceId={serviceId}
    locale={locale}
    routeData={buildServiceLandingRouteData(serviceId, locale)}
  />
);

const ServerLegalPage = ({
  pageId,
  locale,
}: {
  pageId: LegalPageId;
  locale: SiteLocale;
}) => (
  <LegalPage
    pageId={pageId}
    locale={locale}
    routeData={buildLegalRouteData(pageId, locale)}
  />
);

const routeComponents: AppRouteComponents = {
  Index: ServerIndex,
  NotFound,
  HubPage,
  ServiceLandingPage: ServerServiceLandingPage,
  ResourcePage: ServerResourcePage,
  LegalPage: ServerLegalPage,
};

export const render = (url: string): Promise<string> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const output = new PassThrough();
    const chunks: Buffer[] = [];

    output.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    output.on('end', () => {
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    output.on('error', reject);

    const stream = renderToPipeableStream(
      <StaticRouter location={url}>
        <LocaleProvider>
          <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false}>
            <App routeComponents={routeComponents} />
          </ThemeProvider>
        </LocaleProvider>
      </StaticRouter>,
      {
        onAllReady() {
          stream.pipe(output);
        },
        onShellError(error) {
          if (!settled) reject(error);
        },
        onError(error) {
          console.error(error);
        },
      },
    );
  });
