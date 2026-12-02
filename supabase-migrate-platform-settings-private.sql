-- Keep public contact details readable while moving SMS credentials behind server APIs.
CREATE TABLE IF NOT EXISTS public.platform_settings (
  id TEXT PRIMARY KEY DEFAULT 'main',
  contact_whatsapp VARCHAR(50) DEFAULT '',
  contact_email VARCHAR(255) DEFAULT '',
  mnotify_api_key TEXT DEFAULT '',
  mnotify_sender_id VARCHAR(11) DEFAULT 'Adimat',
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO public.platform_settings (id, contact_whatsapp, contact_email, mnotify_api_key, mnotify_sender_id)
VALUES ('main', '', '', '', 'Adimat')
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.platform_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "platform_settings_select" ON public.platform_settings;
DROP POLICY IF EXISTS "platform_settings_insert" ON public.platform_settings;
DROP POLICY IF EXISTS "platform_settings_update" ON public.platform_settings;
DROP POLICY IF EXISTS "platform_settings_public_contact_read" ON public.platform_settings;

CREATE POLICY "platform_settings_public_contact_read"
  ON public.platform_settings
  FOR SELECT
  TO anon, authenticated
  USING (id = 'main');

REVOKE ALL ON TABLE public.platform_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, contact_whatsapp, contact_email, mnotify_sender_id, updated_at)
  ON public.platform_settings TO anon, authenticated;
GRANT ALL ON TABLE public.platform_settings TO service_role;

CREATE TABLE IF NOT EXISTS public.subscription_expiry_sms (
  store_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  kind TEXT NOT NULL DEFAULT 'expiring',
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (store_id, expires_at, kind)
);
ALTER TABLE public.subscription_expiry_sms ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.subscription_expiry_sms FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.subscription_expiry_sms TO service_role;

CREATE TABLE IF NOT EXISTS public.pin_reset_otps (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts SMALLINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pin_reset_otps_created
  ON public.pin_reset_otps (store_id, user_id, created_at DESC);
ALTER TABLE public.pin_reset_otps ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.pin_reset_otps FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pin_reset_otps TO service_role;
