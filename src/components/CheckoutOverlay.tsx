import { useState, useEffect, useRef } from 'react';
import QRCode from 'qrcode';
import {
  X, Banknote, CreditCard, Split, Percent, Shield,
  CheckCircle2, Loader2, Printer, AlertTriangle, Share2, Download,
  Smartphone, MessageCircle, CirclePlus, Trash2, Search, Gift, QrCode
} from 'lucide-react';
import { useCartStore, CartItem } from '@/store/useCartStore';
import { useShallow } from 'zustand/react/shallow';
import { useAuthStore } from '@/store/useAuthStore';
import { db, getCurrentStoreCustomers, LocalCustomer } from '@/lib/dexie';
import { evaluateCreditLimit, normalizeCreditLimitAction } from '@/lib/creditMath';
import { isCountedSale } from '@/lib/saleStatus';
import { generatePaystackReference, initializePaystack, isPaystackConfigured, isValidPaystackEmail, resolvePaystackEmail } from '@/lib/paystack';
import { printReceipt, type ReceiptData } from '@/lib/printService';
import { shareReceipt, downloadReceipt, shareViaWhatsApp, PDFReceiptData } from '@/lib/receiptGenerator';
import ProductImage from '@/components/ProductImage';
import {
  OTHER_CHARGE_CATEGORIES,
  type OtherCharge,
  type OtherChargeCategoryId,
} from '@/lib/otherCharges';
import {
  MANUAL_PAYMENT_METHODS,
  getPaymentMethodLabel,
  isManualPaymentMethod,
  type PaymentMethod,
} from '@/lib/paymentMethods';
import { useFormatMoney, getStoreCurrency } from '@/lib/currency';
import { getBluetoothHardwareStatus } from '@/lib/bluetoothPeripherals';
import { formatCustomerAddress } from '@/lib/customerAddress';
import { recordActivity } from '@/lib/activityLog';
import { queueSms, receiptSmsText } from '@/lib/smsOutbox';
import { parseGhanaPhone } from '@/lib/ghanaPhone';
import { routeGoodsPaymentToStoreMomo } from '@/lib/storeMomoPayout';
import { broadcastCfdMessage, type CfdReceiptPayload } from '@/lib/cfdChannel';
import ReceiptQRDisplay from '@/components/ReceiptQRDisplay';
import { generateReceiptToken, type ReceiptToken } from '@/lib/receiptWallet';
import type { TaxComponent } from '@/lib/tax';
import { findGiftCard, giftCardIsUsable, normalizeGiftCardCode } from '@/lib/phase2';
import { createPendingQrPayment, finishPendingQrPayment, type QrPaymentDraft } from '@/lib/qrPayments';
import { initializePosPaystackQr, verifyPosPaystackQr } from '@/lib/posPaystackQr';

interface CheckoutOverlayProps {
  isOpen: boolean;
  onClose: () => void;
  onComplete: (receiptNumber: string) => void;
  onConnectPrinter?: () => void;
}

type Step = 'method' | 'discount' | 'charges' | 'pin-verify' | 'cash-input' | 'split-input' | 'manual-payment' | 'qr-payment' | 'credit-input' | 'wallet-input' | 'gift-card-input' | 'paystack' | 'processing' | 'success';

interface SaleResult {
  transactionId: string;
  receiptNumber: string;
  items: CartItem[];
  subtotal: number;
  taxTotal: number;
  taxBreakdown: TaxComponent[];
  discount: number;
  otherCharges: OtherCharge[];
  otherChargesTotal: number;
  total: number;
  paymentMethod?: PaymentMethod;
  cashAmount?: number;
  paystackAmount?: number;
  manualPaymentAmount?: number;
  walletAmount?: number;
  giftCardAmount?: number;
  paystackReference?: string;
  paymentReference?: string;
  customerName?: string;
  customerPhone?: string;
  creditBalance?: number;
  customerBalance?: number;
  promotionSummary?: string;
  loyaltyPointsEarned?: number;
  loyaltyPointsRedeemed?: number;
  loyaltyRedeemAmount?: number;
}

