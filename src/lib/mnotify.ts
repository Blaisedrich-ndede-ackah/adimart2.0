import { getAdminSessionToken } from './adminAuth';
import { normalizeGhanaPhone } from './platformSettings';

export interface SendSmsResult {
  success: boolean;
  error?: string;
  skipped?: boolean;
}

export interface BulkSmsResult {
  success: boolean;
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  status: 'sent' | 'failed' | 'partial';
  error?: string;
  providerMessageId?: string;
}

export function normalizeRecipientList(rawPhones: string[]): string[] {
  const seen = new Set<string>();
  return rawPhones.flatMap((raw) => {
    const normalized = normalizeGhanaPhone(String(raw || ''));
    if (!normalized || seen.has(normalized)) return [];
    seen.add(normalized);
    return [normalized];
  });
}

export async function sendBulkSmsViaMnotify(
  recipients: string[],
  message: string,
): Promise<BulkSmsResult> {
  const normalized = normalizeRecipientList(recipients).slice(0, 1000);
  const trimmed = message.trim().slice(0, 459);
  if (!normalized.length) {
    return { success: false, recipientCount: 0, sentCount: 0, failedCount: 0, status: 'failed', error: 'No customer phone numbers to send to' };
  }
  if (!trimmed) {
    return { success: false, recipientCount: normalized.length, sentCount: 0, failedCount: normalized.length, status: 'failed', error: 'Message is empty' };
  }
  const session = getAdminSessionToken();
  if (!session) {
    return { success: false, recipientCount: normalized.length, sentCount: 0, failedCount: normalized.length, status: 'failed', error: 'Admin session expired. Sign in again to send SMS.' };
  }
  try {
    const response = await fetch('/api/admin-platform-settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send-sms', session, recipients: normalized, message: trimmed }),
    });
    const result = await response.json() as { success?: boolean; sentCount?: number; error?: string };
    const sentCount = result.success ? Number(result.sentCount) || 0 : 0;
    return {
      success: response.ok && sentCount > 0,
      recipientCount: normalized.length,
      sentCount,
      failedCount: Math.max(0, normalized.length - sentCount),
      status: sentCount === normalized.length ? 'sent' : sentCount > 0 ? 'partial' : 'failed',
      error: result.error || (!response.ok ? `SMS request failed (${response.status}).` : undefined),
    };
  } catch {
    return { success: false, recipientCount: normalized.length, sentCount: 0, failedCount: normalized.length, status: 'failed', error: 'The secure SMS service could not be reached.' };
  }
}

export async function sendSmsViaMnotify(recipient: string, message: string): Promise<SendSmsResult> {
  const result = await sendBulkSmsViaMnotify([recipient], message);
  if (!result.success) return { success: false, skipped: result.error?.includes('not configured'), error: result.error };
  return { success: true };
}

function smsDedupeKey(kind: 'activated' | 'expiring', storeId: string, expiresAt: string): string {
  return `adimat_sms_${kind}_${storeId}_${expiresAt}`;
}

function alreadySent(key: string): boolean {
  try { return localStorage.getItem(key) === '1'; } catch { return false; }
}

function markSent(key: string): void {
  try { localStorage.setItem(key, '1'); } catch { /* ignore storage failures */ }
}

export function resolveStoreOwnerPhone(store: { support_number?: string; momo_number?: string }): string {
  return (store.support_number || store.momo_number || '').trim();
}

export async function notifySubscriptionActivated(opts: {
  storeId: string;
  storeName: string;
  ownerPhone: string;
  months: number;
  expiresAt: string;
}): Promise<SendSmsResult> {
  const key = smsDedupeKey('activated', opts.storeId, opts.expiresAt);
  if (alreadySent(key)) return { success: true, skipped: true };
  try {
    const response = await fetch('/api/admin-platform-settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send-activation-notice', storeId: opts.storeId, months: opts.months, expiresAt: opts.expiresAt }),
    });
    const result = await response.json() as { success?: boolean; skipped?: boolean; error?: string };
    if (!response.ok || !result.success) return { success: false, error: result.error || 'The subscription notice could not be sent.' };
    markSent(key);
    return { success: true, skipped: result.skipped };
  } catch {
    return { success: false, error: 'The subscription notice service could not be reached.' };
  }
}

export async function notifySubscriptionExpiringSoon(opts: {
  storeId: string;
  storeName: string;
  ownerPhone: string;
  expiresAt: string;
  daysLeft: number;
}): Promise<SendSmsResult> {
  const key = smsDedupeKey('expiring', opts.storeId, opts.expiresAt);
  if (alreadySent(key)) return { success: true, skipped: true };
  try {
    const response = await fetch('/api/admin-platform-settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send-expiry-reminder', storeId: opts.storeId }),
    });
    const result = await response.json() as { success?: boolean; skipped?: boolean; error?: string };
    if (!response.ok || !result.success) return { success: false, error: result.error || 'The subscription reminder could not be sent.' };
    markSent(key);
    return { success: true, skipped: result.skipped };
  } catch {
    return { success: false, error: 'The subscription reminder service could not be reached.' };
  }
}
