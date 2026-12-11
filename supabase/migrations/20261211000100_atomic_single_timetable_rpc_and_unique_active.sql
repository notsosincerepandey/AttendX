-- ==============================================================================
-- AttendX Atomic Single-Scope Publish / Activate RPCs & Active Uniqueness Guard
-- Migration: 20261211000100_atomic_single_timetable_rpc_and_unique_active.sql
--
-- 1. Safely archives the verified redundant concurrent IT SEC-B Semester II
--    active duplicate (b6a1cdcb-d2c9-4e8f-9e97-387c2c56a53e) while preserving
--    all timetable_data and version history (zero deletions), verifying zero
--    remaining duplicate active scopes before index creation.
-- 2. Adds partial unique index `uq_published_timetable_one_active_per_scope`
--    guaranteeing at most one active version per normalized scope + batch.
-- 3. Adds transaction-safe, advisory-locked RPCs:
--    - `publish_single_timetable_atomic(JSONB)`
--    - `activate_timetable_version_atomic(UUID)`
--    Restricted strictly to `service_role`.
-- ==============================================================================

BEGIN;

-- 1. Scope-specific duplicate remediation (archives only redundant copy if primary is active)
DO $$
DECLARE
    v_dup_count INT;
BEGIN
    IF EXISTS (
        SELECT 1
        FROM public.published_timetable_versions
        WHERE id = '6f914af2-8cfb-44e5-9455-793fcc42c565'::UUID
          AND UPPER(TRIM(branch_code)) = 'IT'
          AND UPPER(TRIM(section)) = 'SEC-B'
          AND UPPER(TRIM(COALESCE(batch, 'ALL'))) = 'ALL'
          AND COALESCE(NULLIF(TRIM(academic_year), ''), '1st Year') = '1st Year'
          AND TRIM(semester) = 'Semester II'
          AND is_active = TRUE
    ) THEN
        UPDATE public.published_timetable_versions
        SET is_active = FALSE,
            status = 'archived',
            updated_at = timezone('utc'::text, now())
        WHERE id = 'b6a1cdcb-d2c9-4e8f-9e97-387c2c56a53e'::UUID
          AND UPPER(TRIM(branch_code)) = 'IT'
          AND UPPER(TRIM(section)) = 'SEC-B'
          AND UPPER(TRIM(COALESCE(batch, 'ALL'))) = 'ALL'
          AND COALESCE(NULLIF(TRIM(academic_year), ''), '1st Year') = '1st Year'
          AND TRIM(semester) = 'Semester II'
          AND is_active = TRUE;
    END IF;

    SELECT COUNT(*)
    INTO v_dup_count
    FROM (
        SELECT
            UPPER(TRIM(branch_code)),
            UPPER(TRIM(section)),
            UPPER(TRIM(COALESCE(batch, 'ALL'))),
            COALESCE(NULLIF(TRIM(academic_year), ''), '1st Year'),
            TRIM(semester)
        FROM public.published_timetable_versions
        WHERE is_active = TRUE
        GROUP BY 1, 2, 3, 4, 5
        HAVING COUNT(*) > 1
    ) dups;

    IF v_dup_count > 0 THEN
        RAISE EXCEPTION 'DUPLICATE_ACTIVE_SCOPES_REMAIN: % scope(s) still contain multiple active versions.', v_dup_count;
    END IF;
END $$;

-- 2. Partial unique index enforcing at most ONE active version per normalized scope + batch
CREATE UNIQUE INDEX IF NOT EXISTS uq_published_timetable_one_active_per_scope
ON public.published_timetable_versions (
    UPPER(TRIM(branch_code)),
    UPPER(TRIM(section)),
    UPPER(TRIM(COALESCE(batch, 'ALL'))),
    COALESCE(NULLIF(TRIM(academic_year), ''), '1st Year'),
    TRIM(semester)
)
WHERE is_active = TRUE;

