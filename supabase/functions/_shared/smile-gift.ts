import { db } from './db.ts';

// A missing receipt means the welcome preview is still available.
// On read errors, never assume a paid price or silently fall back to charging.
export async function smileGiftState(userId: number): Promise<'available' | 'reserved' | 'charged' | 'unavailable'> {
  try {
    const { data, error } = await db.from('smile_generation_billing')
      .select('state').eq('user_id', userId).eq('generations', 0)
      .in('state', ['reserved', 'charged']).maybeSingle();
    if (error) return 'unavailable';
    if (!data) return 'available';
    return data.state === 'reserved' || data.state === 'charged' ? data.state : 'unavailable';
  } catch {
    return 'unavailable';
  }
}
