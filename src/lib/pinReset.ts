/**
 * Store-user PIN reset via SMS OTP (mNotify).
 */

import {
  db,
  getCurrentStoreId,
  updateUserPin,
  type LocalUser,
} from '@/lib/dexie';
import { isValidGhanaPhone, normalizeGhanaPhone } from '@/lib/platformSettings';
import { isSupabaseConfigured, supabase } from '@/lib/supabase';
import { cashbookAccessFromCloud, customerPaymentsAccessFromCloud } from '@/lib/staffAccess';

const OTP_KEY = 'adimat_pin_reset_otp';
const OTP_TTL_MS = 5 * 60 * 1000;

interface PendingPinReset {
  userId: string;
  storeId: string;
  resetId: string;
  expiresAt: number;
}

function readPending(): PendingPinReset | null {
  try {
    const raw = sessionStorage.getItem(OTP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingPinReset;
    if (!parsed?.resetId || !parsed.expiresAt || Date.now() > parsed.expiresAt) {
      sessionStorage.removeItem(OTP_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writePending(value: PendingPinReset): void {
  sessionStorage.setItem(OTP_KEY, JSON.stringify(value));
}

export function clearPinResetOtp(): void {
  sessionStorage.removeItem(OTP_KEY);
}

async function findUserByPhoneForCurrentStore(phoneRaw: string): Promise<LocalUser | null> {
  const storeId = await getCurrentStoreId();
  if (!storeId) return null;
  const normalized = normalizeGhanaPhone(phoneRaw);
  if (!normalized) return null;

  const localUsers = await db.users.where('store_id').equals(storeId).toArray();
  const localMatch = localUsers.find(
    (u) => u.is_active === 1 && normalizeGhanaPhone(u.phone || '') === normalized
  );
  if (localMatch) return localMatch;

  if (!isSupabaseConfigured()) return null;

  const { data } = await supabase
    .from('users')
    .select('*')
    .eq('store_id', storeId)
    .eq('is_active', true);

  for (const row of data || []) {
    if (normalizeGhanaPhone(String(row.phone || '')) !== normalized) continue;
    const existing = await db.users.get(String(row.id));
    const mapped: LocalUser = {
      id: String(row.id),
      store_id: String(row.store_id),
      name: String(row.name || ''),
      role: row.role === 'cashier' ? 'cashier' : 'owner',
      pin_hash: String(row.pin_hash || ''),
      is_active: 1,
      phone: String(row.phone || ''),
      assigned_location_id: (row.assigned_location_id as string) || null,
      can_wholesale: row.can_wholesale ? 1 : 0,
      can_sell_from_warehouse: row.can_sell_from_warehouse ? 1 : 0,
      can_manage_ecommerce: row.can_manage_ecommerce || row.role === 'owner' ? 1 : 0,
      can_access_cashbook: cashbookAccessFromCloud(row.role, row.can_access_cashbook),
      can_record_customer_payments: customerPaymentsAccessFromCloud(row.role, row.can_record_customer_payments),
      photo_url: typeof row.photo_url === 'string' ? row.photo_url : (existing?.photo_url || ''),
      created_at: String(row.created_at || new Date().toISOString()),
      synced: 1,
    };
    await db.users.put(mapped);
    return mapped;
  }
  return null;
}

export async function requestPinResetOtp(
  phoneRaw: string
): Promise<{ success: boolean; message: string }> {
  if (!isValidGhanaPhone(phoneRaw)) {
    return { success: false, message: 'Enter a valid Ghana phone number.' };
  }

  const storeId = await getCurrentStoreId();
  if (!storeId) {
    return { success: false, message: 'No store selected.' };
  }

  const user = await findUserByPhoneForCurrentStore(phoneRaw);
  if (!user) {
    return {
      success: false,
      message: 'No active user with that phone was found for this store.',
    };
  }

  try {
    const response = await fetch('/api/pin-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'request', storeId, phone: phoneRaw }),
    });
    const result = await response.json() as { resetId?: string; userId?: string; error?: string };
    if (!response.ok || !result.resetId || !result.userId) {
      return { success: false, message: result.error || 'Could not send a reset code. Ask your admin to configure server-side mNotify.' };
    }
    writePending({ userId: result.userId, storeId, resetId: result.resetId, expiresAt: Date.now() + OTP_TTL_MS });
  } catch {
    return { success: false, message: 'The secure PIN reset service could not be reached.' };
  }

  return { success: true, message: 'A 4-digit code was sent by SMS.' };
}

export async function confirmPinResetWithOtp(
  code: string,
  newPin: string
): Promise<{ success: boolean; message: string }> {
  const pending = readPending();
  if (!pending) {
    return { success: false, message: 'Code expired. Request a new one.' };
  }
  if (!/^\d{4}$/.test(newPin)) {
    return { success: false, message: 'New PIN must be 4 digits.' };
  }

  const storeId = await getCurrentStoreId();
  if (storeId !== pending.storeId) {
    clearPinResetOtp();
    return { success: false, message: 'Store changed. Start PIN reset again.' };
  }

  try {
    const response = await fetch('/api/pin-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'verify', resetId: pending.resetId, code: code.trim() }),
    });
    const result = await response.json() as { userId?: string; storeId?: string; error?: string };
    if (!response.ok || result.userId !== pending.userId || result.storeId !== pending.storeId) {
      return { success: false, message: result.error || 'The reset code could not be verified.' };
    }
  } catch {
    return { success: false, message: 'The secure PIN reset service could not be reached.' };
  }
  await updateUserPin(pending.userId, newPin);
  clearPinResetOtp();
  return { success: true, message: 'PIN updated. Sign in with your new PIN.' };
}
