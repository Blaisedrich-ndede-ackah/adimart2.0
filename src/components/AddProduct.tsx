import { useState, useRef, useCallback, useEffect } from 'react';
import { X, Camera, Save, AlertTriangle, StopCircle, ScanBarcode, Bluetooth, ImagePlus, Trash2, Plus } from 'lucide-react';
import type { BrowserMultiFormatReader } from '@zxing/library';
import { db, generateId, LocalProduct, getCurrentStoreId } from '@/lib/dexie';
import { setProductStockLevel } from '@/lib/warehouse';
import { triggerPushSync } from '@/lib/sync';
import { useBluetoothBarcodeInput } from '@/hooks/useBluetoothBarcodeInput';
import { playScanBeep } from '@/lib/scanBeep';
import { getBluetoothHardwareStatus } from '@/lib/bluetoothPeripherals';
import { fileToProductImageDataUrl } from '@/lib/productImage';
import ProductImage from '@/components/ProductImage';
import {
  parseTiers,
  serializeTiers,
  type WholesaleMode,
  type WholesaleTier,
} from '@/lib/bulkPricing';
import { toMoneyAmount, vatInclusivePrice } from '@/lib/money';
import { getStoreCurrency } from '@/lib/currency';
import { useAuthStore } from '@/store/useAuthStore';
import { queuePriceChange } from '@/lib/priceChangeQueue';
import { recordActivity } from '@/lib/activityLog';
import { MEASURE_UNITS, productAllowsDecimal, roundStockQtyAllowZero } from '@/lib/measure';
import ProductVariantsEditor from '@/components/ProductVariantsEditor';

interface AddProductProps {
  isOpen: boolean;
  onClose: () => void;
  onSaved: () => void;
  editProduct?: LocalProduct | null;
  categories: string[];
  /** Prefill barcode from handheld scanner (inventory logging) */
  initialBarcode?: string | null;
}

const WHOLESALE_MODES: { value: WholesaleMode; label: string }[] = [
  { value: 'none', label: 'None (retail only)' },
  { value: 'pack', label: 'Pack price' },
  { value: 'unit_discount', label: 'Unit discount' },
  { value: 'tiers', label: 'Quantity tiers' },
];

