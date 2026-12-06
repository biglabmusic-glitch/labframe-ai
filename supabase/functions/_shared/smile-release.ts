export const SMILE_GENERATION_COST = 3;

export function smilePublicReleaseEnabled() {
  return Deno.env.get('SMILE_PUBLIC_RELEASE') === '1';
}
