-- Tax invoice metadata, inventory forecast settings, and QR payment audit fields.
ALTER TABLE public.stores
  ADD COLUMN IF NOT EXISTS vat_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS tax_tin TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS default_lead_time_days INTEGER NOT NULL DEFAULT 7,
  ADD COLUMN IF NOT EXISTS qr_payment_timeout_minutes INTEGER NOT NULL DEFAULT 15;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS lead_time_days INTEGER NOT NULL DEFAULT 7,
  ADD COLUMN IF NOT EXISTS avg_daily_sales_30d DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_forecast_calculated_at TIMESTAMPTZ;

ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS qr_payment_reference TEXT,
  ADD COLUMN IF NOT EXISTS qr_payment_status TEXT,
  ADD COLUMN IF NOT EXISTS qr_payment_method TEXT,
  ADD COLUMN IF NOT EXISTS qr_expires_at TIMESTAMPTZ;
