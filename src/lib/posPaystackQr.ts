interface PosQrRequest {
  action: 'initialize' | 'verify';
  storeId: string;
  userId: string;
  reference: string;
  amountPesewas: number;
  email?: string;
}

async function request<T>(input: PosQrRequest): Promise<T> {
  const response = await fetch('/api/integrations?action=pos_paystack_qr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const result = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(result.error || 'Paystack checkout request failed.');
  return result;
}

export function initializePosPaystackQr(input: Omit<PosQrRequest, 'action'>): Promise<{
  authorizationUrl: string;
  reference: string;
}> {
  return request({ ...input, action: 'initialize' });
}

export function verifyPosPaystackQr(input: Omit<PosQrRequest, 'action' | 'email'>): Promise<{
  status: 'pending' | 'success';
  reference: string;
}> {
  return request({ ...input, action: 'verify' });
}
