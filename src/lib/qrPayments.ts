import { db, generateId, generateReceiptNumber, type LocalTransaction } from '@/lib/dexie';
import type { ManualPaymentMethod, PaymentMethod } from '@/lib/paymentMethods';

export type QrPaymentMethod = 'momo' | 'paystack' | 'bank';

export interface QrPaymentDraft {
  transactionId: string;
  receiptNumber: string;
  reference: string;
  method: QrPaymentMethod;
  expiresAt: string;
}

function paymentMethod(method: QrPaymentMethod, manualMethod?: ManualPaymentMethod): PaymentMethod {
  if (method === 'paystack') return 'paystack';
  if (method === 'bank') return 'bank_transfer';
  return manualMethod?.startsWith('momo_') ? manualMethod : 'momo_mtn';
}

export async function createPendingQrPayment(input: {
  storeId: string;
  userId: string;
  userName: string;
  storeName: string;
  total: number;
  discount: number;
  method: QrPaymentMethod;
  manualMethod?: ManualPaymentMethod;
  timeoutMinutes: number;
}): Promise<QrPaymentDraft> {
  const transactionId = generateId();
  const receiptNumber = generateReceiptNumber();
  const reference = `QR-${Date.now().toString(36)}-${transactionId.slice(0, 8)}`.toUpperCase();
  const expiresAt = new Date(Date.now() + Math.max(1, Math.min(60, input.timeoutMinutes)) * 60_000).toISOString();
  const now = new Date().toISOString();
  const txn: LocalTransaction = {
    id: transactionId,
    store_id: input.storeId,
    receipt_number: receiptNumber,
    cashier_id: input.userId,
    cashier_name: input.userName,
    total_amount: input.total,
    discount_applied: input.discount,
    payment_method: paymentMethod(input.method, input.manualMethod),
    cash_amount: 0,
    paystack_amount: 0,
    paystack_reference: '',
    payment_reference: '',
    void_status: 'none',
    qr_payment_reference: reference,
    qr_payment_status: 'pending',
    qr_payment_method: input.method,
    qr_expires_at: expiresAt,
    status: 'pending',
    created_at: now,
    updated_at: now,
    synced: 0,
  };
  await db.transactions.add(txn);
  return { transactionId, receiptNumber, reference, method: input.method, expiresAt };
}

export async function finishPendingQrPayment(
  transactionId: string,
  result: 'cancelled' | 'expired',
  now = new Date(),
): Promise<void> {
  const txn = await db.transactions.get(transactionId);
  if (!txn || txn.qr_payment_status !== 'pending') return;
  await db.transactions.update(transactionId, {
    qr_payment_status: result,
    qr_expires_at: txn.qr_expires_at || now.toISOString(),
    void_status: 'voided',
    void_reason: result === 'expired' ? 'QR payment expired before confirmation' : 'QR payment cancelled before confirmation',
    voided_at: now.toISOString(),
    updated_at: now.toISOString(),
    synced: 0,
  });
}

export async function expireStaleQrPayments(storeId: string, now = new Date()): Promise<void> {
  const rows = await db.transactions.where('store_id').equals(storeId).toArray();
  const expired = rows.filter((txn) =>
    txn.status === 'pending' &&
    txn.qr_payment_status === 'pending' &&
    txn.qr_expires_at &&
    new Date(txn.qr_expires_at).getTime() <= now.getTime()
  );
  await Promise.all(expired.map((txn) => finishPendingQrPayment(txn.id, 'expired', now)));
}

export function completeQrPaymentAudit(draft: QrPaymentDraft): Pick<LocalTransaction,
  'qr_payment_reference' | 'qr_payment_status' | 'qr_payment_method' | 'qr_expires_at'> {
  return {
    qr_payment_reference: draft.reference,
    qr_payment_status: 'completed',
    qr_payment_method: draft.method,
    qr_expires_at: draft.expiresAt,
  };
}
