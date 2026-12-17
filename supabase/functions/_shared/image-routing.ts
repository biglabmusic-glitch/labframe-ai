import { type ImageRoute, providerFamily } from './image-tasks.ts';

export interface ProviderHealth {
  provider: string;
  open_until: string | null;
  last_error_code: string | null;
  last_failure_at: string | null;
}

// A temporary transport failure must not force traffic onto a known empty
// account. Permit a probe after 30 seconds only when no healthy route remains.
// Account and rate-limit cooldowns are never bypassed.
export function chooseImageRoute(
  routes: ImageRoute[],
  health: ProviderHealth[],
  now = Date.now(),
): ImageRoute | undefined {
  const state = (route: ImageRoute) => health.find((row) => row.provider === providerFamily(route.provider));
  const open = (row?: ProviderHealth) => Boolean(row?.open_until && Date.parse(row.open_until) > now);
  const account = (row?: ProviderHealth) => /^account_/.test(row?.last_error_code ?? '');
  return routes.find((route) => !open(state(route)) && !account(state(route))) ??
    routes.find((route) => {
      const row = state(route);
      return open(row) && /^(provider_unavailable|provider_response|provider_failed|submission_unknown|provider_http_5\d\d)$/.test(row?.last_error_code ?? '') &&
        Boolean(row?.last_failure_at && Date.parse(row.last_failure_at) <= now - 30_000);
    }) ?? routes.find((route) => !open(state(route)));
}
