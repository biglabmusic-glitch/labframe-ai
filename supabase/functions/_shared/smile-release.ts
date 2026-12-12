export const SMILE_GENERATION_COST = 3;

export function smilePublicReleaseEnabled() {
  return Deno.env.get('SMILE_PUBLIC_RELEASE') === '1';
}

type SmileAccount = { is_admin?: boolean | null; banned?: boolean | null; smile_tester?: boolean | null };

export function smilePilotAllowed(userId: number, envAdmins: readonly number[], row: SmileAccount | null): boolean {
  return Number.isSafeInteger(userId) && userId > 0 && row?.banned === false &&
    (envAdmins.includes(userId) || row.is_admin === true || row.smile_tester === true);
}

export function smileAccess(userId: number, envAdmins: readonly number[], row: SmileAccount | null) {
  const pilot = smilePilotAllowed(userId, envAdmins, row);
  const released = smilePublicReleaseEnabled() && Number.isSafeInteger(userId) && userId > 0 && row?.banned === false;
  return {
    allowed: pilot || released,
    paid: released || (pilot && Deno.env.get('SMILE_PILOT_BILLING') === '1'),
  };
}
