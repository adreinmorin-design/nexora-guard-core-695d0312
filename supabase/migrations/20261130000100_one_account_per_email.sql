-- One account per person: reject a new or changed auth.users email whose
-- normalized form already belongs to another account. Supabase Auth only
-- rejects exact duplicates; this closes "+tag" aliases and Gmail dot /
-- googlemail.com variants for every signup path (web UI, Auth REST API,
-- invites, admin API), because it runs inside the auth.users write itself.
--
-- Forward-only and idempotent; the migration applier provides the
-- surrounding transaction.
--
-- Deliberately NOT done here:
--   * No UNIQUE index or constraint on auth.users. Supabase owns that table
--     (supabase_auth_admin); the postgres role may add triggers but not
--     reliably indexes, and a unique index would fail on any pre-existing
--     alias duplicates. A BEFORE trigger serialized by a transaction-scoped
--     advisory lock gives the same guarantee for every new write.
--   * No expression index. The check scans auth.users per signup, which is
--     negligible at current size; revisit if the user count grows large.
--   * Existing alias duplicates are left untouched: only INSERTs and UPDATEs
--     that change the normalized email are checked.

CREATE SCHEMA IF NOT EXISTS private;

-- Canonical mailbox for an address: lowercase, trimmed, "+suffix" removed
-- from the local part for every domain, and for gmail.com/googlemail.com the
-- dots removed from the local part and the domain mapped to gmail.com. Dots
-- are kept for every other domain. NULL in, NULL out (STRICT).
CREATE OR REPLACE FUNCTION private.nexora_normalize_email(_email text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE STRICT PARALLEL SAFE
SET search_path = ''
AS $$
DECLARE
  v text := lower(btrim(_email, E' \t\r\n'));
  at_pos integer;
  local_part text;
  domain text;
  stripped text;
BEGIN
  IF strpos(v, '@') = 0 THEN
    RETURN v;
  END IF;
  -- Split on the last "@"; the domain never contains one.
  at_pos := length(v) - strpos(reverse(v), '@') + 1;
  local_part := left(v, at_pos - 1);
  domain := substr(v, at_pos + 1);

  stripped := split_part(local_part, '+', 1);
  -- A local part that starts with "+" keeps its tag rather than collapsing
  -- unrelated addresses onto "@domain".
  IF stripped <> '' THEN
    local_part := stripped;
  END IF;

  IF domain IN ('gmail.com', 'googlemail.com') THEN
    local_part := replace(local_part, '.', '');
    domain := 'gmail.com';
  END IF;

  RETURN local_part || '@' || domain;
END;
$$;

CREATE OR REPLACE FUNCTION private.nexora_enforce_one_account_per_email()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_norm text := private.nexora_normalize_email(NEW.email);
BEGIN
  -- Phone-only and anonymous users have no email (NULL, or '' on older
  -- Auth versions); they are never compared.
  IF v_norm IS NULL OR v_norm = '' THEN
    RETURN NEW;
  END IF;

  -- Re-saving a row whose normalized email did not change is always allowed,
  -- so pre-existing alias duplicates keep working.
  IF TG_OP = 'UPDATE'
     AND private.nexora_normalize_email(OLD.email) IS NOT DISTINCT FROM v_norm THEN
    RETURN NEW;
  END IF;

  -- Serialize concurrent writes for the same mailbox: the second writer waits
  -- here until the first commits, then its check (a fresh READ COMMITTED
  -- snapshot) sees the committed row.
  PERFORM pg_advisory_xact_lock(hashtextextended('nexora-one-account-per-email:' || v_norm, 0));

  IF EXISTS (
    SELECT 1
    FROM auth.users u
    WHERE u.id IS DISTINCT FROM NEW.id
      AND u.email IS NOT NULL
      AND private.nexora_normalize_email(u.email) = v_norm
  ) THEN
    RAISE EXCEPTION 'An account already exists for this email address'
      USING ERRCODE = 'unique_violation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.nexora_normalize_email(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.nexora_enforce_one_account_per_email() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS nexora_one_account_per_email ON auth.users;
CREATE TRIGGER nexora_one_account_per_email
  BEFORE INSERT OR UPDATE OF email ON auth.users
  FOR EACH ROW EXECUTE FUNCTION private.nexora_enforce_one_account_per_email();
