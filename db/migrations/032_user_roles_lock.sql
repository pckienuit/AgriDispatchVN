-- Shared transactional per-user lock for account.user_roles membership.
-- Closes the READ COMMITTED window between post-lock role evaluation and COMMIT in booking/recovery
-- transactions without granting booking_runtime write or row-lock privileges on account.user_roles.
CREATE FUNCTION account.lock_user_roles(p_user_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id is required for role lock' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('account.user_roles:' || p_user_id::text, 0)
  );
END;
$$;

-- AFTER statement triggers preserve row-lock -> advisory-lock ordering against account writers
-- (such as FOR SHARE checks before DML) and sort affected user_ids for multi-user statements.
CREATE FUNCTION account.user_roles_lock_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, account, pg_temp AS $$
DECLARE
  v_user_id uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR v_user_id IN
      SELECT DISTINCT user_id FROM new_rows WHERE user_id IS NOT NULL ORDER BY user_id
    LOOP
      PERFORM account.lock_user_roles(v_user_id);
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR v_user_id IN
      SELECT DISTINCT user_id FROM old_rows WHERE user_id IS NOT NULL ORDER BY user_id
    LOOP
      PERFORM account.lock_user_roles(v_user_id);
    END LOOP;
  ELSIF TG_OP = 'UPDATE' THEN
    FOR v_user_id IN
      SELECT user_id FROM old_rows WHERE user_id IS NOT NULL
      UNION
      SELECT user_id FROM new_rows WHERE user_id IS NOT NULL
      ORDER BY user_id
    LOOP
      PERFORM account.lock_user_roles(v_user_id);
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER user_roles_lock_insert AFTER INSERT ON account.user_roles
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION account.user_roles_lock_trigger();
CREATE TRIGGER user_roles_lock_update AFTER UPDATE ON account.user_roles
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION account.user_roles_lock_trigger();
CREATE TRIGGER user_roles_lock_delete AFTER DELETE ON account.user_roles
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION account.user_roles_lock_trigger();

REVOKE EXECUTE ON FUNCTION account.lock_user_roles(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION account.user_roles_lock_trigger() FROM PUBLIC;

-- Fresh databases grant runtime privileges later via bootstrap-db; upgraded databases may already have roles.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_roles
     WHERE rolname = ANY(ARRAY['account_runtime', 'booking_runtime'])
        OR (rolcanlogin AND NOT rolsuper AND has_table_privilege(oid, 'account.user_roles', 'SELECT'))
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION account.lock_user_roles(uuid) TO %I', r.rolname);
  END LOOP;
END;
$$;
