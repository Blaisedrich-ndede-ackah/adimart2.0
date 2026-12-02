import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

interface ApiRequest {
  method?: string;
  body?: unknown;
}

interface ApiResponse {
  status: (code: number) => ApiResponse;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
}

function database() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Server-side Supabase credentials are not configured.');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

function objectBody(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function string(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

async function validateAdminSession(db: ReturnType<typeof database>, token: unknown): Promise<void> {
  if (typeof token !== 'string' || token.length < 40 || token.length > 200) {
    throw new Error('Admin session expired. Sign in again.');
  }
  const sessionHash = createHash('sha256').update(token).digest('hex');
  const { data, error } = await db
    .from('promotional_campaign_admin_sessions')
    .select('session_hash')
    .eq('session_hash', sessionHash)
    .gt('expires_at', new Date().toISOString())
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('Admin session expired. Sign in again.');
}

async function currentSettings(db: ReturnType<typeof database> ) {
  const { data, error } = await db
    .from('platform_settings')
    .select('contact_whatsapp, contact_email, mnotify_api_key, mnotify_sender_id, updated_at')
    .eq('id', 'main')
    .maybeSingle();
  if (error) throw error;
  return data;
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'POST') {
    response.status(405).json({ error: 'Method not allowed.' });
    return;
  }

  let pendingNotice: { storeId: string; expiresAt: string; kind: 'activated' | 'expiring' } | null = null;
  try {
    const body = objectBody(request.body);
    const db = database();
    const action = string(body.action, 30);

    if (action === 'send-activation-notice') {
      const storeId = string(body.storeId, 80);
      const requestedExpiry = new Date(string(body.expiresAt, 50));
      const months = Number(body.months);
      if (!storeId || !Number.isFinite(requestedExpiry.getTime()) || !Number.isInteger(months) || months < 1 || months > 60) {
        throw new Error('Subscription notice details are invalid.');
      }
      const { data: store, error: storeError } = await db.from('stores')
        .select('id,name,support_number,momo_number,subscription_expires_at')
        .eq('id', storeId).maybeSingle();
      if (storeError) throw storeError;
      if (!store?.subscription_expires_at || new Date(String(store.subscription_expires_at)).getTime() !== requestedExpiry.getTime()) {
        throw new Error('The subscription details have changed. Refresh and try again.');
      }
      const ownerPhone = string(store.support_number || store.momo_number, 40);
      const row = await currentSettings(db);
      const apiKey = process.env.MNOTIFY_API_KEY?.trim() || row?.mnotify_api_key?.trim();
      const sender = (process.env.MNOTIFY_SENDER_ID?.trim() || row?.mnotify_sender_id?.trim() || 'Adimat').slice(0, 11);
      if (!ownerPhone) throw new Error('This store has no support phone number.');
      if (!apiKey) throw new Error('mNotify is not configured on the server.');
      const { error: logError } = await db.from('subscription_expiry_sms').insert({
        store_id: storeId, expires_at: requestedExpiry.toISOString(), kind: 'activated',
      });
      if (logError?.code === '23505') {
        response.status(200).json({ success: true, skipped: true });
        return;
      }
      if (logError) throw logError;
      pendingNotice = { storeId, expiresAt: requestedExpiry.toISOString(), kind: 'activated' };
      const message = `Adimat POS: Subscription activated for ${string(store.name, 120) || 'your store'}. ${months} month${months === 1 ? '' : 's'} granted. Expires ${requestedExpiry.toISOString().slice(0, 10)}. Thank you.`;
      const sent = await fetch(`https://api.mnotify.com/api/sms/quick?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient: [ownerPhone], sender, message, is_schedule: false, schedule_date: '' }),
      });
      const result = await sent.json().catch(() => ({})) as { status?: string; code?: string | number; summary?: { message_id?: string }; message?: string };
      const ok = sent.ok && (result.status === 'success' || result.status === 'ok' || result.code === '2000' || result.code === 2000 || Boolean(result.summary?.message_id));
      if (!ok) {
        throw new Error(result.message || `mNotify request failed (${sent.status}).`);
      }
      pendingNotice = null;
      response.status(200).json({ success: true });
      return;
    }

    if (action === 'send-expiry-reminder') {
      const storeId = string(body.storeId, 80);
      if (!storeId) throw new Error('Store ID is required.');
      const { data: store, error: storeError } = await db.from('stores')
        .select('id,name,support_number,momo_number,subscription_expires_at')
        .eq('id', storeId)
        .maybeSingle();
      if (storeError) throw storeError;
      if (!store?.subscription_expires_at) throw new Error('This store has no active subscription expiry date.');
      const expiry = new Date(String(store.subscription_expires_at));
      const now = Date.now();
      if (!Number.isFinite(expiry.getTime()) || expiry.getTime() < now || expiry.getTime() > now + 7 * 24 * 60 * 60 * 1000) {
        throw new Error('This store is outside the subscription reminder window.');
      }
      const ownerPhone = string(store.support_number || store.momo_number, 40);
      const row = await currentSettings(db);
      const apiKey = process.env.MNOTIFY_API_KEY?.trim() || row?.mnotify_api_key?.trim();
      const sender = (process.env.MNOTIFY_SENDER_ID?.trim() || row?.mnotify_sender_id?.trim() || 'Adimat').slice(0, 11);
      if (!ownerPhone) throw new Error('This store has no support phone number.');
      if (!apiKey) throw new Error('mNotify is not configured on the server.');
      const { error: logError } = await db.from('subscription_expiry_sms').insert({
        store_id: storeId,
        expires_at: expiry.toISOString(),
        kind: 'expiring',
      });
      if (logError?.code === '23505') {
        response.status(200).json({ success: true, skipped: true });
        return;
      }
      if (logError) throw logError;
      pendingNotice = { storeId, expiresAt: expiry.toISOString(), kind: 'expiring' };
      const daysLeft = Math.max(0, Math.ceil((expiry.getTime() - now) / (24 * 60 * 60 * 1000)));
      const message = `Adimat POS: Your subscription for ${string(store.name, 120) || 'your store'} expires ${daysLeft <= 0 ? 'today' : `in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`} (${expiry.toISOString().slice(0, 10)}). Open the Plan tab and pay with Paystack to renew instantly.`;
      const sent = await fetch(`https://api.mnotify.com/api/sms/quick?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient: [ownerPhone], sender, message, is_schedule: false, schedule_date: '' }),
      });
      const result = await sent.json().catch(() => ({})) as { status?: string; code?: string | number; summary?: { message_id?: string }; message?: string };
      const ok = sent.ok && (result.status === 'success' || result.status === 'ok' || result.code === '2000' || result.code === 2000 || Boolean(result.summary?.message_id));
      if (!ok) {
        throw new Error(result.message || `mNotify request failed (${sent.status}).`);
      }
      pendingNotice = null;
      response.status(200).json({ success: true });
      return;
    }

    await validateAdminSession(db, body.session);

    if (action === 'load') {
      const row = await currentSettings(db);
      response.status(200).json({
        settings: {
          id: 'main',
          contact_whatsapp: row?.contact_whatsapp || '',
          contact_email: row?.contact_email || '',
          mnotify_sender_id: row?.mnotify_sender_id || 'Adimat',
          mnotify_configured: Boolean(row?.mnotify_api_key || process.env.MNOTIFY_API_KEY),
          updated_at: row?.updated_at || undefined,
        },
      });
      return;
    }

    if (action === 'save') {
      const row = await currentSettings(db);
      const apiKey = string(body.mnotify_api_key, 500) || row?.mnotify_api_key || '';
      const sender = string(body.mnotify_sender_id, 11) || 'Adimat';
      const next = {
        id: 'main',
        contact_whatsapp: string(body.contact_whatsapp, 50),
        contact_email: string(body.contact_email, 255),
        mnotify_api_key: apiKey,
        mnotify_sender_id: sender,
        updated_at: new Date().toISOString(),
      };
      const { error } = await db.from('platform_settings').upsert(next, { onConflict: 'id' });
      if (error) throw error;
      response.status(200).json({
        settings: {
          id: next.id,
          contact_whatsapp: next.contact_whatsapp,
          contact_email: next.contact_email,
          mnotify_sender_id: next.mnotify_sender_id,
          mnotify_configured: Boolean(next.mnotify_api_key || process.env.MNOTIFY_API_KEY),
          updated_at: next.updated_at,
        },
      });
      return;
    }

    if (action === 'send-sms') {
      const message = string(body.message, 459);
      const recipients = Array.isArray(body.recipients)
        ? [...new Set(body.recipients.map((value) => string(value, 40)).filter(Boolean))].slice(0, 1000)
        : [];
      if (!message || recipients.length === 0) throw new Error('A message and at least one recipient are required.');
      const row = await currentSettings(db);
      const apiKey = process.env.MNOTIFY_API_KEY?.trim() || row?.mnotify_api_key?.trim();
      const sender = process.env.MNOTIFY_SENDER_ID?.trim() || row?.mnotify_sender_id?.trim() || 'Adimat';
      if (!apiKey) throw new Error('mNotify is not configured on the server.');
      const sent = await fetch(`https://api.mnotify.com/api/sms/quick?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient: recipients, sender: sender.slice(0, 11), message, is_schedule: false, schedule_date: '' }),
      });
      const result = await sent.json().catch(() => ({})) as {
        status?: string;
        code?: string | number;
        summary?: { message_id?: string };
        message?: string;
      };
      const ok = sent.ok && (
        result.status === 'success' || result.status === 'ok' ||
        result.code === '2000' || result.code === 2000 || Boolean(result.summary?.message_id)
      );
      if (!ok) throw new Error(result.message || `mNotify request failed (${sent.status}).`);
      response.status(200).json({ success: true, sentCount: recipients.length });
      return;
    }

    response.status(400).json({ error: 'Unknown platform settings action.' });
  } catch (error) {
    if (pendingNotice) {
      try {
        const db = database();
        await db.from('subscription_expiry_sms').delete()
          .eq('store_id', pendingNotice.storeId)
          .eq('expires_at', pendingNotice.expiresAt)
          .eq('kind', pendingNotice.kind);
      } catch { /* Preserve the original send failure. */ }
    }
    const message = error instanceof Error ? error.message : 'The platform settings request failed.';
    response.status(message.startsWith('Admin session expired') ? 401 : 400).json({ error: message });
  }
}
