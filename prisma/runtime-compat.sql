-- Runtime compatibility updates for Docker deployments.
-- Keep these statements idempotent so container restarts are safe.
ALTER TABLE IF EXISTS "PaymentRequest"
ADD COLUMN IF NOT EXISTS "docDatesJalali" JSONB;

ALTER TABLE IF EXISTS "roznegar_entries"
ADD COLUMN IF NOT EXISTS "is_hr_admin_entry" BOOLEAN;
DO $$ BEGIN
  IF to_regclass('roznegar_entries') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "roznegar_entries_is_hr_admin_entry_user_id_idx"
    ON "roznegar_entries" ("is_hr_admin_entry", "user_id");
  END IF;
END $$;


CREATE TABLE IF NOT EXISTS ips_notifications (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES "User"(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  event_version TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at TIMESTAMPTZ,
  pushed_at TIMESTAMPTZ,
  UNIQUE (user_id, entity_type, entity_id, event_version)
);
CREATE TABLE IF NOT EXISTS ips_push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES "User"(id) ON DELETE CASCADE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ips_push_user ON ips_push_subscriptions(user_id);
