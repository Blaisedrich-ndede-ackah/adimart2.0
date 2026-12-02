import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

interface ApiRequest { method?: string; body?: unknown }
interface ApiResponse { status: (code: number) => ApiResponse; json: (body: unknown) => void; setHeader: (name: string, value: string) => void }

function database() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Server-side Supabase credentials are not configured.');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

function objectBody(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f]/g, '').trim().slice(0, max) : '';
}

function phoneKey(value: string): string {
  let digits = value.replace(/\D/g, '');
  if (digits.startsWith('0')) digits = `233${digits.slice(1)}`;
  if (digits.length === 9) digits = `233${digits}`;
  return digits;
}

async function sendResetCode(recipient: string, code: string): Promise<void> {
  const db = database();
  const { data: settings } = await db.from('platform_settings')
    .select('mnotify_api_key,mnotify_sender_id').eq('id', 'main').maybeSingle();
  const apiKey = process.env.MNOTIFY_API_KEY?.trim() || String(settings?.mnotify_api_key || '').trim();
  if (!apiKey) throw new Error('mNotify is not configured on the server.');
  const sender = (process.env.MNOTIFY_SENDER_ID?.trim() || String(settings?.mnotify_sender_id || 'Adimat')).slice(0, 11);
  const response = await fetch(`https://api.mnotify.com/api/sms/quick?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipient: [recipient], sender, message: `Adimat PIN reset code: ${code}. Valid for 5 minutes. If you did not request this, ignore.`, is_schedule: false, schedule_date: '' }),
  });
  const payload = await response.json().catch(() => ({})) as { status?: string; code?: string | number; summary?: { message_id?: string }; message?: string };
  const ok = response.ok && (payload.status === 'success' || payload.status === 'ok' || payload.code === '2000' || payload.code === 2000 || Boolean(payload.summary?.message_id));
  if (!ok) throw new Error(payload.message || `mNotify request failed (${response.status}).`);
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'POST') { response.status(405).json({ error: 'Method not allowed.' }); return; }
  let db: ReturnType<typeof database> | undefined;
  let resetId = '';
  let deleteOnFailure = false;
  try {
    const body = objectBody(request.body);
    const action = text(body.action, 20);
    db = database();
    if (action === 'request') {
      const storeId = text(body.storeId, 80);
      const phone = phoneKey(text(body.phone, 40));
      if (!storeId || !/^233[2-9]\d{8}$/.test(phone)) throw new Error('Enter a valid Ghana phone number and select a store.');
      const { data: users, error } = await db.from('users').select('id,phone,is_active').eq('store_id', storeId).eq('is_active', true);
      if (error) throw error;
      const user = users?.find((row) => phoneKey(String(row.phone || '')) === phone);
      if (!user) {
        response.status(200).json({ success: true, message: 'If the active account matches, a reset code will be sent.' });
        return;
      }
      const { data: recent, error: recentError } = await db.from('pin_reset_otps')
        .select('created_at').eq('store_id', storeId).eq('user_id', user.id)
        .gt('created_at', new Date(Date.now() - 60_000).toISOString()).limit(1);
      if (recentError) throw recentError;
      if (recent?.length) throw new Error('Wait one minute before requesting another reset code.');
      resetId = randomUUID();
      const code = String(randomInt(1000, 10000));
      const codeHash = createHash('sha256').update(`${resetId}:${code}`).digest('hex');
      const { error: saveError } = await db.from('pin_reset_otps').upsert({
        id: resetId, store_id: storeId, user_id: String(user.id), code_hash: codeHash,
        attempts: 0, created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
      }, { onConflict: 'id' });
      if (saveError) throw saveError;
      deleteOnFailure = true;
      await sendResetCode(String(user.phone || phone), code);
      deleteOnFailure = false;
      response.status(200).json({ success: true, resetId, storeId, userId: String(user.id) });
      return;
    }

    if (action === 'verify') {
      resetId = text(body.resetId, 80);
      const code = text(body.code, 4);
      if (!resetId || !/^\d{4}$/.test(code)) throw new Error('Enter the 4-digit reset code.');
      const { data: pending, error } = await db.from('pin_reset_otps')
        .select('store_id,user_id,code_hash,attempts,expires_at').eq('id', resetId).maybeSingle();
      if (error) throw error;
      if (!pending || Date.parse(String(pending.expires_at)) <= Date.now() || Number(pending.attempts) >= 5) {
        if (pending) await db.from('pin_reset_otps').delete().eq('id', resetId);
        throw new Error('Code expired. Request a new one.');
      }
      const actual = Buffer.from(createHash('sha256').update(`${resetId}:${code}`).digest('hex'));
      const expected = Buffer.from(String(pending.code_hash));
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        const attempts = Number(pending.attempts) + 1;
        if (attempts >= 5) await db.from('pin_reset_otps').delete().eq('id', resetId);
        else await db.from('pin_reset_otps').update({ attempts }).eq('id', resetId);
        throw new Error(attempts >= 5 ? 'Too many incorrect codes. Request a new one.' : 'Incorrect code.');
      }
      await db.from('pin_reset_otps').delete().eq('id', resetId);
      response.status(200).json({ success: true, storeId: String(pending.store_id), userId: String(pending.user_id) });
      return;
    }
    throw new Error('Unknown PIN reset action.');
  } catch (error) {
    if (deleteOnFailure && resetId && db) await db.from('pin_reset_otps').delete().eq('id', resetId);
    response.status(400).json({ error: error instanceof Error ? error.message : 'PIN reset could not be completed.' });
  }
}