-- 3. Atomic single-scope publish RPC (serializes with batch RPC via xact advisory lock 88421001)
CREATE OR REPLACE FUNCTION public.publish_single_timetable_atomic(
    p_entry JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_version_id UUID;
    v_published_by UUID;
    v_branch_code VARCHAR(50);
    v_section VARCHAR(50);
    v_batch VARCHAR(20);
    v_academic_session VARCHAR(50);
    v_academic_year VARCHAR(50);
    v_semester VARCHAR(50);
    v_version_label VARCHAR(100);
    v_published_by_email VARCHAR(255);
    v_published_at TIMESTAMPTZ;
    v_timetable_data JSONB;
    v_slot_count INT;
    v_archive_all_batches BOOLEAN;
    v_archived_ids UUID[] := ARRAY[]::UUID[];
BEGIN
    IF p_entry IS NULL OR jsonb_typeof(p_entry) <> 'object' THEN
        RAISE EXCEPTION 'INVALID_ENTRY: Timetable payload object is required.';
    END IF;

    -- Serialize concurrent publish, batch import, activate, and rollback transactions
    PERFORM pg_advisory_xact_lock(88421001);

    v_version_id := (p_entry->>'id')::UUID;
    v_published_by := (p_entry->>'published_by')::UUID;
    v_branch_code := LEFT(UPPER(TRIM(COALESCE(p_entry->>'branch_code', ''))), 50);
    v_section := LEFT(UPPER(TRIM(COALESCE(p_entry->>'section', ''))), 50);
    v_batch := LEFT(UPPER(TRIM(COALESCE(p_entry->>'batch', 'ALL'))), 20);
    v_academic_session := LEFT(TRIM(COALESCE(p_entry->>'academic_session', '2026-27')), 50);
    v_academic_year := LEFT(COALESCE(NULLIF(TRIM(COALESCE(p_entry->>'academic_year', '')), ''), '1st Year'), 50);
    v_semester := LEFT(TRIM(COALESCE(p_entry->>'semester', '')), 50);
    v_version_label := LEFT(TRIM(COALESCE(p_entry->>'version_label', 'v-publish')), 100);
    v_published_by_email := LEFT(TRIM(COALESCE(p_entry->>'published_by_email', '')), 255);
    v_published_at := COALESCE((p_entry->>'published_at')::TIMESTAMPTZ, timezone('utc'::text, now()));
    v_timetable_data := p_entry->'timetable_data';
    v_slot_count := COALESCE((p_entry->>'slot_count')::INT, 0);
    v_archive_all_batches := (v_batch = 'ALL') AND COALESCE((p_entry->>'archive_all_batches')::BOOLEAN, TRUE);

    IF v_branch_code = '' OR v_section = '' OR v_academic_year = '' OR v_semester = '' THEN
        RAISE EXCEPTION 'INVALID_SCOPE: branch_code, section, academic_year, and semester are all required.';
    END IF;

    IF v_batch NOT IN ('ALL', 'P1', 'P2', 'P3', 'P4') THEN
        RAISE EXCEPTION 'INVALID_BATCH: Unsupported batch % for % %.', v_batch, v_branch_code, v_section;
    END IF;

    IF v_slot_count <= 0 OR v_timetable_data IS NULL OR jsonb_array_length(COALESCE(v_timetable_data->'slots', '[]'::jsonb)) = 0 THEN
        RAISE EXCEPTION 'EMPTY_SCHEDULE: Timetable must contain at least one valid slot.';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = v_published_by) THEN
        RAISE EXCEPTION 'INVALID_PUBLISHER_FK: Admin user ID % does not reference an existing auth.users record.', v_published_by;
    END IF;

    -- Lock all active rows in scope to serialize full ALL replacement vs batch overrides:
    -- - Complete ALL publish (v_archive_all_batches = TRUE) archives ALL batches (ALL/P1/P2/P3/P4).
    -- - Batch-specific (P1/P2) or explicit partial ALL archives ONLY batch = v_batch, keeping ALL fallback & sibling batches active.
    IF v_archive_all_batches THEN
        SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
        INTO v_archived_ids
        FROM (
            SELECT id
            FROM public.published_timetable_versions
            WHERE is_active = TRUE
              AND UPPER(TRIM(branch_code)) = v_branch_code
              AND UPPER(TRIM(section)) = v_section
              AND COALESCE(NULLIF(TRIM(academic_year), ''), '1st Year') = v_academic_year
              AND TRIM(semester) = v_semester
            FOR UPDATE
        ) locked_rows;
    ELSE
        PERFORM id
        FROM public.published_timetable_versions
        WHERE is_active = TRUE
          AND UPPER(TRIM(branch_code)) = v_branch_code
          AND UPPER(TRIM(section)) = v_section
          AND COALESCE(NULLIF(TRIM(academic_year), ''), '1st Year') = v_academic_year
          AND TRIM(semester) = v_semester
        FOR UPDATE;

        SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
        INTO v_archived_ids
        FROM public.published_timetable_versions
        WHERE is_active = TRUE
          AND UPPER(TRIM(branch_code)) = v_branch_code
          AND UPPER(TRIM(section)) = v_section
          AND UPPER(TRIM(COALESCE(batch, 'ALL'))) = v_batch
          AND COALESCE(NULLIF(TRIM(academic_year), ''), '1st Year') = v_academic_year
          AND TRIM(semester) = v_semester;
    END IF;

    IF COALESCE(array_length(v_archived_ids, 1), 0) > 0 THEN
        UPDATE public.published_timetable_versions
        SET is_active = FALSE,
            status = 'archived',
            updated_at = timezone('utc'::text, now())
        WHERE id = ANY(v_archived_ids);
    END IF;

    INSERT INTO public.published_timetable_versions (
        id,
        branch_code,
        section,
        batch,
        academic_session,
        academic_year,
        semester,
        version_label,
        published_by,
        published_by_email,
        published_at,
        timetable_data,
        slot_count,
        is_active,
        status
    ) VALUES (
        v_version_id,
        v_branch_code,
        v_section,
        v_batch,
        v_academic_session,
        v_academic_year,
        v_semester,
        v_version_label,
        v_published_by,
        v_published_by_email,
        v_published_at,
        v_timetable_data,
        v_slot_count,
        TRUE,
        'active'
    );

    RETURN jsonb_build_object(
        'success', TRUE,
        'version_id', v_version_id,
        'archived_ids', to_jsonb(v_archived_ids)
    );
