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
