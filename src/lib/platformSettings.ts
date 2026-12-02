/**
 * Global platform settings (admin contact + mNotify SMS config).
 * Stored in Supabase `platform_settings` (id = 'main').
 */

import { isSupabaseConfigured, supabase } from './supabase';
import { getAdminSessionToken } from './adminAuth';

export const PLATFORM_SETTINGS_ID = 'main';

export interface PlatformSettings {
  id: string;
  contact_whatsapp: string;
  contact_email: string;
  mnotify_sender_id: string;
  mnotify_configured?: boolean;
  updated_at?: string;
}

const EMPTY_SETTINGS: PlatformSettings = {
  id: PLATFORM_SETTINGS_ID,
  contact_whatsapp: '',
  contact_email: '',
  mnotify_sender_id: 'Adimat',
};

/** Public contact fields safe to show to store owners/cashiers */
export interface AdminContactInfo {
  whatsapp: string;
  email: string;
}

let cachedSettings: PlatformSettings | null = null;
let cachedAt = 0;
const CACHE_MS = 60_000;

function mapRow(row: Record<string, unknown> | null | undefined): PlatformSettings {
  if (!row) return { ...EMPTY_SETTINGS };
  return {
    id: String(row.id || PLATFORM_SETTINGS_ID),
    contact_whatsapp: String(row.contact_whatsapp || ''),
    contact_email: String(row.contact_email || ''),
    mnotify_sender_id: String(row.mnotify_sender_id || 'Adimat').slice(0, 11) || 'Adimat',
    updated_at: row.updated_at ? String(row.updated_at) : undefined,
  };
}

export async function loadPlatformSettings(force = false): Promise<PlatformSettings> {
  if (!force && cachedSettings && Date.now() - cachedAt < CACHE_MS) {
    return cachedSettings;
  }

  if (!isSupabaseConfigured()) {
    cachedSettings = { ...EMPTY_SETTINGS };
    cachedAt = Date.now();
    return cachedSettings;
  }

  try {
    const { data, error } = await supabase
      .from('platform_settings')
      .select('id, contact_whatsapp, contact_email, mnotify_sender_id, updated_at')
      .eq('id', PLATFORM_SETTINGS_ID)
      .maybeSingle();

    if (error) {
      // Table may not exist yet
      cachedSettings = { ...EMPTY_SETTINGS };
      cachedAt = Date.now();
      return cachedSettings;
    }

    if (!data) {
      cachedSettings = { ...EMPTY_SETTINGS };
      cachedAt = Date.now();
      return cachedSettings;
    }

    cachedSettings = mapRow(data as Record<string, unknown>);
    cachedAt = Date.now();
    return cachedSettings;
  } catch {
    cachedSettings = { ...EMPTY_SETTINGS };
    cachedAt = Date.now();
    return cachedSettings;
  }
}

/** Contact info for store-side UI (WhatsApp + email only). */
export async function loadAdminContactInfo(): Promise<AdminContactInfo> {
  const settings = await loadPlatformSettings();
  return {
    whatsapp: settings.contact_whatsapp.trim(),
    email: settings.contact_email.trim(),
  };
}

export async function savePlatformSettings(
  patch: Partial<Omit<PlatformSettings, 'id' | 'updated_at' | 'mnotify_configured'>> & { mnotify_api_key?: string }
): Promise<{ success: boolean; error?: string; settings?: PlatformSettings }> {
  if (!isSupabaseConfigured()) return { success: false, error: 'Supabase not configured' };
  const session = getAdminSessionToken();
  if (!session) return { success: false, error: 'Admin session expired. Sign in again.' };
  try {
    const response = await fetch('/api/admin-platform-settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'save', session, ...patch }),
    });
    const result = await response.json() as { settings?: PlatformSettings; error?: string };
    if (!response.ok || !result.settings) {
      return { success: false, error: result.error || `Settings could not be saved (${response.status}).` };
    }
    cachedSettings = result.settings;
    cachedAt = Date.now();
    return { success: true, settings: result.settings };
  } catch {
    return { success: false, error: 'The secure platform settings service could not be reached.' };
  }
}

export async function loadAdminPlatformSettings(): Promise<PlatformSettings> {
  const session = getAdminSessionToken();
  if (!session) throw new Error('Admin session expired. Sign in again.');
  const response = await fetch('/api/admin-platform-settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'load', session }),
  });
  const result = await response.json() as { settings?: PlatformSettings; error?: string };
  if (!response.ok || !result.settings) throw new Error(result.error || 'Platform settings could not be loaded.');
  return result.settings;
}

export function clearPlatformSettingsCache(): void {
  cachedSettings = null;
  cachedAt = 0;
}

/** Normalize Ghana phone numbers for WhatsApp / tel links. */
export function normalizeGhanaPhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('233')) return digits;
  if (digits.startsWith('0') && digits.length === 10) return `233${digits.slice(1)}`;
  if (digits.length === 9) return `233${digits}`;
  return digits;
}

/** Accept local 0XXXXXXXXX, +233XXXXXXXXX, or 233XXXXXXXXX mobile numbers. */
export function isValidGhanaPhone(raw: string): boolean {
  const normalized = normalizeGhanaPhone(raw);
  return /^233[2-9]\d{8}$/.test(normalized);
}