export default function CheckoutOverlay({ isOpen, onClose, onComplete, onConnectPrinter }: CheckoutOverlayProps) {
  const cart = useCartStore(useShallow((s) => ({
    items: s.items, subtotal: s.subtotal, total: s.total, discountAmount: s.discountAmount,
    discountFixed: s.discountFixed, discountKind: s.discountKind, discountPercent: s.discountPercent,
    couponCode: s.couponCode, loyaltyCustomerId: s.loyaltyCustomerId, otherCharges: s.otherCharges,
    pointsToRedeem: s.pointsToRedeem, promotionSummary: s.promotionSummary, taxBreakdown: s.taxBreakdown,
    taxConfig: s.taxConfig, removeOtherCharge: s.removeOtherCharge, setCouponCode: s.setCouponCode,
    setDiscountFixed: s.setDiscountFixed, setDiscountPercent: s.setDiscountPercent,
    setLoyaltySelection: s.setLoyaltySelection, setOtherCharge: s.setOtherCharge,
    setTaxExempt: s.setTaxExempt, clearDiscount: s.clearDiscount, completeSale: s.completeSale,
  })));
  const { currentUser, currentStore, verifyOwnerPin } = useAuthStore();
  const money = useFormatMoney();
  const currencySymbol = getStoreCurrency(currentStore?.currency_code).symbol;

  const [step, setStep] = useState<Step>('method');
  const [discountInput, setDiscountInput] = useState('');
  const [pinInput, setPinInput] = useState('');
  const [pinError, setPinError] = useState('');
  const [cashAmount, setCashAmount] = useState('');
  const [manualMethod, setManualMethod] = useState<(typeof MANUAL_PAYMENT_METHODS)[number]['value']>('momo_mtn');
  const [manualReference, setManualReference] = useState('');
  const [qrDraft, setQrDraft] = useState<QrPaymentDraft | null>(null);
  const [qrImage, setQrImage] = useState('');
  const [qrPaymentUrl, setQrPaymentUrl] = useState('');
  const [qrSecondsLeft, setQrSecondsLeft] = useState(0);
  const qrDraftRef = useRef<QrPaymentDraft | null>(null);
  const qrCompletionRef = useRef(false);
  const [creditCustomerId, setCreditCustomerId] = useState('');
  const [walletCustomerId, setWalletCustomerId] = useState('');
  const [walletUseAmount, setWalletUseAmount] = useState('');
  const [giftCardCodeInput, setGiftCardCodeInput] = useState('');
  const [giftCardFound, setGiftCardFound] = useState<Awaited<ReturnType<typeof findGiftCard>>>(null);
  const [giftCardLookupBusy, setGiftCardLookupBusy] = useState(false);
  const [giftCardLookupMessage, setGiftCardLookupMessage] = useState('');
  const [giftCardRedeemAmount, setGiftCardRedeemAmount] = useState('');
  const [giftCardRemainderMethod, setGiftCardRemainderMethod] = useState<'cash' | 'paystack'>('cash');
  const [creditCustomers, setCreditCustomers] = useState<LocalCustomer[]>([]);
  const [customerSearchQuery, setCustomerSearchQuery] = useState('');
  const [saleResult, setSaleResult] = useState<SaleResult | null>(null);
  const [receiptToken, setReceiptToken] = useState<ReceiptToken | null>(null);
  const [receiptTokenError, setReceiptTokenError] = useState('');
  const [error, setError] = useState('');
  const [isPrinting, setIsPrinting] = useState(false);
  const [isSharing, setIsSharing] = useState(false);
  const [smsPhone, setSmsPhone] = useState('');
  const [smsNote, setSmsNote] = useState('');
  const [smsSending, setSmsSending] = useState(false);
  const smsSendingRef = useRef(false);
  const [printError, setPrintError] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [paystackError, setPaystackError] = useState('');
  const [discountMode, setDiscountMode] = useState<'percentage' | 'fixed'>('percentage');
  const [pendingDiscountKind, setPendingDiscountKind] = useState<'percentage' | 'fixed'>('percentage');
  const [pendingDiscountValue, setPendingDiscountValue] = useState(0);
  const [chargeCategoryId, setChargeCategoryId] = useState<OtherChargeCategoryId | null>(null);
  const [chargeAmount, setChargeAmount] = useState('');
  const [chargeCustomLabel, setChargeCustomLabel] = useState('');
  const [chargeError, setChargeError] = useState('');

  const discountCap = currentStore?.discount_cap_percentage ?? 10;
  const pinOnDiscount = currentStore?.pin_on_discount_enabled === 1;
  const allowPercentage = (currentStore?.discount_allow_percentage ?? 1) === 1;
  const allowFixed = (currentStore?.discount_allow_fixed ?? 1) === 1;
  const cashierCanDiscount = (currentStore?.cashier_can_discount ?? 1) === 1;
  const isOwner = currentUser?.role === 'owner';
  const canApplyDiscount = isOwner || cashierCanDiscount;
  const discountsEnabled = allowPercentage || allowFixed;

  useEffect(() => {
    if (isOpen) {
      setStep('method');
      setDiscountInput('');
      setPinInput('');
      setPinError('');
      setCashAmount('');
      setManualMethod('momo_mtn');
      setManualReference('');
      setQrDraft(null);
      setQrImage('');
      setQrPaymentUrl('');
      setQrSecondsLeft(0);
      qrDraftRef.current = null;
      qrCompletionRef.current = false;
      setCreditCustomerId('');
      setWalletCustomerId('');
      setGiftCardCodeInput('');
      setGiftCardFound(null);
      setGiftCardLookupBusy(false);
      setGiftCardLookupMessage('');
      setGiftCardRedeemAmount('');
      setGiftCardRemainderMethod('cash');
      cart.setTaxExempt(false);
      setWalletUseAmount('');
      setCreditCustomers([]);
      setSaleResult(null);
      setReceiptToken(null);
      setReceiptTokenError('');
      setError('');
      setPaystackError('');
      setPrintError('');
      setCustomerEmail('');
      setCustomerSearchQuery('');
      setDiscountMode(allowPercentage ? 'percentage' : 'fixed');
      setPendingDiscountKind('percentage');
      setPendingDiscountValue(0);
      setChargeCategoryId(null);
      setChargeAmount('');
      setChargeCustomLabel('');
      setChargeError('');
      // Cashiers without discount permission cannot keep a leftover cart discount
      if (!canApplyDiscount && cart.discountAmount > 0) {
        cart.clearDiscount();
      }
    }
  }, [isOpen, allowPercentage, canApplyDiscount]);

  useEffect(() => {
    if (step !== 'gift-card-input' || !currentStore?.id) return;
    if (giftCardCodeInput.length !== 19) {
      setGiftCardLookupBusy(false);
      setGiftCardLookupMessage(giftCardCodeInput.length ? 'Enter the full 19-character card code.' : '');
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setGiftCardLookupBusy(true);
      setGiftCardLookupMessage('Checking card…');
      void findGiftCard(currentStore.id, giftCardCodeInput).then((card) => {
        if (cancelled) return;
        setGiftCardFound(card);
        setGiftCardRedeemAmount(card ? String(Math.min(card.balance, cart.total)) : '');
        setGiftCardLookupMessage(card ? '' : 'Gift card not found for this store.');
        setError(card ? '' : 'Gift card not found for this store.');
      }).catch((lookupError: unknown) => {
        if (cancelled) return;
        setGiftCardFound(null);
        setGiftCardLookupMessage(lookupError instanceof Error ? lookupError.message : 'Could not check the gift card.');
      }).finally(() => { if (!cancelled) setGiftCardLookupBusy(false); });
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [step, currentStore?.id, giftCardCodeInput, cart.total]);

  useEffect(() => {
    if (!isOpen) return;
    getCurrentStoreCustomers()
      .then(setCreditCustomers)
      .catch((loadError: unknown) => {
        setError(loadError instanceof Error ? loadError.message : 'Could not load registered customers.');
      });
  }, [isOpen]);

  useEffect(() => {
    if (!qrDraft) return;
    const interval = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((new Date(qrDraft.expiresAt).getTime() - Date.now()) / 1000));
      setQrSecondsLeft(remaining);
      if (remaining === 0) {
        void finishPendingQrPayment(qrDraft.transactionId, 'expired');
        broadcastCfdMessage({ type: 'PaymentFailed' });
        qrDraftRef.current = null;
        setQrDraft(null);
        setQrImage('');
        setQrPaymentUrl('');
        setError('This payment QR expired. Create a new QR to continue.');
      }
    }, 1000);
    return () => window.clearInterval(interval);
  }, [qrDraft]);

  useEffect(() => {
    if (!qrDraft || qrDraft.method !== 'paystack' || !qrPaymentUrl || !currentStore?.id) return;
    let active = true;
    let checking = false;
    const check = async () => {
      if (!active || checking || Date.now() >= new Date(qrDraft.expiresAt).getTime()) return;
      checking = true;
      try {
        const result = await verifyPosPaystackQr({
          storeId: currentStore.id,
          userId: currentUser?.id || '',
          reference: qrDraft.reference,
          amountPesewas: Math.round(cart.total * 100),
        });
        if (active && result.status === 'success' && !qrCompletionRef.current) {
          qrCompletionRef.current = true;
          const audit = {
            id: qrDraft.transactionId,
            qr_payment_reference: qrDraft.reference,
            qr_payment_method: 'paystack' as const,
            qr_expires_at: qrDraft.expiresAt,
          };
          void processSale('paystack', 0, cart.total, result.reference, '', '', '', undefined, 0, '', 0, audit)
            .finally(() => { qrCompletionRef.current = false; });
        }
      } catch {
        // Keep polling through temporary network or Paystack verification failures until the QR expires.
      } finally {
        checking = false;
      }
    };
    void check();
    const timer = window.setInterval(() => { void check(); }, 5000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [qrDraft, qrPaymentUrl, currentStore?.id, currentUser?.id, cart.total]);

  useEffect(() => {
    if (isOpen || !qrDraftRef.current) return;
    void finishPendingQrPayment(qrDraftRef.current.transactionId, 'cancelled');
    qrDraftRef.current = null;
    setQrDraft(null);
    setQrImage('');
    setQrPaymentUrl('');
    broadcastCfdMessage({ type: 'PaymentFailed' });
  }, [isOpen]);

  function buildReceiptData(result: SaleResult, method: PaymentMethod): PDFReceiptData {
    return {
      storeName: currentStore?.name || 'Store',
      storeAddress: currentStore?.address || '',
      supportNumber: currentStore?.support_number || '',
      storeLogoUrl: currentStore?.logo_url || '',
      vatEnabled: (currentStore?.vat_enabled ?? (Number(currentStore?.vat_rate) > 0 ? 1 : 0)) === 1,
      taxTin: currentStore?.tax_tin || '',
      currencyCode: currentStore?.currency_code || 'GHS',
      receiptNumber: result.receiptNumber,
      cashierName: currentUser?.name || '',
      dateTime: new Date().toLocaleString('en-GH'),
      items: result.items.map(i => ({
        name: i.promotion_label ? `${i.name} (${i.promotion_label})` : i.name,
        quantity: i.quantity,
        unit: i.measure_unit,
        unitPrice: i.unit_price,
        subtotal: i.subtotal,
        serial: i.serial_number || '',
      })),
      subtotal: result.subtotal,
      taxBreakdown: result.taxBreakdown,
      discount: result.discount,
      otherCharges: result.otherCharges || [],
      total: result.total,
      paymentMethod: method,
      cashAmount: result.cashAmount,
      giftCardAmount: result.giftCardAmount,
      paystackAmount: result.paystackAmount,
      manualPaymentAmount: result.manualPaymentAmount,
      walletAmount: result.walletAmount,
      paystackReference: result.paystackReference,
      paymentReference: result.paymentReference,
      customerName: result.customerName,
      outstandingBalance: method === 'credit' ? undefined : result.creditBalance,
      amountPaid: method === 'credit' ? 0 : result.total,
      balanceAfterPayment: result.customerBalance ?? result.creditBalance,
      promotionSummary: result.promotionSummary,
      loyaltyPointsEarned: result.loyaltyPointsEarned,
      loyaltyPointsRedeemed: result.loyaltyPointsRedeemed,
      loyaltyRedeemAmount: result.loyaltyRedeemAmount,
    };
  }

  function discountExceedsCap(kind: 'percentage' | 'fixed', value: number): boolean {
    if (kind === 'percentage') return value > discountCap;
    const capAmount = (cart.subtotal * discountCap) / 100;
    return value > capAmount + 0.001;
  }

  async function handleDiscountApply() {
    if (!canApplyDiscount) {
      setError('Discount is disabled for cashiers. Ask the store owner.');
      setStep('method');
      return;
    }
    setError('');
    const value = parseFloat(discountInput);
    if (isNaN(value) || value < 0) {
      setError(discountMode === 'percentage' ? 'Enter a valid discount percentage' : 'Enter a valid discount amount');
      return;
    }
    if (discountMode === 'percentage' && value > 100) {
      setError('Percentage cannot exceed 100%');
      return;
    }
    if (discountMode === 'fixed' && value > cart.subtotal) {
      setError('Fixed discount cannot exceed the subtotal');
      return;
    }

    if (discountExceedsCap(discountMode, value) && pinOnDiscount) {
      setPendingDiscountKind(discountMode);
      setPendingDiscountValue(value);
      // Do not write over-cap discount into the cart until PIN succeeds
      setStep('pin-verify');
      return;
    }

    if (discountExceedsCap(discountMode, value) && !isOwner) {
      setError(`Discount exceeds the store cap of ${discountCap}%. Owner PIN is required.`);
      return;
    }

    if (discountMode === 'percentage') cart.setDiscountPercent(value);
    else cart.setDiscountFixed(value);
    setStep('method');
  }

  function openChargesStep() {
    setChargeError('');
    setChargeCategoryId(null);
    setChargeAmount('');
    setChargeCustomLabel('');
    setStep('charges');
  }

  function handleChargeApply() {
    setChargeError('');
    if (!chargeCategoryId) {
      setChargeError('Select a charge category.');
      return;
    }
    const value = parseFloat(chargeAmount);
    if (isNaN(value) || value <= 0) {
      setChargeError('Enter a valid charge amount.');
      return;
    }
    cart.setOtherCharge(
      chargeCategoryId,
      value,
      chargeCategoryId === 'other' ? chargeCustomLabel : undefined
    );
    setStep('method');
  }

  async function handlePinVerify() {
    try {
      const isValid = await verifyOwnerPin(pinInput);
      if (isValid) {
        setPinError('');
        if (pendingDiscountKind === 'percentage') cart.setDiscountPercent(pendingDiscountValue);
        else cart.setDiscountFixed(pendingDiscountValue);
        setStep('method');
      } else {
        setPinError('Invalid owner PIN');
      }
    } catch (pinVerificationError: unknown) {
      setPinError(pinVerificationError instanceof Error ? pinVerificationError.message : 'Could not verify owner PIN.');
    } finally {
      setPinInput('');
    }
  }

  async function handlePinReject() {
    if (pendingDiscountKind === 'percentage') {
      cart.setDiscountPercent(discountCap);
    } else {
      cart.setDiscountFixed(Math.round(((cart.subtotal * discountCap) / 100) * 100) / 100);
    }
    setPendingDiscountValue(0);
    setStep('method');
  }

  async function processSale(
    method: PaymentMethod,
    cashAmt?: number, 
    paystackAmt?: number, 
    paystackRef?: string,
    paymentRef?: string,
    customerName?: string,
    customerPhone?: string,
    customerId?: string,
    walletAmt?: number,
    giftCardCode?: string,
    giftCardAmt?: number,
    qrAudit?: { id: string; qr_payment_reference: string; qr_payment_method: 'momo' | 'paystack' | 'bank'; qr_expires_at: string }
  ) {
    if (!currentUser) return;
    if (!canApplyDiscount && cart.discountAmount > 0) {
      cart.clearDiscount();
    }
    setStep('processing');
    broadcastCfdMessage({ type: 'PaymentStarted' });
    setError('');

    try {
      const result = await cart.completeSale(
        currentUser.id,
        currentUser.name,
        method,
        cashAmt,
        paystackAmt,
        paystackRef,
        paymentRef,
        customerId,
        walletAmt,
        giftCardCode,
        giftCardAmt,
        qrAudit
      );
      
      const completed: SaleResult = {
        transactionId: result.transactionId,
        receiptNumber: result.receiptNumber,
        items: result.items,
        subtotal: result.subtotal,
        taxTotal: result.taxTotal,
        taxBreakdown: result.taxBreakdown,
        giftCardAmount: result.giftCardAmount,
        discount: result.discount,
        otherCharges: result.otherCharges || [],
        otherChargesTotal: result.otherChargesTotal || 0,
        total: result.total,
        paymentMethod: method,
        cashAmount: cashAmt,
        paystackAmount: isManualPaymentMethod(method) ? 0 : paystackAmt,
        manualPaymentAmount: isManualPaymentMethod(method) ? result.total : 0,
        walletAmount: walletAmt,
        paystackReference: paystackRef,
        paymentReference: paymentRef || paystackRef,
        customerName: customerName || creditCustomers.find((customer) => customer.id === cart.loyaltyCustomerId)?.name,
        customerPhone,
        creditBalance: method === 'credit' ? result.total : 0,
        customerBalance: method === 'credit' ? result.customerBalance : undefined,
        promotionSummary: result.promotionSummary,
        loyaltyPointsEarned: result.loyaltyPointsEarned,
        loyaltyPointsRedeemed: result.loyaltyPointsRedeemed,
        loyaltyRedeemAmount: result.loyaltyRedeemAmount,
      };
      if (qrAudit) {
        qrDraftRef.current = null;
        setQrDraft(null);
        setQrImage('');
        setQrPaymentUrl('');
        setQrSecondsLeft(0);
      }
      setSaleResult(completed);
      let customerReceipt: CfdReceiptPayload | undefined;
      if ((currentStore?.digital_receipt_enabled ?? 1) === 1) {
        try {
          const generatedToken = await generateReceiptToken(
            result.transactionId,
            result.receiptNumber,
            currentStore?.receipt_token_ttl_hours ?? 720,
          );
          setReceiptToken(generatedToken);
          customerReceipt = {
            receiptNumber: generatedToken.receipt_number,
            token: generatedToken.token,
            qrPayload: generatedToken.qr_payload,
            expiresAt: generatedToken.expires_at,
          };
        } catch (receiptError: unknown) {
          setReceiptTokenError(receiptError instanceof Error ? receiptError.message : 'Digital receipt could not be created.');
        }
      }
      if (currentStore?.id && paystackRef && (paystackAmt || 0) > 0) {
        void routeGoodsPaymentToStoreMomo({
          storeId: currentStore.id,
          userId: currentUser.id,
          reference: paystackRef,
          amountGhs: paystackAmt || 0,
          description: `Goods ${result.receiptNumber}`,
        });
      }
      setSmsPhone(customerPhone || creditCustomers.find((customer) => customer.id === (customerId || cart.loyaltyCustomerId))?.phone || '');
      setSmsNote('');
      setStep('success');
      broadcastCfdMessage(customerReceipt
        ? { type: 'PaymentSuccess', payload: customerReceipt }
        : { type: 'PaymentSuccess' });
      if (currentStore?.id) {
        recordActivity({
          storeId: currentStore.id,
          storeName: currentStore.name,
          userId: currentUser.id,
          username: currentUser.name,
          role: currentUser.role,
          activityType: 'sale',
          summary: `Completed sale ${result.receiptNumber}`,
          details: method,
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      broadcastCfdMessage({ type: 'PaymentFailed' });
      setError(msg);
      setStep('method');
    }
  }

  async function tryPrintReceipt(
    result: SaleResult,
    method: PaymentMethod
  ) {
    if (!currentStore) return;
    setIsPrinting(true);
    setPrintError('');

    try {
      const receiptData: ReceiptData = buildReceiptData(result, method);
      const printResult = await printReceipt(receiptData);
      if (!printResult.success) {
        setPrintError(printResult.error || 'Print failed');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setPrintError(msg || 'Print failed');
    }

    setIsPrinting(false);
  }

  async function handlePrintReceipt() {
    if (!saleResult) return;
    await tryPrintReceipt(
      saleResult,
      saleResult.paymentMethod || 'cash'
    );
  }

  async function handleShareReceipt() {
    if (!saleResult) return;
    setIsSharing(true);
    
    try {
      const receiptData = buildReceiptData(
        saleResult,
        saleResult.paymentMethod || 'cash'
      );
      await shareReceipt(receiptData);
    } catch {
      // Sharing failed
    }
    
    setIsSharing(false);
  }

  async function handleSmsReceipt() {
    if (!currentStore || !saleResult || smsSendingRef.current) return;
    if (!smsPhone.trim()) {
      setSmsNote('Enter the customer phone number.');
      return;
    }
    smsSendingRef.current = true;
    setSmsSending(true);
    setSmsNote('');
    const receiptNumber = saleResult.receiptNumber;
    try {
      const row = await queueSms({
        storeId: currentStore.id,
        kind: 'receipt',
        recipient: smsPhone,
        message: receiptSmsText({
          storeName: currentStore.name,
          receiptNumber,
          lines: saleResult.items.map((item) => ({
            name: item.name,
            quantity: item.quantity,
            unit: item.measure_unit,
            subtotal: item.subtotal,
            serial: item.serial_number || '',
          })),
          total: saleResult.total,
          paymentMethod: getPaymentMethodLabel(saleResult.paymentMethod || 'cash'),
          currency: currentStore.currency_code || 'GHS',
        }),
      });
      if (row.status === 'sent') {
        onComplete(receiptNumber);
        return;
      }
      setSmsNote(row.status === 'failed'
        ? (row.error_message || 'Receipt SMS was not sent.')
        : 'This device is offline. The receipt SMS will send when it reconnects.');
    } catch (err) {
      setSmsNote(err instanceof Error ? err.message : 'Could not send the receipt SMS.');
    } finally {
      smsSendingRef.current = false;
      setSmsSending(false);
    }
  }

  function handleWhatsAppToCustomer() {
    if (!currentStore || !saleResult) return;
    const phone = parseGhanaPhone(smsPhone);
    if (!phone) {
      setSmsNote('Enter a Ghana mobile number for WhatsApp.');
      return;
    }
    const text = receiptSmsText({
      storeName: currentStore.name,
      receiptNumber: saleResult.receiptNumber,
      lines: saleResult.items.map((item) => ({
        name: item.name,
        quantity: item.quantity,
        unit: item.measure_unit,
        subtotal: item.subtotal,
        serial: item.serial_number || '',
      })),
      total: saleResult.total,
      paymentMethod: getPaymentMethodLabel(saleResult.paymentMethod || 'cash'),
      currency: currentStore.currency_code || 'GHS',
    });
    window.open(`https://wa.me/${phone.e164.replace('+', '')}?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
  }

  function handleWhatsAppReceipt() {
    if (!saleResult) return;
    const receiptData = buildReceiptData(
      saleResult,
      saleResult.paymentMethod || 'cash'
    );
    shareViaWhatsApp(receiptData, currentStore?.support_number);
  }

  function handleDownloadReceipt() {
    if (!saleResult) return;
    const receiptData = buildReceiptData(
      saleResult,
      saleResult.paymentMethod || 'cash'
    );
    downloadReceipt(receiptData);
  }

  function handleCashSale() {
    setCashAmount('');
    setError('');
    setStep('cash-input');
  }

  function handleManualPaymentConfirm() {
    const reference = manualReference.trim();
    if (!reference) {
      setError('Enter the payment reference number.');
      return;
    }
    if (reference.length > 100) {
      setError('Payment reference must be 100 characters or fewer.');
      return;
    }
    processSale(manualMethod, 0, cart.total, '', reference);
  }

  async function beginQrPayment() {
    if (!currentStore?.id || !currentUser) return;
    setError('');
    if (!isPaystackConfigured()) {
      setError('Paystack is not configured. Contact the store owner.');
      return;
    }
    if (customerEmail.trim() && !isValidPaystackEmail(customerEmail)) {
      setError('Enter a valid customer email or leave the email blank.');
      return;
    }
    setStep('qr-payment');
    const oldDraft = qrDraftRef.current;
    if (oldDraft) await finishPendingQrPayment(oldDraft.transactionId, 'cancelled');
    try {
      const draft = await createPendingQrPayment({
        storeId: currentStore.id,
        userId: currentUser.id,
        userName: currentUser.name,
        storeName: currentStore.name,
        total: cart.total,
        discount: cart.discountAmount,
        method: 'paystack',
        manualMethod,
        timeoutMinutes: Number(currentStore.qr_payment_timeout_minutes) || 15,
      });
      qrDraftRef.current = draft;
      qrCompletionRef.current = false;
      setQrDraft(draft);
      setQrPaymentUrl('');
      setQrSecondsLeft(Math.max(1, Math.ceil((new Date(draft.expiresAt).getTime() - Date.now()) / 1000)));
      const checkout = await initializePosPaystackQr({
        storeId: currentStore.id,
        userId: currentUser.id,
        reference: draft.reference,
        amountPesewas: Math.round(cart.total * 100),
        email: customerEmail.trim() || undefined,
      });
      setQrPaymentUrl(checkout.authorizationUrl);
      setQrImage(await QRCode.toDataURL(checkout.authorizationUrl, { width: 240, margin: 1, errorCorrectionLevel: 'M' }));
      broadcastCfdMessage({
        type: 'PaystackQrStarted',
        payload: {
          authorizationUrl: checkout.authorizationUrl,
          amount: cart.total,
          currency: currentStore.currency_code || 'GHS',
          reference: checkout.reference,
          expiresAt: draft.expiresAt,
        },
      });
    } catch (qrError: unknown) {
      const activeDraft = qrDraftRef.current;
      if (activeDraft) await finishPendingQrPayment(activeDraft.transactionId, 'cancelled');
      qrDraftRef.current = null;
      setQrDraft(null);
      setQrImage('');
      setQrPaymentUrl('');
      broadcastCfdMessage({ type: 'PaymentFailed' });
      setError(qrError instanceof Error ? qrError.message : 'Could not create the payment QR.');
    }
  }

  async function cancelQrPayment() {
    const draft = qrDraftRef.current;
    if (draft) await finishPendingQrPayment(draft.transactionId, 'cancelled');
    qrDraftRef.current = null;
    setQrDraft(null);
    setQrImage('');
    setQrPaymentUrl('');
    setQrSecondsLeft(0);
    qrCompletionRef.current = false;
    broadcastCfdMessage({ type: 'PaymentFailed' });
    setStep('method');
  }

  async function handleCreditSaleConfirm() {
    const customer = creditCustomers.find((item) => item.id === creditCustomerId && item.is_active === 1);
    if (!customer) {
      setError('Select a registered customer for this credit sale.');
      return;
    }
    const sales = await db.transactions.where('customer_id').equals(customer.id).toArray();
    const currentDebt = (Number(customer.opening_balance_remaining) || 0) + sales.reduce((sum, sale) => (
      sale.payment_method === 'credit' && isCountedSale(sale) ? sum + (Number(sale.credit_balance) || 0) : sum
    ), 0);
    const decision = evaluateCreditLimit({
      currentDebt,
      saleAmount: cart.total,
      creditLimit: customer.credit_limit,
      action: normalizeCreditLimitAction(currentStore?.credit_limit_action),
    });
    if (decision.blocked) {
      setError(decision.message);
      return;
    }
    if (decision.overLimit && error !== decision.message) {
      setError(`${decision.message} Tap Record Credit Sale again to continue.`);
      return;
    }
    await cart.setLoyaltySelection(customer.id, cart.pointsToRedeem);
    processSale('credit', 0, 0, '', '', customer.name, customer.phone, customer.id);
  }

  function handleWalletSaleConfirm() {
    const customer = creditCustomers.find((item) => item.id === walletCustomerId && item.is_active === 1);
    const wallet = Math.round((Number(walletUseAmount) || 0) * 100) / 100;
    const available = Math.round((Number(customer?.wallet_balance) || 0) * 100) / 100;
    if (!customer) {
      setError('Select a registered customer to use store credit.');
      return;
    }
    if (wallet <= 0 || wallet > available || wallet > cart.total) {
      setError('Enter a valid store-credit amount up to the customer balance and sale total.');
      return;
    }
    const cashDue = Math.round((cart.total - wallet) * 100) / 100;
    processSale(
      cashDue > 0 ? 'split' : 'wallet',
      cashDue,
      0,
      '',
      '',
      customer.name,
      customer.phone,
      customer.id,
      wallet
    );
  }

  async function handleGiftCardLookup() {
    if (!currentStore?.id) return;
    const card = await findGiftCard(currentStore.id, giftCardCodeInput);
    setGiftCardFound(card);
    setGiftCardRedeemAmount(card ? String(Math.min(card.balance, cart.total)) : '');
    setGiftCardLookupMessage(card ? '' : 'Gift card not found for this store.');
    setError(card ? '' : 'Gift card not found for this store.');
    if (card) setGiftCardRedeemAmount(String(Math.min(card.balance, cart.total)));
  }

  function handleGiftCardSaleConfirm() {
    if (!giftCardFound || !giftCardIsUsable(giftCardFound)) {
      setError(giftCardFound?.expires_at && new Date(giftCardFound.expires_at) <= new Date() ? 'This gift card has expired.' : 'Check an active gift card first.');
      return;
    }
    const amount = Math.round((Number(giftCardRedeemAmount) || 0) * 100) / 100;
    if (amount <= 0 || amount > giftCardFound.balance || amount > cart.total) {
      setError('Gift card amount must be within both the card balance and sale total.');
      return;
    }
    const cashDue = Math.round((cart.total - amount) * 100) / 100;
    if (cashDue > 0 && giftCardRemainderMethod === 'paystack') {
      if (!isPaystackConfigured()) {
        setError('Paystack is not configured for the remaining balance. Choose cash or contact the store owner.');
        return;
      }
      handlePaystackPayment(cashDue, generatePaystackReference(), 0, { code: giftCardFound.code, amount });
      return;
    }
    processSale('gift_card', cashDue, 0, '', '', '', '', undefined, 0, giftCardFound.code, amount);
  }

  function handleCashConfirm() {
    const received = Math.round((parseFloat(cashAmount) || 0) * 100) / 100;
    if (isNaN(received) || received < cart.total) {
      setError(`Cash received must be at least ${money(cart.total)}.`);
      return;
    }
    processSale('cash', cart.total, 0, '');
  }

  function handleSplitConfirm() {
    const cash = Math.round((parseFloat(cashAmount) || 0) * 100) / 100;
    if (isNaN(cash) || cash < 0 || cash >= cart.total) {
      setError('Enter a valid cash amount less than total');
      return;
    }
    const paystackAmt = Math.round((cart.total - cash) * 100) / 100;
    if (Math.abs(cash + paystackAmt - cart.total) > 0.009) {
      setError('Split amounts must equal the sale total');
      return;
    }
    const ref = generatePaystackReference();
    handlePaystackPayment(paystackAmt, ref, cash);
  }

  async function handlePaystackSale() {
    if (!isPaystackConfigured()) {
      setPaystackError('Paystack not configured. Add VITE_PAYSTACK_PUBLIC_KEY to environment variables.');
      return;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setPaystackError('No internet. Choose Cash for this sale, or close checkout and try Mobile Money again when reconnected.');
      return;
    }
    
    const ref = generatePaystackReference();
    handlePaystackPayment(cart.total, ref, 0);
  }

  async function handlePaystackPayment(amount: number, reference: string, cashPortion: number, giftCardPayment?: { code: string; amount: number }) {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setPaystackError('No internet. Choose Cash for this sale, or reconnect before using Mobile Money.');
      setStep('method');
      return;
    }
    const email = resolvePaystackEmail(customerEmail, reference);

    if (customerEmail.trim() && !isValidPaystackEmail(customerEmail)) {
      setPaystackError('Enter a valid customer email (e.g. customer@gmail.com) or leave blank.');
      setStep('method');
      return;
    }

    setStep('paystack');
    broadcastCfdMessage({ type: 'PaymentStarted' });
    setPaystackError('');

    try {
      await initializePaystack({
        email,
        amount: Math.round(amount * 100),
        reference,
        onSuccess: (ref) => {
          if (giftCardPayment) {
            processSale('split', cashPortion, amount, ref, '', '', '', undefined, 0, giftCardPayment.code, giftCardPayment.amount);
          } else if (cashPortion > 0) {
            processSale('split', cashPortion, amount, ref);
          } else {
            processSale('paystack', 0, amount, ref);
          }
        },
        onClose: () => {
          broadcastCfdMessage({ type: 'PaymentFailed' });
          setStep('method');
          setPaystackError('Payment was cancelled');
        },
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      broadcastCfdMessage({ type: 'PaymentFailed' });
      setPaystackError(msg);
      setStep('method');
    }
  }

  if (!isOpen) return null;

  return (
    <div className="sheet-backdrop animate-fade-in">
      <div className="sheet-panel animate-slide-up">
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100 sticky top-0 bg-white z-10">
          <h2 className="text-lg font-bold text-gray-900">
            {step === 'method' && 'Checkout'}
            {step === 'gift-card-input' && 'Gift Card Payment'}
            {step === 'discount' && 'Apply Discount'}
            {step === 'charges' && 'Add Other Charges'}
            {step === 'pin-verify' && 'Owner Authorization'}
            {step === 'cash-input' && 'Cash Payment'}
            {step === 'split-input' && 'Split Payment'}
            {step === 'manual-payment' && 'Record Manual Payment'}
            {step === 'qr-payment' && 'Pay by QR through Paystack'}
            {step === 'paystack' && 'Processing Payment...'}
            {step === 'processing' && 'Processing...'}
            {step === 'success' && 'Sale Complete!'}
          </h2>
          {step !== 'processing' && step !== 'paystack' && (
            <button onClick={onClose} className="p-2 rounded-full hover:bg-gray-100 touch-target">
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        <div className="p-5">
          {step !== 'success' && step !== 'processing' && step !== 'paystack' && (
            <div className="bg-gray-50 rounded-xl p-4 mb-5">
              <div className="space-y-2 mb-3 max-h-44 sm:max-h-56 overflow-y-auto">
                {cart.items.map((item) => (
                  <div key={item.id} className="flex items-start gap-2">
                    <ProductImage src={item.image_url} alt="" size="sm" />
                    <div className="flex-1 min-w-0">
                      <p className="pos-product-name text-xs font-medium leading-snug text-gray-800">{item.name}</p>
                      <p className="mt-1 text-[10px] text-gray-500">×{item.quantity}</p>
                    </div>
                    <p className="shrink-0 text-right text-xs font-semibold text-gray-800">{money(item.subtotal)}</p>
                  </div>
                ))}
              </div>
              <div className="flex justify-between text-sm text-gray-600 mb-1">
                <span>Subtotal ({cart.items.length} items)</span>
                <span>{money(cart.subtotal)}</span>
              </div>
              {cart.discountAmount > 0 && (
                <div className="flex justify-between text-sm text-red-500 mb-1">
                  <span>
                    Discount
                    {cart.discountKind === 'percentage'
                      ? ` (${cart.discountPercent}%)`
                      : cart.discountKind === 'fixed'
                        ? ' (fixed)'
                        : ''}
                  </span>
                  <span>-{money(cart.discountAmount)}</span>
                </div>
              )}
              {(cart.taxBreakdown || []).map((tax) => (
                <div key={tax.id} className="flex justify-between text-xs text-slate-600 mb-1">
                  <span>{tax.label} ({tax.rate}%)</span>
                  <span>{money(tax.amount)}{cart.taxConfig.inclusive ? ' included' : ''}</span>
                </div>
              ))}
              {cart.otherCharges.map((charge) => (
                <div key={charge.id} className="flex justify-between items-center text-sm text-gray-700 mb-1">
                  <span className="truncate pr-2">{charge.label}</span>
                  <span className="flex items-center gap-1 shrink-0">
                    {money(charge.amount)}
                    {step === 'method' && (
                      <button
                        type="button"
                        onClick={() => cart.removeOtherCharge(charge.id)}
                        className="p-1 rounded-md hover:bg-red-50 touch-target"
                        title={`Remove ${charge.label}`}
                      >
                        <Trash2 className="w-3.5 h-3.5 text-red-400" />
                      </button>
                    )}
                  </span>
                </div>
              ))}
              <div className="flex justify-between text-lg font-bold text-gray-900 pt-2 border-t border-gray-200 mt-2">
                <span>Grand Total</span>
                <span>{money(cart.total)}</span>
              </div>
            </div>
          )}

          {(error || paystackError) && (
            <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl mb-4 flex items-center gap-2 text-sm">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              {error || paystackError}
            </div>
          )}

          {step === 'method' && (
            <div className="space-y-3">
              <div className="rounded-xl border border-gray-200 bg-white p-3 space-y-2">
                <label className="block text-xs font-semibold text-gray-700">
                  Coupon code
                  <input
                    value={cart.couponCode}
                    onChange={(event) => { void cart.setCouponCode(event.target.value); }}
                    placeholder="Leave blank if the deal applies itself"
                    className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary"
                  />
                </label>
                {cart.promotionSummary && (
                  <p className="text-xs text-emerald-800">Applied: {cart.promotionSummary}</p>
                )}
                <label className="block text-xs font-semibold text-gray-700">
                  Customer for loyalty
                  <select
                    value={cart.loyaltyCustomerId}
                    onChange={(event) => { void cart.setLoyaltySelection(event.target.value, cart.pointsToRedeem); }}
                    className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary"
                  >
                    <option value="">No customer</option>
                    {creditCustomers.filter((customer) => customer.is_active === 1).map((customer) => (
                      <option key={customer.id} value={customer.id}>
                        {customer.name} · {Math.floor(Number(customer.loyalty_points_balance) || 0)} pts
                      </option>
                    ))}
                  </select>
                </label>
                {cart.loyaltyCustomerId && (
                  <label className="block text-xs font-semibold text-gray-700">
                    Points to redeem
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={cart.pointsToRedeem || ''}
                      onChange={(event) => { void cart.setLoyaltySelection(cart.loyaltyCustomerId, Number(event.target.value) || 0); }}
                      className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary"
                    />
                  </label>
                )}
              </div>
              {discountsEnabled && canApplyDiscount && (
                <button
                  type="button"
                  disabled={!canApplyDiscount}
                  onClick={() => {
                    if (!canApplyDiscount) return;
                    const mode = allowPercentage ? 'percentage' : 'fixed';
                    setDiscountMode(mode);
                    setDiscountInput(
                      mode === 'percentage'
                        ? String(cart.discountKind === 'percentage' ? cart.discountPercent || '' : '')
                        : String(cart.discountKind === 'fixed' ? cart.discountFixed || '' : '')
                    );
                    setStep('discount');
                  }}
                  className={`w-full flex items-center gap-3 p-4 rounded-xl border transition touch-target ${
                    canApplyDiscount
                      ? 'border-gray-200 hover:border-accent hover:bg-amber-50'
                      : 'border-gray-100 bg-gray-50 opacity-60 cursor-not-allowed'
                  }`}
                  aria-disabled={!canApplyDiscount}
                  title={
                    canApplyDiscount
                      ? 'Apply discount'
                      : 'Discount disabled for cashiers — contact the store owner'
                  }
                >
                  <div
                    className={`w-10 h-10 rounded-full flex items-center justify-center ${
                      canApplyDiscount ? 'bg-amber-100' : 'bg-gray-200'
                    }`}
                  >
                    <Percent className={`w-5 h-5 ${canApplyDiscount ? 'text-accent' : 'text-gray-400'}`} />
                  </div>
                  <div className="text-left flex-1">
                    <p className={`font-semibold ${canApplyDiscount ? 'text-gray-900' : 'text-gray-500'}`}>
                      Apply Discount
                    </p>
                    <p className="text-xs text-gray-500">
                      {!canApplyDiscount
                        ? 'Disabled — only the store owner can apply discounts'
                        : cart.discountAmount > 0
                          ? cart.discountKind === 'fixed'
                            ? `${money(cart.discountAmount)} off`
                            : `${cart.discountPercent}% applied`
                          : 'Percentage or fixed amount'}
                    </p>
                  </div>
                </button>
              )}

              <button
                type="button"
                onClick={openChargesStep}
                className="w-full flex items-center gap-3 p-4 rounded-xl border border-gray-200 hover:border-primary hover:bg-emerald-50 transition touch-target"
              >
                <div className="w-10 h-10 rounded-full bg-emerald-100 flex items-center justify-center">
                  <CirclePlus className="w-5 h-5 text-primary" />
                </div>
                <div className="text-left flex-1">
                  <p className="font-semibold text-gray-900">Add Other Charges</p>
                  <p className="text-xs text-gray-500">
                    {cart.otherCharges.length > 0
                      ? cart.otherCharges
                          .map((c) => `${c.label} ${money(c.amount)}`)
                          .join(' · ')
                      : 'Delivery, packing, service, or other'}
                  </p>
                </div>
              </button>

              <button
                onClick={handleCashSale}
                className="w-full flex items-center gap-3 p-4 rounded-xl border-2 border-primary bg-emerald-50 hover:bg-emerald-100 transition touch-target"
              >
                <div className="w-10 h-10 bg-primary rounded-full flex items-center justify-center">
                  <Banknote className="w-5 h-5 text-white" />
                </div>
                <div className="text-left flex-1">
                  <p className="font-semibold text-gray-900">Cash Payment</p>
                  <p className="text-xs text-gray-500">Enter cash received and calculate change</p>
                </div>
              </button>

              <button
                onClick={() => { setCashAmount(''); setStep('split-input'); }}
                className="w-full flex items-center gap-3 p-4 rounded-xl border border-gray-200 hover:border-primary hover:bg-emerald-50 transition touch-target"
              >
                <div className="w-10 h-10 bg-blue-100 rounded-full flex items-center justify-center">
                  <Split className="w-5 h-5 text-blue-600" />
                </div>
                <div className="text-left flex-1">
                  <p className="font-semibold text-gray-900">Split Payment</p>
                  <p className="text-xs text-gray-500">Part cash, part mobile money</p>
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setManualReference('');
                  setError('');
                  setStep('manual-payment');
                }}
                className="w-full flex items-center gap-3 p-4 rounded-xl border border-gray-200 hover:border-primary hover:bg-emerald-50 transition touch-target"
              >
                <div className="w-10 h-10 bg-violet-100 rounded-full flex items-center justify-center">
                  <CreditCard className="w-5 h-5 text-violet-600" />
                </div>
                <div className="text-left flex-1">
                  <p className="font-semibold text-gray-900">MoMo, Bank or Card Terminal</p>
                  <p className="text-xs text-gray-500">Record an offline payment with its reference</p>
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setCreditCustomerId('');
                  setError('');
                  setStep('credit-input');
                }}
                className="w-full flex items-center gap-3 p-4 rounded-xl border border-amber-200 hover:border-amber-500 hover:bg-amber-50 transition touch-target"
              >
                <div className="w-10 h-10 bg-amber-100 rounded-full flex items-center justify-center">
                  <CreditCard className="w-5 h-5 text-amber-700" />
                </div>
                <div className="text-left flex-1">
                  <p className="font-semibold text-gray-900">Credit Sale</p>
                  <p className="text-xs text-gray-500">Record the customer and collect payment later</p>
                </div>
              </button>

              {creditCustomers.some((customer) => customer.is_active === 1 && Number(customer.wallet_balance) > 0) && (
                <button
                  type="button"
                  onClick={() => {
                    setWalletCustomerId('');
                    setWalletUseAmount('');
                    setError('');
                    setStep('wallet-input');
                  }}
                  className="w-full flex items-center gap-3 p-4 rounded-xl border border-teal-200 hover:border-teal-500 hover:bg-teal-50 transition touch-target"
                >
                  <div className="w-10 h-10 bg-teal-100 rounded-full flex items-center justify-center">
                    <CreditCard className="w-5 h-5 text-teal-700" />
                  </div>
                  <div className="text-left flex-1">
                    <p className="font-semibold text-gray-900">Customer Store Credit</p>
                    <p className="text-xs text-gray-500">Use a customer wallet, with cash for any remaining amount</p>
                  </div>
                </button>
              )}

              <button type="button" onClick={() => { setGiftCardCodeInput(''); setGiftCardFound(null); setGiftCardRedeemAmount(''); setGiftCardRemainderMethod('cash'); setError(''); setStep('gift-card-input'); }} className="w-full flex items-center gap-3 p-4 rounded-xl border border-indigo-200 hover:border-indigo-500 hover:bg-indigo-50 transition touch-target">
                <div className="w-10 h-10 bg-indigo-100 rounded-full flex items-center justify-center"><Gift className="w-5 h-5 text-indigo-700" /></div>
                <div className="text-left flex-1"><p className="font-semibold text-gray-900">Gift Card</p><p className="text-xs text-gray-500">Use a gift card for all or part of this sale</p></div>
              </button>

              <details className="rounded-xl border border-gray-200 p-4">
                <summary className="text-sm font-medium text-gray-700 cursor-pointer">Customer email (optional)</summary>
                <div className="mt-2 space-y-2">
                  <input
                    type="email"
                    value={customerEmail}
                    onChange={e => setCustomerEmail(e.target.value)}
                    placeholder="customer@gmail.com"
                    className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary focus:border-primary outline-none"
                    autoComplete="email"
                  />
                  <p className="text-xs text-gray-500">
                    Required by Paystack for mobile money and card payments. Leave blank to use a default receipt email.
                  </p>
                </div>
              </details>

              <button
                onClick={handlePaystackSale}
                className="w-full flex items-center gap-3 p-4 rounded-xl border border-gray-200 hover:border-primary hover:bg-emerald-50 transition touch-target"
              >
                <div className="w-10 h-10 bg-green-100 rounded-full flex items-center justify-center">
                  <Smartphone className="w-5 h-5 text-green-600" />
                </div>
                <div className="text-left flex-1">
                  <p className="font-semibold text-gray-900">Mobile Money / Card</p>
                  <p className="text-xs text-gray-500">MTN, Vodafone, AirtelTigo, Card</p>
                </div>
              </button>

              <button
                type="button"
                onClick={() => void beginQrPayment()}
                disabled={!isPaystackConfigured()}
                className="w-full flex items-center gap-3 p-4 rounded-xl border-2 border-blue-200 bg-blue-50 hover:border-blue-400 hover:bg-blue-100 transition touch-target disabled:opacity-50"
              >
                <div className="w-10 h-10 bg-blue-700 rounded-full flex items-center justify-center">
                  <QrCode className="w-5 h-5 text-white" />
                </div>
                <div className="text-left flex-1">
                  <p className="font-semibold text-gray-900">Make payment through QR code</p>
                  <p className="text-xs text-gray-600">Scan to open secure Paystack checkout; payment records automatically</p>
                </div>
              </button>
              
              {!isPaystackConfigured() && (
                <p className="text-xs text-amber-600 text-center mt-2">
                  ⚠️ Paystack not configured. Add VITE_PAYSTACK_PUBLIC_KEY to enable.
                </p>
              )}
            </div>
          )}

          {step === 'charges' && (
            <div className="space-y-4">
              <p className="text-sm text-gray-600">
                Select a fee category, then enter the amount to add under the subtotal.
              </p>
              <div className="grid grid-cols-2 gap-2">
                {OTHER_CHARGE_CATEGORIES.map((cat) => {
                  const applied = cart.otherCharges.find((c) => c.id === cat.id);
                  const selected = chargeCategoryId === cat.id;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => {
                        setChargeCategoryId(cat.id);
                        setChargeError('');
                        setChargeAmount(applied ? String(applied.amount) : '');
                        setChargeCustomLabel(cat.id === 'other' ? applied?.label || '' : '');
                      }}
                      className={`p-3 rounded-xl border text-left touch-target ${
                        selected
                          ? 'border-primary bg-emerald-50'
                          : 'border-gray-200 bg-white hover:border-primary/60'
                      }`}
                    >
                      <p className="text-sm font-semibold text-gray-900">{cat.label}</p>
                      {applied && (
                        <p className="text-[11px] text-primary mt-0.5">
                          {money(applied.amount)} applied
                        </p>
                      )}
                    </button>
                  );
                })}
              </div>
              {chargeCategoryId === 'other' && (
                <input
                  value={chargeCustomLabel}
                  onChange={(e) => setChargeCustomLabel(e.target.value)}
                  placeholder="Custom charge name (optional)"
                  className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
                />
              )}
              <div>
                <label className="text-sm font-medium text-gray-700 mb-2 block">
                  Charge amount ({currencySymbol})
                </label>
                <input
                  type="number"
                  inputMode="decimal"
                  value={chargeAmount}
                  onChange={(e) => setChargeAmount(e.target.value)}
                  placeholder="0.00"
                  min="0"
                  step="0.01"
                  className="w-full px-4 py-3 border border-gray-300 rounded-xl text-lg font-semibold text-center focus:ring-2 focus:ring-primary outline-none"
                  autoFocus={Boolean(chargeCategoryId)}
                />
              </div>
              {chargeError && <p className="text-xs text-red-600">{chargeError}</p>}
              {chargeCategoryId && cart.otherCharges.some((c) => c.id === chargeCategoryId) && (
                <button
                  type="button"
                  onClick={() => {
                    cart.removeOtherCharge(chargeCategoryId);
                    setChargeAmount('');
                    setStep('method');
                  }}
                  className="w-full py-2.5 text-sm text-red-600 font-medium"
                >
                  Remove this charge
                </button>
              )}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setStep('method')}
                  className="flex-1 py-3 border border-gray-300 rounded-xl text-gray-700 font-medium touch-target"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleChargeApply}
                  className="flex-1 py-3 bg-primary text-white rounded-xl font-medium touch-target"
                >
                  Apply
                </button>
              </div>
            </div>
          )}

          {step === 'discount' && canApplyDiscount && (
            <div className="space-y-4">
              {allowPercentage && allowFixed && (
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => { setDiscountMode('percentage'); setDiscountInput(''); }}
                    className={`py-2.5 rounded-xl text-sm font-semibold touch-target ${
                      discountMode === 'percentage' ? 'bg-primary text-white' : 'bg-gray-100 text-gray-700'
                    }`}
                  >
                    Percentage
                  </button>
                  <button
                    type="button"
                    onClick={() => { setDiscountMode('fixed'); setDiscountInput(''); }}
                    className={`py-2.5 rounded-xl text-sm font-semibold touch-target ${
                      discountMode === 'fixed' ? 'bg-primary text-white' : 'bg-gray-100 text-gray-700'
                    }`}
                  >
                    Fixed amount
                  </button>
                </div>
              )}
              <div>
                <label className="text-sm font-medium text-gray-700 mb-2 block">
                  {discountMode === 'percentage' ? 'Discount Percentage (%)' : `Discount Amount (${currencySymbol})`}
                </label>
                <input
                  type="number"
                  value={discountInput}
                  onChange={e => setDiscountInput(e.target.value)}
                  placeholder="0"
                  className="w-full px-4 py-3 border border-gray-300 rounded-xl text-lg font-semibold text-center focus:ring-2 focus:ring-primary focus:border-primary outline-none"
                  min="0"
                  max={discountMode === 'percentage' ? 100 : undefined}
                  step={discountMode === 'fixed' ? '0.01' : '1'}
                  autoFocus
                />
                <p className="text-xs text-gray-500 mt-2">
                  Cap: {discountCap}% of subtotal
                  {discountMode === 'fixed' ? ` (${money(((cart.subtotal * discountCap) / 100))})` : ''}.
                  {pinOnDiscount ? ' Exceeding requires owner PIN.' : ''}
                </p>
              </div>
              {cart.discountAmount > 0 && (
                <button
                  type="button"
                  onClick={() => { cart.clearDiscount(); setDiscountInput(''); setStep('method'); }}
                  className="w-full py-2.5 text-sm text-red-600 font-medium"
                >
                  Remove discount
                </button>
              )}
              <div className="flex gap-3">
                <button
                  onClick={() => setStep('method')}
                  className="flex-1 py-3 border border-gray-300 rounded-xl text-gray-700 font-medium touch-target"
                >
                  Cancel
                </button>
                <button
                  onClick={handleDiscountApply}
                  className="flex-1 py-3 bg-primary text-white rounded-xl font-medium touch-target"
                >
                  Apply
                </button>
              </div>
            </div>
          )}

          {step === 'pin-verify' && (
            <div className="space-y-4" data-block-scanner="true">
              <div className="text-center">
                <Shield className="w-12 h-12 text-accent mx-auto mb-3" />
                <p className="text-sm text-gray-600">
                  {pendingDiscountKind === 'percentage'
                    ? `Discount of ${pendingDiscountValue}% exceeds the ${discountCap}% cap.`
                    : `Discount of ${money(pendingDiscountValue)} exceeds the ${discountCap}% cap (${money(((cart.subtotal * discountCap) / 100))}).`}
                  {' '}Enter owner PIN to authorize.
                </p>
              </div>
              <input
                type="password"
                inputMode="numeric"
                maxLength={4}
                value={pinInput}
                onChange={e => setPinInput(e.target.value.replace(/\D/g, ''))}
                placeholder="Owner PIN"
                className="w-full px-4 py-3 border border-gray-300 rounded-xl text-2xl font-semibold text-center tracking-[1em] focus:ring-2 focus:ring-primary outline-none"
                autoFocus
              />
              {pinError && <p className="text-red-500 text-sm text-center">{pinError}</p>}
              <div className="flex gap-3">
                <button
                  onClick={handlePinReject}
                  className="flex-1 py-3 border border-gray-300 rounded-xl text-gray-700 font-medium touch-target"
                >
                  Use Cap ({discountCap}%)
                </button>
                <button
                  onClick={handlePinVerify}
                  disabled={pinInput.length !== 4}
                  className="flex-1 py-3 bg-primary text-white rounded-xl font-medium touch-target disabled:opacity-50"
                >
                  Authorize
                </button>
              </div>
            </div>
          )}

          {step === 'split-input' && (
            <div className="space-y-4">
              <div>
                <label className="text-sm font-medium text-gray-700 mb-2 block">Cash Amount ({currencySymbol})</label>
                <input
                  type="number"
                  value={cashAmount}
                  onChange={e => setCashAmount(e.target.value)}
                  placeholder="0.00"
                  className="w-full px-4 py-3 border border-gray-300 rounded-xl text-lg font-semibold text-center focus:ring-2 focus:ring-primary outline-none"
                  min="0"
                  step="0.01"
                  autoFocus
                />
              </div>
              <div className="bg-blue-50 rounded-xl p-4 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-gray-600">Cash</span>
                  <span className="font-medium">{money((parseFloat(cashAmount) || 0))}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-gray-600">Mobile Money</span>
                  <span className="font-medium">
                    {money(Math.max(0, cart.total - (parseFloat(cashAmount) || 0)))}
                  </span>
                </div>
              </div>
              <div className="flex gap-3">
                <button
                  onClick={() => setStep('method')}
                  className="flex-1 py-3 border border-gray-300 rounded-xl text-gray-700 font-medium touch-target"
                >
                  Back
                </button>
                <button
                  onClick={handleSplitConfirm}
                  disabled={!cashAmount || parseFloat(cashAmount) <= 0 || parseFloat(cashAmount) >= cart.total}
                  className="flex-1 py-3 bg-primary text-white rounded-xl font-medium touch-target disabled:opacity-50"
                >
                  Continue to Pay
                </button>
              </div>
            </div>
          )}

          {step === 'manual-payment' && (
            <div className="space-y-4">
              <div className="rounded-xl bg-violet-50 border border-violet-100 p-4 text-center">
                <p className="text-sm text-gray-600">Amount received</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">{money(cart.total)}</p>
                <p className="text-xs text-gray-500 mt-1">This records the payment only; no provider is contacted.</p>
              </div>
              <div>
                <label htmlFor="manual-payment-method" className="text-sm font-medium text-gray-700 mb-2 block">
                  Payment method
                </label>
                <select
                  id="manual-payment-method"
                  value={manualMethod}
                  disabled={Boolean(qrDraft)}
                  onChange={(event) => {
                    const selected = MANUAL_PAYMENT_METHODS.find((method) => method.value === event.target.value);
                    if (selected) setManualMethod(selected.value);
                  }}
                  className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
                >
                  {MANUAL_PAYMENT_METHODS.map((method) => (
                    <option key={method.value} value={method.value}>{method.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="manual-payment-reference" className="text-sm font-medium text-gray-700 mb-2 block">
                  Payment reference number
                </label>
                <input
                  id="manual-payment-reference"
                  value={manualReference}
                  onChange={(event) => {
                    setManualReference(event.target.value);
                    setError('');
                  }}
                  placeholder="Enter the transaction/reference number"
                  maxLength={100}
                  autoComplete="off"
                  className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
                  autoFocus
                />
              </div>
              {error && <p className="text-sm text-red-600 text-center">{error}</p>}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => { setError(''); setStep('method'); }}
                  className="flex-1 py-3 border border-gray-300 rounded-xl text-gray-700 font-medium touch-target"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={handleManualPaymentConfirm}
                  disabled={!manualReference.trim()}
                  className="flex-1 py-3 bg-primary text-white rounded-xl font-medium touch-target disabled:opacity-50"
                >
                  Complete Sale
                </button>
              </div>
            </div>
          )}

          {step === 'qr-payment' && (
            <div className="space-y-4 text-center">
              <div className="rounded-xl border border-blue-100 bg-blue-50 p-4">
                <p className="text-sm text-blue-800">Scan this code to open Paystack checkout</p>
                <p className="mt-1 text-2xl font-bold text-blue-950">{money(cart.total)}</p>
              </div>
              {qrImage ? <img src={qrImage} alt="Paystack checkout QR code" className="mx-auto h-56 w-56 rounded-xl border border-gray-100 bg-white p-2 shadow-sm" /> : <div className="mx-auto flex h-56 w-56 items-center justify-center rounded-xl bg-gray-50"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>}
              {qrDraft && <>
                <p className="break-all font-mono text-xs text-gray-600">Reference: {qrDraft.reference}</p>
                <p className="text-xs text-gray-500">Waiting for Paystack confirmation · expires in {Math.floor(qrSecondsLeft / 60)}:{String(qrSecondsLeft % 60).padStart(2, '0')}</p>
              </>}
              {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
              <button type="button" onClick={() => void cancelQrPayment()} className="w-full rounded-xl border border-gray-300 py-3 font-medium text-gray-700">Cancel QR payment</button>
            </div>
          )}

          {step === 'gift-card-input' && (
            <div className="space-y-4">
              <div className="rounded-xl border border-indigo-100 bg-indigo-50 p-4 text-center">
                <p className="text-sm text-indigo-800">Sale total</p>
                <p className="mt-1 text-2xl font-bold text-gray-900">{money(cart.total)}</p>
              </div>
              <label className="block text-sm font-semibold text-gray-700">Gift card code
                <div className="mt-1 flex gap-2">
                  <input value={giftCardCodeInput} onChange={(event) => { const value = normalizeGiftCardCode(event.target.value); setGiftCardCodeInput(value); setGiftCardFound(null); setGiftCardRedeemAmount(''); setError(''); setGiftCardLookupMessage(''); }} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void handleGiftCardLookup(); } }} placeholder="ADIXXXXXXXXXXXXXXXX" autoComplete="off" className="min-w-0 flex-1 rounded-xl border border-gray-300 px-3 py-3 font-mono text-sm uppercase" />
                  <button type="button" onClick={() => void handleGiftCardLookup()} disabled={!giftCardCodeInput || giftCardLookupBusy} className="rounded-xl bg-indigo-700 px-4 text-white disabled:opacity-50">{giftCardLookupBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}</button>
                </div>
              </label>
              {giftCardLookupMessage && <p role="status" className="text-sm text-indigo-800">{giftCardLookupMessage}</p>}
              {giftCardFound && <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4">
                <p className="text-sm font-semibold text-emerald-900">Balance: {money(giftCardFound.balance)} · {giftCardIsUsable(giftCardFound) ? 'Active' : 'Not usable'}</p>
                {giftCardFound.expires_at && <p className="mt-1 text-xs text-emerald-800">Expires {new Date(giftCardFound.expires_at).toLocaleDateString()}</p>}
                {giftCardIsUsable(giftCardFound) && <label className="mt-3 block text-xs font-semibold text-gray-700">Amount to redeem
                  <input type="number" inputMode="decimal" min="0.01" max={Math.min(giftCardFound.balance, cart.total)} step="0.01" value={giftCardRedeemAmount} onChange={(event) => setGiftCardRedeemAmount(event.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-3 text-sm" />
                </label>}
                {giftCardIsUsable(giftCardFound) && <>
                  <p className="mt-2 text-xs text-gray-600">Remaining balance: {money(Math.max(0, cart.total - (Number(giftCardRedeemAmount) || 0)))}</p>
                  {Number(giftCardRedeemAmount) > 0 && Number(giftCardRedeemAmount) < cart.total && <label className="mt-2 block text-xs font-semibold text-gray-700">Pay remaining amount by<select value={giftCardRemainderMethod} onChange={(event) => setGiftCardRemainderMethod(event.target.value as 'cash' | 'paystack')} className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5 text-sm"><option value="cash">Cash</option><option value="paystack" disabled={!isPaystackConfigured()}>Mobile Money / card{isPaystackConfigured() ? '' : ' (not configured)'}</option></select></label>}
                </>}
              </div>}
              {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
              <div className="flex gap-3"><button type="button" onClick={() => { setError(''); setStep('method'); }} className="flex-1 rounded-xl border border-gray-300 py-3 font-medium text-gray-700">Back</button><button type="button" onClick={handleGiftCardSaleConfirm} disabled={!giftCardFound || !giftCardRedeemAmount} className="flex-1 rounded-xl bg-primary py-3 font-semibold text-white disabled:opacity-50">Apply gift card</button></div>
            </div>
          )}

          {step === 'credit-input' && (
            <div className="space-y-4">
              <div className="rounded-xl bg-amber-50 border border-amber-100 p-4 text-center">
                <p className="text-sm text-gray-600">Amount due from customer</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">{money(cart.total)}</p>
              </div>
              <div>
                <label htmlFor="credit-customer" className="text-sm font-medium text-gray-700 mb-2 block">
                  Registered customer *
                </label>
                <input
                  type="text"
                  value={customerSearchQuery}
                  onChange={(e) => setCustomerSearchQuery(e.target.value)}
                  placeholder="Search customers by name, phone, or address…"
                  className="w-full px-4 py-2 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none mb-2"
                />
                <select
                  id="credit-customer"
                  value={creditCustomerId}
                  onChange={(event) => { const id = event.target.value; setCreditCustomerId(id); cart.setTaxExempt(creditCustomers.find((item) => item.id === id)?.tax_exempt === 1); setError(''); }}
                  className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
                  autoFocus
                >
                  <option value="">Select a customer</option>
                  {creditCustomers
                    .filter((customer) => customer.is_active === 1)
                    .filter((customer) => {
                      const q = customerSearchQuery.toLowerCase().trim();
                      if (!q) return true;
                      const address = formatCustomerAddress(customer.address).toLowerCase();
                      return (
                        customer.name.toLowerCase().includes(q) ||
                        customer.phone.toLowerCase().includes(q) ||
                        address.includes(q)
                      );
                    })
                    .map((customer) => (
                      <option key={customer.id} value={customer.id}>
                        {customer.name}{customer.phone ? ` · ${customer.phone}` : ''}
                        {customer.address ? ` · ${formatCustomerAddress(customer.address)}` : ''}
                      </option>
                    ))}
                </select>
                {creditCustomers.filter((customer) => customer.is_active === 1).length === 0 && (
                  <p className="mt-2 text-xs text-amber-800">No active customers are registered. Ask the store owner to add the customer in the Customers book before selling on credit.</p>
                )}
              </div>
              {error && <p className="text-sm text-red-600 text-center">{error}</p>}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => { setError(''); setStep('method'); }}
                  className="flex-1 py-3 border border-gray-300 rounded-xl text-gray-700 font-medium touch-target"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={handleCreditSaleConfirm}
                  disabled={!creditCustomerId}
                  className="flex-1 py-3 bg-primary text-white rounded-xl font-medium touch-target disabled:opacity-50"
                >
                  Record Credit Sale
                </button>
              </div>
            </div>
          )}

          {step === 'wallet-input' && (
            <div className="space-y-4">
              <div className="rounded-xl bg-teal-50 border border-teal-100 p-4 text-center">
                <p className="text-sm text-gray-600">Sale total</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">{money(cart.total)}</p>
              </div>
              <label className="block text-sm font-medium text-gray-700">
                Customer wallet *
                <input
                  type="text"
                  value={customerSearchQuery}
                  onChange={(e) => setCustomerSearchQuery(e.target.value)}
                  placeholder="Search customers by name, phone, or address…"
                  className="w-full px-4 py-2 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none mb-2"
                />
                <select
                  value={walletCustomerId}
                  onChange={(event) => {
                    const id = event.target.value;
                    const customer = creditCustomers.find((item) => item.id === id);
                    setWalletCustomerId(id);
                    cart.setTaxExempt(customer?.tax_exempt === 1);
                    setWalletUseAmount(
                      customer
                        ? Math.min(Number(customer.wallet_balance) || 0, cart.total).toFixed(2)
                        : ''
                    );
                    setError('');
                  }}
                  className="mt-1 w-full rounded-xl border border-gray-300 px-4 py-3 text-sm"
                >
                  <option value="">Select customer</option>
                  {creditCustomers
                    .filter((customer) => customer.is_active === 1 && Number(customer.wallet_balance) > 0)
                    .filter((customer) => {
                      const q = customerSearchQuery.toLowerCase().trim();
                      if (!q) return true;
                      const address = formatCustomerAddress(customer.address).toLowerCase();
                      return (
                        customer.name.toLowerCase().includes(q) ||
                        customer.phone.toLowerCase().includes(q) ||
                        address.includes(q)
                      );
                    })
                    .map((customer) => (
                      <option key={customer.id} value={customer.id}>
                        {customer.name} · wallet {money(customer.wallet_balance || 0)}
                        {customer.address ? ` · ${formatCustomerAddress(customer.address)}` : ''}
                      </option>
                    ))}
                </select>
              </label>
              <label className="block text-sm font-medium text-gray-700">
                Store credit to use ({currencySymbol})
                <input
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  max={Math.min(
                    Number(creditCustomers.find((item) => item.id === walletCustomerId)?.wallet_balance) || 0,
                    cart.total
                  )}
                  step="0.01"
                  value={walletUseAmount}
                  onChange={(event) => setWalletUseAmount(event.target.value)}
                  className="mt-1 w-full rounded-xl border border-gray-300 px-4 py-3"
                  disabled={!walletCustomerId}
                />
              </label>
              <div className="rounded-xl bg-gray-50 p-4 text-sm">
                <div className="flex justify-between">
                  <span>Wallet credit used</span>
                  <strong>{money(Number(walletUseAmount) || 0)}</strong>
                </div>
                <div className="mt-2 flex justify-between">
                  <span>Cash due</span>
                  <strong>{money(Math.max(0, cart.total - (Number(walletUseAmount) || 0)))}</strong>
                </div>
              </div>
              {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => { setError(''); setStep('method'); }}
                  className="flex-1 rounded-xl border border-gray-300 py-3 font-medium text-gray-700"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={handleWalletSaleConfirm}
                  disabled={!walletCustomerId || !walletUseAmount}
                  className="flex-1 rounded-xl bg-primary py-3 font-medium text-white disabled:opacity-50"
                >
                  Complete Sale
                </button>
              </div>
            </div>
          )}

          {step === 'cash-input' && (
            <div className="space-y-4">
              <div className="rounded-xl bg-emerald-50 border border-emerald-100 p-4 text-center">
                <p className="text-sm text-gray-600">Amount due</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">{money(cart.total)}</p>
              </div>
              <div>
                <label className="text-sm font-medium text-gray-700 mb-2 block">
                  Cash received ({currencySymbol})
                </label>
                <input
                  type="number"
                  inputMode="decimal"
                  value={cashAmount}
                  onChange={e => {
                    setCashAmount(e.target.value);
                    setError('');
                  }}
                  placeholder="0.00"
                  min={cart.total}
                  step="0.01"
                  className="w-full px-4 py-3 border border-gray-300 rounded-xl text-xl font-semibold text-center focus:ring-2 focus:ring-primary outline-none"
                  autoFocus
                />
              </div>
              <div className="rounded-xl bg-blue-50 p-4 flex items-center justify-between">
                <span className="text-sm text-gray-600">Change</span>
                <span className="text-xl font-bold text-blue-700">
                  {money(Math.max(0, (parseFloat(cashAmount) || 0) - cart.total))}
                </span>
              </div>
              {error && <p className="text-sm text-red-600 text-center">{error}</p>}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => { setError(''); setStep('method'); }}
                  className="flex-1 py-3 border border-gray-300 rounded-xl text-gray-700 font-medium touch-target"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={handleCashConfirm}
                  disabled={!cashAmount || parseFloat(cashAmount) < cart.total}
                  className="flex-1 py-3 bg-primary text-white rounded-xl font-medium touch-target disabled:opacity-50"
                >
                  Complete Sale
                </button>
              </div>
            </div>
          )}

          {step === 'paystack' && (
            <div className="flex flex-col items-center py-10">
              <Loader2 className="w-12 h-12 text-primary animate-spin mb-4" />
              <p className="text-gray-700 font-medium">Opening payment...</p>
              <p className="text-gray-500 text-sm mt-1">Complete payment in the popup</p>
              <button
                onClick={() => setStep('method')}
                className="mt-6 px-6 py-2 border border-gray-300 rounded-lg text-sm text-gray-600"
              >
                Cancel
              </button>
            </div>
          )}

          {step === 'processing' && (
            <div className="flex flex-col items-center py-10">
              <Loader2 className="w-12 h-12 text-primary animate-spin mb-4" />
              <p className="text-gray-700 font-medium">Processing sale...</p>
              <p className="text-gray-500 text-sm">Please wait</p>
            </div>
          )}

          {step === 'success' && saleResult && (
            <div className="flex flex-col items-center py-4">
              <div className="w-20 h-20 bg-green-100 rounded-full flex items-center justify-center mb-4">
                <CheckCircle2 className="w-10 h-10 text-green-600" />
              </div>
              <h3 className="text-xl font-bold text-gray-900 mb-1">Sale Complete!</h3>
              <p className="text-primary font-mono font-bold text-lg mb-1">{saleResult.receiptNumber}</p>
              <p className="text-2xl font-bold text-gray-900 mb-4">{money(saleResult.total)}</p>
              {saleResult.paymentMethod === 'credit' && (
                <p className="w-full rounded-xl bg-amber-50 px-3 py-2 mb-3 text-center text-sm text-amber-900">
                  Credit for {saleResult.customerName}; account balance {money(saleResult.customerBalance ?? saleResult.creditBalance ?? 0)}
                </p>
              )}

              {receiptToken && <ReceiptQRDisplay token={receiptToken} onDone={() => onComplete(saleResult.receiptNumber)} />}
              {receiptTokenError && <p role="status" className="mb-3 w-full rounded-lg bg-amber-50 p-2 text-center text-xs text-amber-900">{receiptTokenError}</p>}

              {isPrinting && (
                <div className="flex items-center gap-2 text-gray-500 text-sm mb-4">
                  <Printer className="w-4 h-4 animate-pulse" />
                  <span>Printing receipt...</span>
                </div>
              )}

              <div className="w-full grid grid-cols-4 gap-2 mb-2">
                <button
                  onClick={handlePrintReceipt}
                  disabled={isPrinting}
                  className="flex items-center justify-center gap-1 py-3 bg-emerald-50 text-emerald-700 rounded-xl font-medium text-xs disabled:opacity-50"
                >
                  {isPrinting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
                  Print
                </button>
                <button
                  onClick={handleShareReceipt}
                  disabled={isSharing}
                  className="flex items-center justify-center gap-1 py-3 bg-blue-50 text-blue-700 rounded-xl font-medium text-xs disabled:opacity-50"
                >
                  {isSharing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Share2 className="w-4 h-4" />}
                  Share
                </button>
                <button
                  onClick={handleWhatsAppReceipt}
                  className="flex items-center justify-center gap-1 py-3 bg-green-50 text-green-700 rounded-xl font-medium text-xs"
                >
                  <MessageCircle className="w-4 h-4" />
                  WhatsApp
                </button>
                <button
                  onClick={handleDownloadReceipt}
                  className="flex items-center justify-center gap-1 py-3 bg-gray-100 text-gray-700 rounded-xl font-medium text-xs"
                >
                  <Download className="w-4 h-4" />
                  PDF
                </button>
              </div>

              <div className="mb-3 w-full space-y-2 rounded-xl border border-gray-200 bg-white p-3">
                <label className="block text-xs font-semibold text-gray-700">
                  SMS receipt
                  <input
                    value={smsPhone}
                    onChange={(event) => setSmsPhone(event.target.value)}
                    placeholder="Customer phone"
                    inputMode="tel"
                    className="mt-1 w-full rounded-xl border border-gray-300 px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary"
                  />
                </label>
                <button
                  type="button"
                  onClick={() => void handleSmsReceipt()}
                  disabled={smsSending}
                  className="flex w-full items-center justify-center gap-1 rounded-xl bg-emerald-700 py-2.5 text-xs font-semibold text-white disabled:opacity-50"
                >
                  <MessageCircle className="h-4 w-4" />
                  {smsSending ? 'Sending SMS…' : 'Send SMS'}
                </button>
                <button
                  type="button"
                  onClick={handleWhatsAppToCustomer}
                  className="flex w-full items-center justify-center gap-1 rounded-xl border border-gray-300 bg-white py-2.5 text-xs font-semibold text-gray-800"
                >
                  <MessageCircle className="h-4 w-4" />
                  WhatsApp
                </button>
                {smsNote && <p className="text-center text-[11px] text-gray-600">{smsNote}</p>}
              </div>

              {printError && (
                <div className="mb-3 text-center">
                  <p className="text-red-700 text-[11px] px-1">{printError}</p>
                  {!getBluetoothHardwareStatus().printerConnected && onConnectPrinter && (
                    <button type="button" onClick={onConnectPrinter} className="mt-2 rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-white">Connect printer</button>
                  )}
                </div>
              )}

              <button
                onClick={() => onComplete(saleResult.receiptNumber)}
                className="w-full py-4 bg-primary text-white rounded-xl font-bold touch-target text-lg mt-2"
              >
                New Sale
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