export default function AddProduct({ isOpen, onClose, onSaved, editProduct, initialBarcode, categories }: AddProductProps) {
  const currencySymbol = getStoreCurrency(useAuthStore((s) => s.currentStore?.currency_code)).symbol;
  const vatRate = useAuthStore((s) =>
    (s.currentStore?.vat_enabled ?? (Number(s.currentStore?.vat_rate) > 0 ? 1 : 0)) === 1
      ? Number(s.currentStore?.vat_rate) || 0
      : 0
  );
  const defaultLeadTime = Number(useAuthStore((s) => s.currentStore?.default_lead_time_days) || 7);
  const currentUser = useAuthStore((s) => s.currentUser);
  const currentUserId = currentUser?.id;
  const [name, setName] = useState('');
  const [category, setCategory] = useState('Food');
  const [barcode, setBarcode] = useState('');
  const [costPrice, setCostPrice] = useState('');
  const [sellingPrice, setSellingPrice] = useState('');
  const [sellingPriceTouched, setSellingPriceTouched] = useState(false);
  const [stockLevel, setStockLevel] = useState('');
  const [reorderLevel, setReorderLevel] = useState('0');
  const [leadTimeDays, setLeadTimeDays] = useState('7');
  const [skuType, setSkuType] = useState('unit');
  const [packSize, setPackSize] = useState('1');
  const [trackExpiry, setTrackExpiry] = useState(false);
  const [sellOnline, setSellOnline] = useState(false);
  const [wholesaleMode, setWholesaleMode] = useState<WholesaleMode>('none');
  const [wholesalePackPrice, setWholesalePackPrice] = useState('');
  const [wholesaleUnitPrice, setWholesaleUnitPrice] = useState('');
  const [tiers, setTiers] = useState<WholesaleTier[]>([{ min_qty: 10, unit_price: 0 }]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [showCameraScanner, setShowCameraScanner] = useState(false);
  const [scannerReady, setScannerReady] = useState(false);
  const [scanPulse, setScanPulse] = useState(false);
  const [hardwareHint, setHardwareHint] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [unit, setUnit] = useState('pcs');
  const [allowDecimal, setAllowDecimal] = useState(false);
  const [taxCategory, setTaxCategory] = useState<NonNullable<LocalProduct['tax_category']>>('taxable');
  const [taxRateOverride, setTaxRateOverride] = useState('');
  const [seoSlug, setSeoSlug] = useState('');
  const [seoTitle, setSeoTitle] = useState('');
  const [seoDescription, setSeoDescription] = useState('');
  const [isRentable, setIsRentable] = useState(false);
  const [rentalRateDaily, setRentalRateDaily] = useState('');
  const [rentalRateWeekly, setRentalRateWeekly] = useState('');
  const [rentalRateMonthly, setRentalRateMonthly] = useState('');
  const [rentalDeposit, setRentalDeposit] = useState('');
  const [imageBusy, setImageBusy] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const readerRef = useRef<BrowserMultiFormatReader | null>(null);
  const barcodeInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const cameraImageInputRef = useRef<HTMLInputElement>(null);

  const stopCameraScanner = useCallback(() => {
    if (readerRef.current) {
      readerRef.current.reset();
      readerRef.current = null;
    }
    setShowCameraScanner(false);
    setScannerReady(false);
  }, []);

  useEffect(() => {
    if (isOpen) {
      const hw = getBluetoothHardwareStatus();
      if (hw.scannerConnected) {
        setHardwareHint(`BLE scanner ready: ${hw.scannerName}`);
      } else if (hw.hidScannerEnabled) {
        setHardwareHint('Point your handheld scanner at a barcode — no camera needed');
      } else {
        setHardwareHint('Enable HID Scanner Input in Settings → Bluetooth Hardware');
      }

      if (editProduct) {
        setName(editProduct.name);
        setCategory(editProduct.category);
        setBarcode(editProduct.barcode);
        setCostPrice(editProduct.cost_price.toString());
        setSellingPrice(editProduct.selling_price.toString());
        setSellingPriceTouched(false);
        setStockLevel(editProduct.stock_level.toString());
        setReorderLevel(String(editProduct.reorder_level ?? 0));
        setLeadTimeDays(String(editProduct.lead_time_days ?? defaultLeadTime));
        setSkuType(editProduct.sku_type);
        setImageUrl(editProduct.image_url || '');
        setPackSize(String(editProduct.pack_size ?? 1));
        setTrackExpiry((editProduct.track_expiry ?? 0) === 1);
        setSellOnline((editProduct.sell_online ?? 0) === 1);
        setUnit(editProduct.unit || 'pcs');
        setAllowDecimal(productAllowsDecimal(editProduct));
        setTaxCategory(editProduct.tax_category || 'taxable');
        setTaxRateOverride(editProduct.tax_rate_override == null ? '' : String(editProduct.tax_rate_override));
        setSeoSlug(editProduct.seo_slug || '');
        setSeoTitle(editProduct.seo_meta_title || '');
        setSeoDescription(editProduct.seo_meta_description || '');
        setIsRentable(editProduct.is_rentable === 1);
        setRentalRateDaily(String(editProduct.rental_rate_daily || ''));
        setRentalRateWeekly(String(editProduct.rental_rate_weekly || ''));
        setRentalRateMonthly(String(editProduct.rental_rate_monthly || ''));
        setRentalDeposit(String(editProduct.deposit_amount || ''));
        const mode = (editProduct.wholesale_mode || 'none') as WholesaleMode;
        setWholesaleMode(
          mode === 'pack' || mode === 'unit_discount' || mode === 'tiers' ? mode : 'none'
        );
        setWholesalePackPrice(
          editProduct.wholesale_pack_price != null ? String(editProduct.wholesale_pack_price) : ''
        );
        setWholesaleUnitPrice(
          editProduct.wholesale_unit_price != null ? String(editProduct.wholesale_unit_price) : ''
        );
        const existingTiers = parseTiers(editProduct.wholesale_tiers_json);
        setTiers(existingTiers.length > 0 ? existingTiers : [{ min_qty: 10, unit_price: 0 }]);
      } else {
        setUnit('pcs');
        setAllowDecimal(false);
        setTaxCategory('taxable');
        setTaxRateOverride('');
        setSeoSlug('');
        setSeoTitle('');
        setSeoDescription('');
        setIsRentable(false);
        setRentalRateDaily('');
        setRentalRateWeekly('');
        setRentalRateMonthly('');
        setRentalDeposit('');
        setName('');
        setCategory(categories.includes('Food') ? 'Food' : categories[0] || 'Other');
        setBarcode(initialBarcode?.trim() || '');
        setCostPrice('');
        setSellingPrice('');
        setSellingPriceTouched(false);
        setStockLevel('');
        setReorderLevel('0');
        setLeadTimeDays(String(defaultLeadTime));
        setSkuType('unit');
        setImageUrl('');
        setPackSize('1');
        setTrackExpiry(false);
        setSellOnline(false);
        setWholesaleMode('none');
        setWholesalePackPrice('');
        setWholesaleUnitPrice('');
        setTiers([{ min_qty: 10, unit_price: 0 }]);
      }
      setError('');
      setScanPulse(Boolean(initialBarcode?.trim()));
      setImageBusy(false);
      stopCameraScanner();

      // Focus barcode field so handheld HID scanners type/submit directly into inventory entry
      requestAnimationFrame(() => {
        barcodeInputRef.current?.focus();
        barcodeInputRef.current?.select();
      });
    }
  }, [isOpen, editProduct, initialBarcode, defaultLeadTime, stopCameraScanner]);

  const applyHandheldBarcode = useCallback((code: string) => {
    const cleaned = code.trim();
    if (!cleaned) return;
    setBarcode(cleaned);
    setScanPulse(true);
    playScanBeep('success');
    stopCameraScanner();
    // Keep focus on barcode so the next scan overwrites cleanly
    requestAnimationFrame(() => {
      barcodeInputRef.current?.focus();
      barcodeInputRef.current?.select();
    });
    setTimeout(() => setScanPulse(false), 1500);
  }, [stopCameraScanner]);

  // Handheld Bluetooth / HID scanner is the primary inventory barcode input
  useBluetoothBarcodeInput(applyHandheldBarcode, isOpen);

  const profitMargin = (() => {
    const cost = parseFloat(costPrice);
    const typed = parseFloat(sellingPrice);
    const sell = vatRate > 0 && sellingPriceTouched ? vatInclusivePrice(sellingPrice, vatRate) : typed;
    if (isNaN(cost) || isNaN(sell) || cost <= 0) return null;
    return ((sell - cost) / cost * 100).toFixed(1);
  })();

  const startCameraScanner = useCallback(async () => {
    setShowCameraScanner(true);
    setScannerReady(false);

    try {
      const { BrowserMultiFormatReader, NotFoundException } = await import('@zxing/library');
      const reader = new BrowserMultiFormatReader();
      readerRef.current = reader;

      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoDevices = devices.filter(d => d.kind === 'videoinput');
      const backCamera = videoDevices.find(d =>
        d.label.toLowerCase().includes('back') ||
        d.label.toLowerCase().includes('rear') ||
        d.label.toLowerCase().includes('environment')
      );
      const cameraId = backCamera?.deviceId || videoDevices[videoDevices.length - 1]?.deviceId || null;

      if (!videoRef.current) return;

      await reader.decodeFromVideoDevice(
        cameraId,
        videoRef.current,
        (result, err) => {
          if (result) {
            applyHandheldBarcode(result.getText());
          }
          if (err && !(err instanceof NotFoundException)) {
            console.debug('Scan error:', err);
          }
        }
      );

      setScannerReady(true);
    } catch (err) {
      console.error('Camera error:', err);
      setShowCameraScanner(false);
      setError('Camera unavailable. Use a handheld Bluetooth scanner or type the barcode.');
    }
  }, [applyHandheldBarcode]);

  useEffect(() => {
    return () => {
      if (readerRef.current) {
        readerRef.current.reset();
      }
    };
  }, []);

  const handleImagePick = async (file: File | null) => {
    if (!file) return;
    setImageBusy(true);
    setError('');
    try {
      const dataUrl = await fileToProductImageDataUrl(file);
      setImageUrl(dataUrl);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to process image');
    } finally {
      setImageBusy(false);
      if (imageInputRef.current) imageInputRef.current.value = '';
      if (cameraImageInputRef.current) cameraImageInputRef.current.value = '';
    }
  };

  const handleSave = async () => {
    setError('');

    if (!name.trim()) {
      setError('Product name is required');
      return;
    }
    const cost = toMoneyAmount(costPrice);
    const sell = vatRate > 0 && sellingPriceTouched
      ? vatInclusivePrice(sellingPrice, vatRate)
      : toMoneyAmount(sellingPrice);
    if (!costPrice || cost < 0 || Number.isNaN(Number(costPrice))) {
      setError('Enter a valid cost price');
      return;
    }
    if (!sellingPrice || sell < 0 || Number.isNaN(Number(sellingPrice))) {
      setError('Enter a valid selling price');
      return;
    }
    const stockQty = allowDecimal ? roundStockQtyAllowZero(stockLevel) : Math.max(0, Math.floor(Number(stockLevel) || 0));
    if (stockLevel === '' || !Number.isFinite(Number(stockLevel)) || Number(stockLevel) < 0) {
      setError('Enter a valid stock level');
      return;
    }
    if (isRentable && ![rentalRateDaily, rentalRateWeekly, rentalRateMonthly].some((rate) => toMoneyAmount(rate) > 0)) {
      setError('Set at least one rental rate before marking this product rentable.');
      return;
    }

    const packSizeNum = Math.max(1, Math.floor(Number(packSize) || 1));
    if (wholesaleMode === 'pack' && !(toMoneyAmount(wholesalePackPrice) > 0)) {
      setError('Enter a wholesale pack price');
      return;
    }
    if (wholesaleMode === 'unit_discount' && !(toMoneyAmount(wholesaleUnitPrice) >= 0 && wholesaleUnitPrice !== '')) {
      setError('Enter a wholesale unit price');
      return;
    }
    if (wholesaleMode === 'tiers') {
      const validTiers = tiers.filter((t) => t.min_qty > 0 && t.unit_price >= 0);
      if (validTiers.length === 0) {
        setError('Add at least one wholesale tier (min qty + price)');
        return;
      }
    }

    setSaving(true);

    try {
      const storeId = await getCurrentStoreId();
      if (!storeId) {
        throw new Error('No store selected');
      }

      const now = new Date().toISOString();
      const wholesaleFields = {
        pack_size: packSizeNum,
        track_expiry: trackExpiry ? 1 : 0,
        sell_online: sellOnline ? 1 : 0,
        unit,
        allow_decimal: allowDecimal ? 1 : 0,
        wholesale_mode: wholesaleMode,
        wholesale_pack_price:
          wholesaleMode === 'pack' ? toMoneyAmount(wholesalePackPrice) : 0,
        wholesale_unit_price:
          wholesaleMode === 'unit_discount' ? toMoneyAmount(wholesaleUnitPrice) : 0,
        wholesale_tiers_json:
          wholesaleMode === 'tiers'
            ? serializeTiers(
                tiers.map((t) => ({
                  ...t,
                  unit_price: toMoneyAmount(t.unit_price),
                }))
              )
            : serializeTiers([]),
      };
      const taxFields = {
        tax_category: taxCategory,
        tax_rate_override: taxRateOverride.trim() ? Math.max(0, Math.min(100, Number(taxRateOverride) || 0)) : null,
        lead_time_days: Math.max(1, Math.min(365, Math.floor(Number(leadTimeDays) || defaultLeadTime))),
        seo_slug: seoSlug.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
        seo_meta_title: seoTitle.trim().slice(0, 70),
        seo_meta_description: seoDescription.trim().slice(0, 180),
      };
      const rentalFields = {
        is_rentable: isRentable ? 1 : 0,
        rental_rate_daily: isRentable ? toMoneyAmount(rentalRateDaily) : 0,
        rental_rate_weekly: isRentable ? toMoneyAmount(rentalRateWeekly) : 0,
        rental_rate_monthly: isRentable ? toMoneyAmount(rentalRateMonthly) : 0,
        deposit_amount: isRentable ? toMoneyAmount(rentalDeposit) : 0,
      };

      if (editProduct) {
        if (Math.abs(Number(editProduct.selling_price) - sell) >= 0.005) {
          await queuePriceChange(storeId, editProduct.id, editProduct.selling_price, sell);
        }
        await db.products.update(editProduct.id, {
          name: name.trim(),
          category,
          barcode: barcode.trim(),
          cost_price: cost,
          selling_price: sell,
          reorder_level: Math.max(0, Math.floor(Number(reorderLevel) || 0)),
          sku_type: skuType,
          image_url: imageUrl || '',
          ...wholesaleFields,
          ...taxFields,
          ...rentalFields,
          updated_at: now,
          synced: 0,
        });
        await setProductStockLevel({
          storeId,
          productId: editProduct.id,
          targetQty: stockQty,
          note: 'Product edit stock',
          userId: currentUserId,
        });
      } else {
        const productId = generateId();
        await db.products.add({
          id: productId,
          store_id: storeId,
          name: name.trim(),
          category,
          sku_type: skuType,
          barcode: barcode.trim(),
          cost_price: cost,
          selling_price: sell,
          reorder_level: Math.max(0, Math.floor(Number(reorderLevel) || 0)),
          stock_level: 0,
          is_active: 1,
          image_url: imageUrl || '',
          ...wholesaleFields,
          ...taxFields,
          ...rentalFields,
          created_at: now,
          updated_at: now,
          synced: 0,
        });
        const openingQty = stockQty;
        if (openingQty > 0) {
          await setProductStockLevel({
            storeId,
            productId,
            targetQty: openingQty,
            note: 'Opening stock',
            userId: currentUserId,
          });
        }
      }

      void triggerPushSync('product-save');
      if (currentUser) {
        recordActivity({
          storeId,
          storeName: useAuthStore.getState().currentStore?.name,
          userId: currentUser.id,
          username: currentUser.name,
          role: currentUser.role,
          activityType: 'product',
          summary: `${editProduct ? 'Updated' : 'Added'} product ${name.trim()}`,
        });
        if (editProduct && Math.abs(editProduct.selling_price - sell) > 0.001) {
          recordActivity({
            storeId,
            storeName: useAuthStore.getState().currentStore?.name,
            userId: currentUser.id,
            username: currentUser.name,
            role: currentUser.role,
            activityType: 'price_change',
            summary: `${currentUser.name} changed the selling price of ${name.trim()}`,
            details: `Old price ${editProduct.selling_price.toFixed(2)} → new price ${sell.toFixed(2)}`,
          });
        }
        if (editProduct && Math.abs(editProduct.cost_price - cost) > 0.001) {
          recordActivity({
            storeId,
            storeName: useAuthStore.getState().currentStore?.name,
            userId: currentUser.id,
            username: currentUser.name,
            role: currentUser.role,
            activityType: 'cost_change',
            summary: `${currentUser.name} changed the cost of ${name.trim()}`,
            details: `Old cost ${editProduct.cost_price.toFixed(2)} → new cost ${cost.toFixed(2)}`,
          });
        }
      }
      onSaved();
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save product');
    }

    setSaving(false);
  };

  const handleClose = () => {
    stopCameraScanner();
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div className="sheet-backdrop animate-fade-in">
      <div className="sheet-panel animate-slide-up" style={{ maxHeight: '95vh' }}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100 sticky top-0 bg-white z-10">
          <h2 className="text-lg font-bold text-gray-900">
            {editProduct ? 'Edit Product' : 'Add New Product'}
          </h2>
          <button onClick={handleClose} className="p-2 rounded-full hover:bg-gray-100 touch-target">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {error && (
            <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl flex items-center gap-2 text-sm">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              {error}
            </div>
          )}

          {/* Optional product photo */}
          <div className="rounded-xl border border-gray-200 p-3">
            <div className="flex items-center gap-3">
              <ProductImage src={imageUrl} alt={name || 'Product'} size="lg" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-gray-900">Product photo</p>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  Optional — shown in inventory and at checkout
                </p>
                <div className="flex flex-wrap gap-2 mt-2">
                  <button
                    type="button"
                    onClick={() => imageInputRef.current?.click()}
                    disabled={imageBusy}
                    className="inline-flex items-center gap-1.5 px-3 py-2 bg-primary/10 text-primary rounded-lg text-xs font-medium touch-target disabled:opacity-50"
                  >
                    <ImagePlus className="w-3.5 h-3.5" />
                    {imageBusy ? 'Processing…' : imageUrl ? 'Choose another photo' : 'Choose from phone'}
                  </button>
                  <button
                    type="button"
                    onClick={() => cameraImageInputRef.current?.click()}
                    disabled={imageBusy}
                    className="inline-flex items-center gap-1.5 px-3 py-2 border border-primary/20 text-primary rounded-lg text-xs font-medium touch-target disabled:opacity-50"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    Take photo
                  </button>
                  {imageUrl && (
                    <button
                      type="button"
                      onClick={() => setImageUrl('')}
                      className="inline-flex items-center gap-1.5 px-3 py-2 bg-red-50 text-red-600 rounded-lg text-xs font-medium touch-target"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Remove
                    </button>
                  )}
                </div>
              </div>
            </div>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => void handleImagePick(e.target.files?.[0] || null)}
            />
            <input
              ref={cameraImageInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => void handleImagePick(e.target.files?.[0] || null)}
            />
          </div>

          {/* Handheld scanner is primary for inventory barcode entry */}
          <div
            className={`rounded-xl border px-4 py-3 ${
              scanPulse
                ? 'border-primary bg-primary/5'
                : 'border-blue-100 bg-blue-50'
            }`}
          >
            <div className="flex items-start gap-3">
              <div className={`mt-0.5 w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0 ${
                scanPulse ? 'bg-primary text-white' : 'bg-blue-100 text-blue-700'
              }`}>
                {scanPulse ? <ScanBarcode className="w-4 h-4" /> : <Bluetooth className="w-4 h-4" />}
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-gray-900">
                  {scanPulse ? 'Barcode captured' : 'Handheld scanner ready'}
                </p>
                <p className="text-xs text-gray-600 mt-0.5">
                  {scanPulse
                    ? `Using ${barcode}`
                    : hardwareHint}
                </p>
              </div>
            </div>
          </div>

          <div>
            <label className="text-sm font-medium text-gray-700 mb-1.5 block">Barcode</label>
            <input
              ref={barcodeInputRef}
              type="text"
              value={barcode}
              onChange={e => setBarcode(e.target.value)}
              placeholder="Scan with handheld scanner or type barcode"
              data-barcode-input="true"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className={`w-full px-4 py-3 border rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none font-mono ${
                scanPulse ? 'border-primary bg-primary/5' : 'border-gray-300'
              }`}
            />
            <div className="flex items-center justify-between mt-2 gap-2">
              <p className="text-[11px] text-gray-500">
                Scan first, then fill name, prices, and stock.
              </p>
              <button
                type="button"
                onClick={showCameraScanner ? stopCameraScanner : startCameraScanner}
                className={`flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-medium touch-target ${
                  showCameraScanner
                    ? 'bg-red-50 text-red-600'
                    : 'bg-gray-100 text-gray-600'
                }`}
              >
                {showCameraScanner ? <StopCircle className="w-3.5 h-3.5" /> : <Camera className="w-3.5 h-3.5" />}
                {showCameraScanner ? 'Stop camera' : 'Use camera'}
              </button>
            </div>
          </div>

          {showCameraScanner && (
            <div className="bg-black rounded-xl overflow-hidden relative animate-fade-in">
              <video
                ref={videoRef}
                className="w-full h-36 object-cover"
                playsInline
                muted
                autoPlay
              />
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <div className="w-48 h-20 border-2 border-accent rounded-lg relative">
                  <div className="absolute top-0 left-0 w-4 h-4 border-t-2 border-l-2 border-accent rounded-tl" />
                  <div className="absolute top-0 right-0 w-4 h-4 border-t-2 border-r-2 border-accent rounded-tr" />
                  <div className="absolute bottom-0 left-0 w-4 h-4 border-b-2 border-l-2 border-accent rounded-bl" />
                  <div className="absolute bottom-0 right-0 w-4 h-4 border-b-2 border-r-2 border-accent rounded-br" />
                  {scannerReady && (
                    <div className="absolute inset-x-2 top-1/2 h-0.5 bg-red-500 animate-pulse" />
                  )}
                </div>
              </div>
              <div className="absolute bottom-2 left-2 bg-black/60 px-2 py-1 rounded text-[10px] text-white">
                {scannerReady ? 'Point camera at barcode' : 'Starting camera...'}
              </div>
            </div>
          )}

          <div>
            <label className="text-sm font-medium text-gray-700 mb-1.5 block">Product Name *</label>
            <input
              type="text"
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="e.g. Coca-Cola 500ml"
              className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary focus:border-primary outline-none"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-sm font-medium text-gray-700 mb-1.5 block">Category</label>
              <select
                value={category}
                onChange={e => setCategory(e.target.value)}
                className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none bg-white"
              >
                {[...new Set([...categories, category])].map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>

            <div>
              <label className="text-sm font-medium text-gray-700 mb-1.5 block">Restock alert level</label>
              <input
                type="number"
                value={reorderLevel}
                onChange={(e) => setReorderLevel(e.target.value)}
                placeholder="0"
                min="0"
                step="1"
                className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
              />
              <p className="mt-1 text-[11px] text-gray-500">Suggest restocking when available stock reaches this quantity. Set to 0 to disable.</p>
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700 mb-1.5 block">Supplier lead time (days)</label>
              <input type="number" min="1" max="365" step="1" value={leadTimeDays} onChange={(event) => setLeadTimeDays(event.target.value)} className="w-full rounded-xl border border-gray-300 px-4 py-3 text-sm focus:ring-2 focus:ring-primary outline-none" />
              <p className="mt-1 text-[11px] text-gray-500">Used to calculate how much to reorder before the next delivery.</p>
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700 mb-1.5 block">Unit Type</label>
              <select
                value={skuType}
                onChange={e => setSkuType(e.target.value)}
                className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none bg-white"
              >
                <option value="unit">Unit</option>
                <option value="bag">Bag</option>
                <option value="box">Box</option>
                <option value="pack">Pack</option>
                <option value="peaces">Peaces</option>
                <option value="kg">Kilogram</option>
                <option value="liter">Liter</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-sm font-medium text-gray-700 mb-1.5 block">Cost Price ({currencySymbol}) *</label>
              <input
                type="number"
                value={costPrice}
                onChange={e => setCostPrice(e.target.value)}
                placeholder="0.00"
                min="0"
                step="0.01"
                className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
              />
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700 mb-1.5 block">Selling Price ({currencySymbol}) *</label>
              <input
                type="number"
                value={sellingPrice}
                onChange={e => {
                  setSellingPriceTouched(true);
                  setSellingPrice(e.target.value);
                }}
                placeholder="0.00"
                min="0"
                step="0.01"
                className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
              />
              {vatRate > 0 && (
                <p className="mt-1 text-[11px] text-gray-500">
                  {sellingPriceTouched
                    ? `Saved selling price ${currencySymbol}${vatInclusivePrice(sellingPrice, vatRate).toFixed(2)} including configured VAT.`
                    : 'This selling price already includes VAT when tax-inclusive pricing is enabled.'}
                </p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
            <label className="text-sm font-medium text-gray-700">
              Tax category
              <select value={taxCategory} onChange={(event) => setTaxCategory(event.target.value as NonNullable<LocalProduct['tax_category']>)} className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm">
                <option value="taxable">Taxable</option>
                <option value="exempt">Exempt</option>
                <option value="zero_rated">Zero rated</option>
                <option value="reduced">Reduced rate</option>
              </select>
            </label>
            <label className="text-sm font-medium text-gray-700">
              VAT override (%)
              <input type="number" min="0" max="100" step="0.01" value={taxRateOverride} onChange={(event) => setTaxRateOverride(event.target.value)} disabled={taxCategory === 'exempt' || taxCategory === 'zero_rated'} placeholder={taxCategory === 'reduced' ? 'Required for reduced rate' : 'Use store rate'} className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm disabled:bg-gray-100" />
            </label>
          </div>

          {sellOnline && <section className="space-y-3 rounded-xl border border-sky-200 bg-sky-50/60 p-3">
            <h3 className="text-sm font-semibold text-slate-800">Search appearance</h3>
            <label className="block text-xs font-medium text-slate-700">Product URL slug<input value={seoSlug} onChange={(event) => setSeoSlug(event.target.value)} placeholder={name.toLowerCase().replace(/[^a-z0-9]+/g, '-')} maxLength={100} className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" /></label>
            <label className="block text-xs font-medium text-slate-700">Search title<input value={seoTitle} onChange={(event) => setSeoTitle(event.target.value)} maxLength={70} placeholder={name} className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" /></label>
            <label className="block text-xs font-medium text-slate-700">Search description<textarea value={seoDescription} onChange={(event) => setSeoDescription(event.target.value)} maxLength={180} rows={2} className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" /></label>
          </section>}

          {profitMargin !== null && (
            <div className={`text-sm px-4 py-2.5 rounded-xl font-medium ${
              parseFloat(profitMargin) >= 0
                ? 'bg-green-50 text-green-700 border border-green-200'
                : 'bg-red-50 text-red-700 border border-red-200'
            }`}>
              Profit Margin: {profitMargin}%
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-sm font-medium text-gray-700 mb-1.5 block">Stock Level *</label>
              <p className="mb-1.5 text-[11px] text-gray-500">Increases are added only after a cashier confirms the items are physically present.</p>
              <input
                type="number"
                value={stockLevel}
                onChange={e => setStockLevel(e.target.value)}
                placeholder="0"
                min="0"
                step={allowDecimal ? '0.001' : '1'}
                className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
              />
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700 mb-1.5 block">Pack size</label>
              <input
                type="number"
                value={packSize}
                onChange={e => setPackSize(e.target.value)}
                placeholder="1"
                min="1"
                step="1"
                className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
              />
            </div>
          </div>

          <div className="rounded-xl border border-gray-200 bg-white p-3 space-y-3">
            <div>
              <label className="text-sm font-medium text-gray-700 mb-1.5 block">Sell by</label>
              <select value={unit} onChange={(event) => setUnit(event.target.value)} className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm bg-white">
                {MEASURE_UNITS.map((option) => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-gray-500">Price is per {unit}. Whole items stay on pcs unless you allow decimals.</p>
            </div>
            <label className="flex items-center justify-between gap-3 text-sm">
              <span>Allow quantities like 2.5 {unit}</span>
              <input type="checkbox" checked={allowDecimal} onChange={(event) => setAllowDecimal(event.target.checked)} />
            </label>
          </div>

          {editProduct && <ProductVariantsEditor product={{ ...editProduct, unit, allow_decimal: allowDecimal ? 1 : 0 }} />}

          <div className="rounded-xl border border-gray-200 px-4 py-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-gray-900">Track expiry</p>
              <p className="text-[11px] text-gray-500 mt-0.5">
                Ask for batch expiry when receiving stock
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={trackExpiry}
              onClick={() => setTrackExpiry((v) => !v)}
              className={`relative w-12 h-7 rounded-full transition-colors flex-shrink-0 touch-target ${
                trackExpiry ? 'bg-primary' : 'bg-gray-300'
              }`}
            >
              <span
                className={`absolute top-0.5 left-0.5 w-6 h-6 bg-white rounded-full shadow transition-transform ${
                  trackExpiry ? 'translate-x-5' : 'translate-x-0'
                }`}
              />
            </button>
          </div>

          <div className="rounded-xl border border-gray-200 px-4 py-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-gray-900">Sell online</p>
              <p className="text-[11px] text-gray-500 mt-0.5">
                List on the public shop when e-commerce is enabled
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={sellOnline}
              onClick={() => setSellOnline((v) => !v)}
              className={`relative w-12 h-7 rounded-full transition-colors flex-shrink-0 touch-target ${
                sellOnline ? 'bg-primary' : 'bg-gray-300'
              }`}
            >
              <span
                className={`absolute top-0.5 left-0.5 w-6 h-6 bg-white rounded-full shadow transition-transform ${
                  sellOnline ? 'translate-x-5' : 'translate-x-0'
                }`}
              />
            </button>
          </div>

          <section className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-4">
            <label className="flex items-center justify-between gap-3">
              <span><span className="block text-sm font-semibold text-gray-900">Rentable product</span><span className="mt-0.5 block text-[11px] text-gray-600">Track rentals separately from regular sales and hold rented units out of available stock.</span></span>
              <input type="checkbox" checked={isRentable} onChange={(event) => setIsRentable(event.target.checked)} className="h-5 w-5 accent-indigo-600" />
            </label>
            {isRentable && <div className="mt-3 grid grid-cols-2 gap-3 border-t border-indigo-100 pt-3 sm:grid-cols-4">
              <label className="text-xs font-medium text-gray-700">Daily rate<input type="number" min="0" step="0.01" value={rentalRateDaily} onChange={(event) => setRentalRateDaily(event.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm" /></label>
              <label className="text-xs font-medium text-gray-700">Weekly rate<input type="number" min="0" step="0.01" value={rentalRateWeekly} onChange={(event) => setRentalRateWeekly(event.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm" /></label>
              <label className="text-xs font-medium text-gray-700">Monthly rate<input type="number" min="0" step="0.01" value={rentalRateMonthly} onChange={(event) => setRentalRateMonthly(event.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm" /></label>
              <label className="text-xs font-medium text-gray-700">Deposit per unit<input type="number" min="0" step="0.01" value={rentalDeposit} onChange={(event) => setRentalDeposit(event.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm" /></label>
            </div>}
          </section>

          <div className="rounded-xl border border-gray-200 p-4 space-y-3">
            <div>
              <label className="text-sm font-medium text-gray-700 mb-1.5 block">Wholesale pricing</label>
              <select
                value={wholesaleMode}
                onChange={(e) => setWholesaleMode(e.target.value as WholesaleMode)}
                className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none bg-white"
              >
                {WHOLESALE_MODES.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </div>

            {wholesaleMode === 'pack' && (
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1.5 block">
                  Wholesale pack price ({currencySymbol})
                </label>
                <input
                  type="number"
                  value={wholesalePackPrice}
                  onChange={(e) => setWholesalePackPrice(e.target.value)}
                  placeholder="0.00"
                  min="0"
                  step="0.01"
                  className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
                />
                <p className="text-[11px] text-gray-500 mt-1">
                  Price for one pack of {Math.max(1, Math.floor(Number(packSize) || 1))} units
                </p>
              </div>
            )}

            {wholesaleMode === 'unit_discount' && (
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1.5 block">
                  Wholesale unit price ({currencySymbol})
                </label>
                <input
                  type="number"
                  value={wholesaleUnitPrice}
                  onChange={(e) => setWholesaleUnitPrice(e.target.value)}
                  placeholder="0.00"
                  min="0"
                  step="0.01"
                  className="w-full px-4 py-3 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
                />
              </div>
            )}

            {wholesaleMode === 'tiers' && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-sm font-medium text-gray-700">Quantity tiers</label>
                  <button
                    type="button"
                    onClick={() =>
                      setTiers((prev) => [...prev, { min_qty: 0, unit_price: 0 }])
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-primary/10 text-primary rounded-lg text-xs font-medium touch-target"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add tier
                  </button>
                </div>
                <div className="grid grid-cols-[1fr_1fr_auto] gap-2 text-[11px] text-gray-500 px-0.5">
                  <span>Min qty</span>
                  <span>Unit price</span>
                  <span className="w-9" />
                </div>
                {tiers.map((tier, index) => (
                  <div key={index} className="grid grid-cols-[1fr_1fr_auto] gap-2 items-center">
                    <input
                      type="number"
                      min="1"
                      value={tier.min_qty || ''}
                      onChange={(e) => {
                        const value = Math.floor(Number(e.target.value) || 0);
                        setTiers((prev) =>
                          prev.map((t, i) => (i === index ? { ...t, min_qty: value } : t))
                        );
                      }}
                      placeholder="10"
                      className="w-full px-3 py-2.5 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
                    />
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={tier.unit_price || ''}
                      onChange={(e) => {
                        const value = Number(e.target.value) || 0;
                        setTiers((prev) =>
                          prev.map((t, i) => (i === index ? { ...t, unit_price: value } : t))
                        );
                      }}
                      placeholder="0.00"
                      className="w-full px-3 py-2.5 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-primary outline-none"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setTiers((prev) =>
                          prev.length <= 1 ? prev : prev.filter((_, i) => i !== index)
                        )
                      }
                      disabled={tiers.length <= 1}
                      className="w-9 h-9 flex items-center justify-center rounded-xl text-red-500 hover:bg-red-50 touch-target disabled:opacity-30"
                      title="Remove tier"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
                <p className="text-[11px] text-gray-500">
                  Best matching tier applies when base quantity reaches the minimum.
                </p>
              </div>
            )}
          </div>

          <button
            onClick={handleSave}
            disabled={saving}
            className="w-full py-4 bg-primary text-white rounded-xl font-bold flex items-center justify-center gap-2 touch-target disabled:opacity-50 mt-2"
          >
            <Save className="w-5 h-5" />
            {saving ? 'Saving...' : editProduct ? 'Update Product' : 'Add Product'}
          </button>
        </div>
      </div>
    </div>
  );
}
