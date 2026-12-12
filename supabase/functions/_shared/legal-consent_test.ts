import { acceptsCurrentDocuments, CURRENT_CONSENT_VERSION, hasStudioConsent } from './legal-consent.ts';

Deno.test('consent needs two explicit choices for exactly the current legal edition', () => {
  const valid = { version: 3, personalData: true, crossBorder: true };
  if (!acceptsCurrentDocuments(valid)) throw new Error('valid request rejected');
  for (const field of ['personalData', 'crossBorder', 'version']) {
    for (const value of [false, undefined, null, 'true', 1, 2, 4, '3']) {
      if (acceptsCurrentDocuments({ ...valid, [field]: value })) throw new Error('invalid ' + field);
    }
  }
  for (const version of [1, 2, 3, 4, undefined, null, '3']) {
    if (hasStudioConsent(version) !== (version === 2 || version === 3)) throw new Error('studio');
  }
});

Deno.test('legal edition agrees with the Mini App', async () => {
  const text = await Deno.readTextFile(new URL('../../../app/src/lib/privacy.ts', import.meta.url));
  if (!text.includes('export const PRIVACY_VERSION = ' + CURRENT_CONSENT_VERSION + ';')) throw new Error('mismatch');
});
