import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface ApiRequest {
  method?: string;
  url?: string;
  query?: Record<string, string | string[] | undefined>;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}

export interface ApiResponse {
  status: (code: number) => ApiResponse;
  json: (body: unknown) => void;
}

function env(value: string | undefined): string {
  return (value || '').trim().replace(/^['"]+|['"]+$/g, '');
}

function database(): SupabaseClient {
  const rawUrl = env(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL);
  const key = env(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!rawUrl || !key) throw new Error('Paystack QR checkout is not configured on the server.');
  const parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
  const projectPath = parsed.pathname
    .replace(/\/(rest|auth|storage|realtime|functions)\/v1(\/.*)?$/i, '')
    .replace(/\/+$/, '');
  return createClient(`${parsed.origin}${projectPath}`, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

function inputBody(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') return JSON.parse(value || '{}') as Record<string, unknown>;
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new Error('A JSON object is required.');
}

function actionFor(req: ApiRequest, input: Record<string, unknown>): string {
  const query = req.query?.action;
  if (typeof query === 'string') return query;
  if (Array.isArray(query)) return query[0] || '';
  return typeof input.action === 'string' ? input.action : '';
}

async function requireStoreUser(storeId: string, userId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(storeId) || !/^[0-9a-f-]{36}$/i.test(userId)) throw new Error('Store or staff account is invalid.');
  const db = database();
  const { data: staff, error: staffError } = await db.from('users')
    .select('id,is_active')
    .eq('id', userId)
    .eq('store_id', storeId)
    .maybeSingle();
  if (staffError) throw new Error(staffError.message);
  if (!staff || !(staff.is_active === true || staff.is_active === 1 || staff.is_active === '1')) {
    throw new Error('You do not have an active account for this store.');
  }
  const { data: store, error: storeError } = await db.from('stores').select('id,currency_code').eq('id', storeId).maybeSingle();
  if (storeError) throw new Error(storeError.message);
  if (!store) throw new Error('Store not found.');
  if (String(store.currency_code || 'GHS').toUpperCase() !== 'GHS') throw new Error('Paystack POS QR checkout currently supports GHS stores only.');
}

function paystackSecret(): string {
  const secret = env(process.env.PAYSTACK_SECRET_KEY);
  if (!secret) throw new Error('Paystack is not configured. Add PAYSTACK_SECRET_KEY on the server.');
  return secret;
}

async function initialize(input: Record<string, unknown>, userId: string, res: ApiResponse): Promise<void> {
  const storeId = typeof input.storeId === 'string' ? input.storeId : '';
  const reference = typeof input.reference === 'string' ? input.reference : '';
  const email = typeof input.email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)
    ? input.email.trim()
    : `pos-${reference.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-24) || Date.now().toString(36)}@adimatpos.com`;
  const amountPesewas = Math.floor(Number(input.amountPesewas));
  if (!/^[a-zA-Z0-9.=-]{6,100}$/.test(reference)) throw new Error('The Paystack reference is invalid.');
  if (!Number.isSafeInteger(amountPesewas) || amountPesewas < 1) throw new Error('Enter a valid payment amount.');

  const response = await fetch('https://api.paystack.co/transaction/initialize', {
    method: 'POST',
    headers: { Authorization: `Bearer ${paystackSecret()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      amount: amountPesewas,
      currency: 'GHS',
      reference,
      channels: ['card', 'mobile_money', 'bank'],
      metadata: { store_id: storeId, cashier_id: userId, payment_for: 'Adimat POS sale' },
    }),
  });
  const payload = await response.json() as {
    status?: boolean;
    message?: string;
    data?: { authorization_url?: string; reference?: string };
  };
  if (!response.ok || !payload.status || !payload.data?.authorization_url) {
    throw new Error(payload.message || 'Paystack could not start checkout.');
  }
  if (payload.data.reference && payload.data.reference !== reference) throw new Error('Paystack returned a different payment reference.');
  const url = new URL(payload.data.authorization_url);
  if (url.protocol !== 'https:' || url.hostname !== 'checkout.paystack.com') throw new Error('Paystack returned an invalid checkout URL.');
  res.status(200).json({
    authorizationUrl: url.toString(),
    reference,
  });
}

async function verify(input: Record<string, unknown>, storeId: string): Promise<{ status: 'pending' | 'success'; reference: string }> {
  const reference = typeof input.reference === 'string' ? input.reference : '';
  const expectedAmount = Math.floor(Number(input.amountPesewas));
  if (!/^[a-zA-Z0-9.=-]{6,100}$/.test(reference) || !Number.isSafeInteger(expectedAmount) || expectedAmount < 1) {
    throw new Error('The Paystack verification details are invalid.');
  }
  const response = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${paystackSecret()}` },
  });
  const payload = await response.json() as {
    status?: boolean;
    message?: string;
    data?: { reference?: string; amount?: number; currency?: string; status?: string; metadata?: Record<string, unknown> };
  };
  if (!response.ok || !payload.status || !payload.data) throw new Error(payload.message || 'Paystack could not verify this payment.');
  const charge = payload.data;
  const chargeStore = String(charge.metadata?.store_id || '');
  if (chargeStore !== storeId || String(charge.reference || '') !== reference || Number(charge.amount) !== expectedAmount || String(charge.currency || '').toUpperCase() !== 'GHS') {
    throw new Error('Paystack payment details do not match this sale.');
  }
  return { status: charge.status === 'success' ? 'success' : 'pending', reference };
}

export async function handlePosPaystackQr(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Use POST for Paystack QR checkout.' });
    return;
  }
  try {
    const input = inputBody(req.body);
    const action = actionFor(req, input);
    const storeId = typeof input.storeId === 'string' ? input.storeId : '';
    const userId = typeof input.userId === 'string' ? input.userId : '';
    if (!storeId) throw new Error('Store is required.');
    await requireStoreUser(storeId, userId);
    if (action === 'initialize') {
      await initialize(input, userId, res);
      return;
    }
    if (action === 'verify') {
      res.status(200).json(await verify(input, storeId));
      return;
    }
    res.status(404).json({ error: 'Unknown Paystack QR action.' });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Paystack QR checkout failed.' });
  }
}