END;
$$;

-- 4. Atomic version activation RPC (locks target + scope siblings before switching active flag)
CREATE OR REPLACE FUNCTION public.activate_timetable_version_atomic(
    p_version_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_target public.published_timetable_versions%ROWTYPE;
    v_target_batch VARCHAR(20);
    v_is_partial_all BOOLEAN := FALSE;
    v_archive_all_batches BOOLEAN := FALSE;
    v_archived_ids UUID[] := ARRAY[]::UUID[];
    v_target_slots INT;
BEGIN
    IF p_version_id IS NULL THEN
        RAISE EXCEPTION 'INVALID_VERSION_ID: version_id is required.';
    END IF;

    PERFORM pg_advisory_xact_lock(88421001);

    SELECT *
    INTO v_target
    FROM public.published_timetable_versions
    WHERE id = p_version_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'VERSION_NOT_FOUND: Timetable version % does not exist.', p_version_id;
    END IF;

    IF TRIM(COALESCE(v_target.branch_code, '')) = ''
       OR TRIM(COALESCE(v_target.section, '')) = ''
       OR TRIM(COALESCE(v_target.academic_year, '')) = ''
       OR TRIM(COALESCE(v_target.semester, '')) = '' THEN
        RAISE EXCEPTION 'INVALID_SCOPE: Target timetable version % has incomplete scope metadata.', p_version_id;
    END IF;

    v_target_slots := jsonb_array_length(COALESCE(v_target.timetable_data->'slots', '[]'::jsonb));
    IF v_target_slots = 0 THEN
        RAISE EXCEPTION 'EMPTY_SCHEDULE: Cannot activate timetable version % with zero slots.', p_version_id;
    END IF;

    v_target_batch := LEFT(UPPER(TRIM(COALESCE(v_target.batch, 'ALL'))), 20);
    IF v_target_batch NOT IN ('ALL', 'P1', 'P2', 'P3', 'P4') THEN
        RAISE EXCEPTION 'INVALID_BATCH: Target timetable version % has unsupported batch %.', p_version_id, v_target_batch;
    END IF;

    IF v_target_batch = 'ALL'
       AND jsonb_typeof(v_target.timetable_data->'_importBatch'->'scopesAffected') = 'array' THEN
        SELECT EXISTS (
            SELECT 1
            FROM jsonb_array_elements(v_target.timetable_data->'_importBatch'->'scopesAffected') AS sc
            WHERE (sc->>'versionId') = p_version_id::TEXT
              AND COALESCE(
                  (sc->>'archiveAllBatches')::BOOLEAN,
                  UPPER(TRIM(COALESCE(sc->>'importMode', ''))) <> 'MERGE_PARTIAL'
              ) = FALSE
        )
        INTO v_is_partial_all;
    END IF;

    v_archive_all_batches := (v_target_batch = 'ALL') AND NOT v_is_partial_all;

    -- Lock active scope rows; full ALL activation archives coexisting P1/P2 rows,
    -- while batch-specific (P1/P2) activation preserves ALL fallback and sibling batches.
    IF v_archive_all_batches THEN
        SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
        INTO v_archived_ids
        FROM (
            SELECT id
            FROM public.published_timetable_versions
            WHERE is_active = TRUE
              AND id <> p_version_id
              AND UPPER(TRIM(branch_code)) = UPPER(TRIM(v_target.branch_code))
              AND UPPER(TRIM(section)) = UPPER(TRIM(v_target.section))
              AND COALESCE(NULLIF(TRIM(academic_year), ''), '1st Year') = COALESCE(NULLIF(TRIM(v_target.academic_year), ''), '1st Year')
              AND TRIM(semester) = TRIM(v_target.semester)
            FOR UPDATE
        ) locked_others;
    ELSE
        PERFORM id
        FROM public.published_timetable_versions
        WHERE is_active = TRUE
          AND id <> p_version_id
          AND UPPER(TRIM(branch_code)) = UPPER(TRIM(v_target.branch_code))
          AND UPPER(TRIM(section)) = UPPER(TRIM(v_target.section))
          AND COALESCE(NULLIF(TRIM(academic_year), ''), '1st Year') = COALESCE(NULLIF(TRIM(v_target.academic_year), ''), '1st Year')
          AND TRIM(semester) = TRIM(v_target.semester)
        FOR UPDATE;

        SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
        INTO v_archived_ids
        FROM public.published_timetable_versions
        WHERE is_active = TRUE
          AND id <> p_version_id
          AND UPPER(TRIM(branch_code)) = UPPER(TRIM(v_target.branch_code))
          AND UPPER(TRIM(section)) = UPPER(TRIM(v_target.section))
          AND UPPER(TRIM(COALESCE(batch, 'ALL'))) = v_target_batch
          AND COALESCE(NULLIF(TRIM(academic_year), ''), '1st Year') = COALESCE(NULLIF(TRIM(v_target.academic_year), ''), '1st Year')
          AND TRIM(semester) = TRIM(v_target.semester);
    END IF;

    IF COALESCE(array_length(v_archived_ids, 1), 0) > 0 THEN
        UPDATE public.published_timetable_versions
        SET is_active = FALSE,
            status = 'archived',
            updated_at = timezone('utc'::text, now())
        WHERE id = ANY(v_archived_ids);
    END IF;

    UPDATE public.published_timetable_versions
    SET is_active = TRUE,
        status = 'active',
        updated_at = timezone('utc'::text, now())
    WHERE id = p_version_id;

    RETURN jsonb_build_object(
        'success', TRUE,
        'version_id', p_version_id,
        'archived_ids', to_jsonb(v_archived_ids)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.publish_single_timetable_atomic(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.publish_single_timetable_atomic(JSONB) TO service_role;

REVOKE ALL ON FUNCTION public.activate_timetable_version_atomic(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_timetable_version_atomic(UUID) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
