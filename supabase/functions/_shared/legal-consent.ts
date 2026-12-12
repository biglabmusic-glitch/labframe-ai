export const CURRENT_CONSENT_VERSION = 3;

export function acceptsCurrentDocuments(body: Record<string, unknown>): boolean {
  return body.version === CURRENT_CONSENT_VERSION &&
    body.personalData === true && body.crossBorder === true;
}

// Studio jobs remain compatible with previously confirmed accounts during rollout.
// New smile uploads always need the edition that explicitly covers the mouth crop.
export function hasStudioConsent(version: unknown): boolean {
  return version === 2 || version === CURRENT_CONSENT_VERSION;
}
