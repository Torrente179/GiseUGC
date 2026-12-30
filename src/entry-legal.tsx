import LegalPage from '@/components/LegalPage';
import { bootstrapApp, readEmbeddedRouteData } from '@/client-runtime';
import type { LegalRouteData } from '@/data/landing-route-types';

const routeData = readEmbeddedRouteData<LegalRouteData>();

bootstrapApp({
  LegalPage: (props) => <LegalPage {...props} routeData={routeData} />,
});
