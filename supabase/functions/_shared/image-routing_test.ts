import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { chooseImageRoute, type ProviderHealth } from './image-routing.ts';
const routes = [
  { provider: 'polza', model: 'test' },
  { provider: 'replicate-flux', model: 'test' },
] as const;
const now = Date.parse('2026-11-03T05:17:00Z');
function row(provider: string, code: string, age: number, open: boolean): ProviderHealth {
  return { provider, last_error_code: code, last_failure_at: new Date(now - age).toISOString(),
    open_until: new Date(now + (open ? 60_000 : -60_000)).toISOString() };
}
Deno.test('a healthy backup takes priority over a temporary circuit probe', () => {
  assertEquals(chooseImageRoute([...routes], [row('polza', 'provider_unavailable', 120_000, true)], now), routes[1]);
});
Deno.test('Nov 3: temporarily blocked Polza is probed before a known empty Replicate account', () => {
  for (const blocked of [true, false]) {
    assertEquals(chooseImageRoute([...routes], [
      row('polza', 'provider_unavailable', 120_000, true),
      row('replicate', 'account_402', 120_000, blocked),
    ], now), routes[0]);
  }
});
Deno.test('account and rate-limit cooldowns and the initial transport cooldown are respected', () => {
  for (const [code, age] of [['account_402', 120_000], ['provider_rate_limit', 120_000], ['provider_unavailable', 5000]] as const) {
    assertEquals(chooseImageRoute([routes[0]], [row('polza', code, age, true)], now), undefined);
  }
  assertEquals(chooseImageRoute([], [], now), undefined);
  assertEquals(chooseImageRoute([...routes], [], now), routes[0]);
});
