-- ==============================================================================
-- AttendX University-Wide PDF Timetable Atomic Publish & Safe Rollback RPCs
-- Migration: 20261201000100_atomic_pdf_timetable_rpc.sql
--
-- Provides true single-transaction ACID guarantees for:
-- 1. publish_university_pdf_batch_atomic: serializes concurrent publishes via
--    advisory lock, validates publisher FK in auth.users, supports ALL vs
--    batch-specific (P1/P2/P3/P4) coexistence, verifies active-scope snapshots,
--    archives only targeted active rows, and inserts new versions atomically.
-- 2. rollback_university_pdf_batch_atomic: serializes concurrent rollbacks,
--    verifies each affected scope's current active state across ALL/batch
--    coexistence rules, strictly validates every previousVersionId /
--    previousVersionIds candidate against affected scope + batch + archive
--    provenance (rejecting unrelated, newer, active, or different-scope IDs),
--    enforces idempotency, and atomically restores exact prior versions.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.publish_university_pdf_batch_atomic(
    p_entries JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_entry JSONB;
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
    v_expected_ids UUID[];
    v_current_active_ids UUID[];
    v_unexpected_id UUID;
    v_created_ids UUID[] := ARRAY[]::UUID[];
    v_seen_batch_scopes TEXT[] := ARRAY[]::TEXT[];
    v_seen_full_scopes TEXT[] := ARRAY[]::TEXT[];
    v_base_scope_key TEXT;
    v_batch_scope_key TEXT;
BEGIN
    IF p_entries IS NULL OR jsonb_typeof(p_entries) <> 'array' OR jsonb_array_length(p_entries) = 0 THEN
        RAISE EXCEPTION 'EMPTY_BATCH: At least one timetable entry is required.';
    END IF;

    -- Serialize concurrent university-wide publish / rollback operations
    PERFORM pg_advisory_xact_lock(88421001);

    FOR v_entry IN SELECT * FROM jsonb_array_elements(p_entries)
    LOOP
        v_version_id := (v_entry->>'id')::UUID;
        v_published_by := (v_entry->>'published_by')::UUID;
        v_branch_code := LEFT(TRIM(COALESCE(v_entry->>'branch_code', '')), 50);
        v_section := LEFT(TRIM(COALESCE(v_entry->>'section', '')), 50);
        v_batch := LEFT(UPPER(TRIM(COALESCE(v_entry->>'batch', 'ALL'))), 20);
        v_academic_session := LEFT(TRIM(COALESCE(v_entry->>'academic_session', '2026-27')), 50);
        v_academic_year := LEFT(TRIM(COALESCE(v_entry->>'academic_year', '1st Year')), 50);
        v_semester := LEFT(TRIM(COALESCE(v_entry->>'semester', 'Semester I')), 50);
        v_version_label := LEFT(TRIM(COALESCE(v_entry->>'version_label', 'pdf-import')), 100);
        v_published_by_email := LEFT(TRIM(COALESCE(v_entry->>'published_by_email', '')), 255);
        v_published_at := COALESCE((v_entry->>'published_at')::TIMESTAMPTZ, timezone('utc'::text, now()));
        v_timetable_data := v_entry->'timetable_data';
        v_slot_count := COALESCE((v_entry->>'slot_count')::INT, 0);
        v_archive_all_batches := COALESCE((v_entry->>'archive_all_batches')::BOOLEAN, FALSE);

        IF v_branch_code = '' OR v_section = '' OR v_academic_year = '' OR v_semester = '' THEN
            RAISE EXCEPTION 'INVALID_SCOPE: branch_code, section, academic_year, and semester are all required.';
        END IF;

        IF v_batch NOT IN ('ALL', 'P1', 'P2', 'P3', 'P4') THEN
            RAISE EXCEPTION 'INVALID_BATCH: Unsupported batch % for % %.', v_batch, v_branch_code, v_section;
        END IF;

        v_base_scope_key := LOWER(v_academic_year) || '|' || LOWER(v_semester) || '|' || UPPER(v_branch_code) || '|' || UPPER(v_section);
        v_batch_scope_key := v_base_scope_key || '|' || v_batch;

        IF v_batch_scope_key = ANY(v_seen_batch_scopes) THEN
            RAISE EXCEPTION 'DUPLICATE_SCOPE_IN_BATCH: Duplicate timetable scope detected in batch for % % % % (%).',
                v_academic_year, v_semester, v_branch_code, v_section, v_batch;
        END IF;
        IF v_archive_all_batches AND v_base_scope_key = ANY(v_seen_full_scopes) THEN
            RAISE EXCEPTION 'CONFLICTING_SCOPE_IN_BATCH: Full-scope replacement cannot be mixed with another entry for % % % % in one batch.',
                v_academic_year, v_semester, v_branch_code, v_section;
        END IF;
        v_seen_batch_scopes := array_append(v_seen_batch_scopes, v_batch_scope_key);
        v_seen_full_scopes := array_append(v_seen_full_scopes, v_base_scope_key);

        -- Enforce genuine auth.users foreign-key identity before insert
        IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = v_published_by) THEN
            RAISE EXCEPTION 'INVALID_PUBLISHER_FK: Admin user ID % does not reference an existing auth.users record.', v_published_by;
        END IF;

        SELECT COALESCE(array_agg(elem::UUID), ARRAY[]::UUID[])
        INTO v_expected_ids
        FROM jsonb_array_elements_text(COALESCE(v_entry->'matching_active_ids', '[]'::jsonb)) AS elem;

        -- Lock active rows scoped appropriately:
        -- - Full REPLACE_SCOPE (archive_all_batches = TRUE) locks & archives all batches in scope.
        -- - Partial / batch-specific updates lock all scope rows to check concurrency while targeting only v_batch.
        IF v_archive_all_batches THEN
            SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
            INTO v_current_active_ids
            FROM (
                SELECT id
                FROM public.published_timetable_versions
                WHERE is_active = TRUE
                  AND UPPER(branch_code) = UPPER(v_branch_code)
                  AND UPPER(section) = UPPER(v_section)
                  AND COALESCE(academic_year, '1st Year') = v_academic_year
                  AND semester = v_semester
                FOR UPDATE
            ) locked_rows;
        ELSE
            -- Lock all active rows in scope to prevent concurrent ALL overwrite while archiving only batch = v_batch
            PERFORM id
            FROM public.published_timetable_versions
            WHERE is_active = TRUE
              AND UPPER(branch_code) = UPPER(v_branch_code)
              AND UPPER(section) = UPPER(v_section)
              AND COALESCE(academic_year, '1st Year') = v_academic_year
              AND semester = v_semester
            FOR UPDATE;

            SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
            INTO v_current_active_ids
            FROM public.published_timetable_versions
            WHERE is_active = TRUE
              AND UPPER(branch_code) = UPPER(v_branch_code)
              AND UPPER(section) = UPPER(v_section)
              AND COALESCE(academic_year, '1st Year') = v_academic_year
              AND semester = v_semester
              AND UPPER(batch) = v_batch;
        END IF;

        -- Abort cleanly if another admin published a newer version concurrently for the targeted scope/batch
        SELECT id
        INTO v_unexpected_id
        FROM unnest(v_current_active_ids) AS id
        WHERE NOT (id = ANY(v_expected_ids))
        LIMIT 1;

        IF v_unexpected_id IS NOT NULL THEN
            RAISE EXCEPTION 'CONCURRENT_MODIFICATION: Scope % % (% % batch %) was modified concurrently by version %. Refresh and retry.',
                v_branch_code, v_section, v_academic_year, v_semester, v_batch, v_unexpected_id;
        END IF;

        IF COALESCE(array_length(v_current_active_ids, 1), 0) > 0 THEN
            UPDATE public.published_timetable_versions
            SET is_active = FALSE,
                status = 'archived',
                updated_at = timezone('utc'::text, now())
            WHERE id = ANY(v_current_active_ids);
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

        v_created_ids := array_append(v_created_ids, v_version_id);
    END LOOP;

    RETURN jsonb_build_object(
        'success', TRUE,
        'version_ids', to_jsonb(v_created_ids)
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.rollback_university_pdf_batch_atomic(
    p_batch_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_batch_rows UUID[];
    v_batch_record JSONB;
    v_scope JSONB;
    v_imported_row RECORD;
    v_prev_row RECORD;
    v_imported_id UUID;
    v_prev_id UUID;
    v_branch_code VARCHAR(50);
    v_section VARCHAR(50);
    v_batch VARCHAR(20);
    v_academic_year VARCHAR(50);
    v_semester VARCHAR(50);
    v_import_mode VARCHAR(30);
    v_archive_all_batches BOOLEAN;
    v_same_batch_active_ids UUID[];
    v_all_active_ids UUID[];
    v_newer_conflict_id UUID;
    v_candidate_ids UUID[];
    v_scope_matched BOOLEAN;
    v_restore_ids UUID[] := ARRAY[]::UUID[];
    v_restore_keys TEXT[] := ARRAY[]::TEXT[];
    v_restore_key TEXT;
    v_archived_count INT := 0;
    v_restored_count INT := 0;
    v_already_rolled_back BOOLEAN := FALSE;
BEGIN
    IF p_batch_id IS NULL OR TRIM(p_batch_id) = '' THEN
        RAISE EXCEPTION 'INVALID_BATCH_ID: batchId is required.';
    END IF;

    -- Serialize concurrent publish / rollback requests
    PERFORM pg_advisory_xact_lock(88421001);

    SELECT
        COALESCE(array_agg(id), ARRAY[]::UUID[]),
        bool_or(COALESCE(timetable_data->'_importBatch'->>'status', '') = 'rolled_back')
    INTO v_batch_rows, v_already_rolled_back
    FROM (
        SELECT id, timetable_data
        FROM public.published_timetable_versions
        WHERE timetable_data->'_importBatch'->>'batchId' = p_batch_id
        FOR UPDATE
    ) locked_batch;

    IF COALESCE(array_length(v_batch_rows, 1), 0) = 0 THEN
        RAISE EXCEPTION 'BATCH_NOT_FOUND: Import batch % does not exist.', p_batch_id;
    END IF;

    IF v_already_rolled_back THEN
        RAISE EXCEPTION 'ALREADY_ROLLED_BACK: Import batch % has already been rolled back.', p_batch_id;
    END IF;

    SELECT timetable_data->'_importBatch'
    INTO v_batch_record
    FROM public.published_timetable_versions
    WHERE id = v_batch_rows[1];

    IF v_batch_record->'scopesAffected' IS NULL OR jsonb_array_length(v_batch_record->'scopesAffected') = 0 THEN
        RAISE EXCEPTION 'INVALID_BATCH_METADATA: Batch % has no affected scopes metadata.', p_batch_id;
    END IF;

    -- 1. Verify every affected scope is still active and has NOT been superseded by newer imports
    FOR v_scope IN SELECT * FROM jsonb_array_elements(v_batch_record->'scopesAffected')
    LOOP
        v_imported_id := (v_scope->>'versionId')::UUID;
        v_prev_id := NULLIF(TRIM(COALESCE(v_scope->>'previousVersionId', '')), '')::UUID;
        v_branch_code := TRIM(COALESCE(v_scope->>'branchCode', ''));
        v_section := TRIM(COALESCE(v_scope->>'section', ''));
        v_batch := UPPER(TRIM(COALESCE(v_scope->>'batch', 'ALL')));
        v_academic_year := TRIM(COALESCE(v_scope->>'academicYear', '1st Year'));
        v_semester := TRIM(COALESCE(v_scope->>'semester', 'Semester I'));
        v_import_mode := UPPER(TRIM(COALESCE(v_scope->>'importMode', 'REPLACE_SCOPE')));
        v_archive_all_batches := COALESCE(
            (v_scope->>'archiveAllBatches')::BOOLEAN,
            (v_batch = 'ALL' AND v_import_mode = 'REPLACE_SCOPE')
        );

        SELECT id, branch_code, section, batch, academic_year, semester, published_at, created_at, is_active
        INTO v_imported_row
        FROM public.published_timetable_versions
        WHERE id = v_imported_id AND id = ANY(v_batch_rows);

        IF NOT FOUND THEN
            RAISE EXCEPTION 'INVALID_BATCH_SCOPE: Version % is not part of batch %.', v_imported_id, p_batch_id;
        END IF;

        IF UPPER(v_imported_row.branch_code) <> UPPER(v_branch_code)
           OR UPPER(v_imported_row.section) <> UPPER(v_section)
           OR COALESCE(v_imported_row.academic_year, '1st Year') <> v_academic_year
           OR v_imported_row.semester <> v_semester
           OR UPPER(v_imported_row.batch) <> v_batch THEN
            RAISE EXCEPTION 'TAMPERED_SCOPE_METADATA: Batch scope metadata does not match stored version %.', v_imported_id;
        END IF;

        -- Lock all currently active rows for this (branch, section, year, semester)
        SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
        INTO v_all_active_ids
        FROM (
            SELECT id
            FROM public.published_timetable_versions
            WHERE is_active = TRUE
              AND UPPER(branch_code) = UPPER(v_branch_code)
              AND UPPER(section) = UPPER(v_section)
              AND COALESCE(academic_year, '1st Year') = v_academic_year
              AND semester = v_semester
            FOR UPDATE
        ) locked_all_batches;

        SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
        INTO v_same_batch_active_ids
        FROM public.published_timetable_versions
        WHERE id = ANY(v_all_active_ids)
          AND UPPER(batch) = v_batch;

        -- Targeted batch must still point solely to this batch's version
        IF COALESCE(array_length(v_same_batch_active_ids, 1), 0) <> 1 OR v_same_batch_active_ids[1] <> v_imported_id THEN
            RAISE EXCEPTION 'STALE_ROLLBACK_BLOCKED: Scope % % (% % batch %) is no longer pointing solely to batch version %. Subsequent updates or manual changes exist.',
                v_branch_code, v_section, v_academic_year, v_semester, v_batch, v_imported_id;
        END IF;

        IF v_archive_all_batches THEN
            -- Full REPLACE_SCOPE owned ALL batches: any coexisting active row makes rollback stale
            IF COALESCE(array_length(v_all_active_ids, 1), 0) <> 1 OR v_all_active_ids[1] <> v_imported_id THEN
                RAISE EXCEPTION 'STALE_ROLLBACK_BLOCKED: Scope % % (% %) has newer or coexisting batch versions since this full-scope replacement.',
                    v_branch_code, v_section, v_academic_year, v_semester;
            END IF;
        ELSIF v_batch = 'ALL' THEN
            -- Coexisting older P1/P2 rows are allowed during partial ALL merge, but newer post-batch updates supersede
            SELECT id
            INTO v_newer_conflict_id
            FROM public.published_timetable_versions
            WHERE id = ANY(v_all_active_ids)
              AND id <> v_imported_id
              AND (published_at > v_imported_row.published_at OR created_at > v_imported_row.created_at)
            LIMIT 1;

            IF v_newer_conflict_id IS NOT NULL THEN
                RAISE EXCEPTION 'STALE_ROLLBACK_BLOCKED: Scope % % (% %) has newer active version % published after this partial import.',
                    v_branch_code, v_section, v_academic_year, v_semester, v_newer_conflict_id;
            END IF;
        ELSE
            -- Batch-specific (e.g. P1): sibling P2 stays untouched; reject only if a NEWER full ALL superseded it
            SELECT id
            INTO v_newer_conflict_id
            FROM public.published_timetable_versions
            WHERE id = ANY(v_all_active_ids)
              AND id <> v_imported_id
              AND UPPER(batch) = 'ALL'
              AND (published_at > v_imported_row.published_at OR created_at > v_imported_row.created_at)
            LIMIT 1;

            IF v_newer_conflict_id IS NOT NULL THEN
                RAISE EXCEPTION 'STALE_ROLLBACK_BLOCKED: Scope % % (% % batch %) was superseded by newer full-section version %.',
                    v_branch_code, v_section, v_academic_year, v_semester, v_batch, v_newer_conflict_id;
            END IF;
        END IF;

        -- Build strict candidate restore ID list ONLY from this scope's archivedPreviousIds / previousVersionId
        SELECT COALESCE(array_agg(elem::UUID), ARRAY[]::UUID[])
        INTO v_candidate_ids
        FROM jsonb_array_elements_text(
            CASE
                WHEN v_scope->'archivedPreviousIds' IS NOT NULL AND jsonb_typeof(v_scope->'archivedPreviousIds') = 'array'
                    THEN v_scope->'archivedPreviousIds'
                WHEN v_prev_id IS NOT NULL
                    THEN jsonb_build_array(v_prev_id::TEXT)
                ELSE '[]'::jsonb
            END
        ) AS elem;

        FOREACH v_prev_id IN ARRAY v_candidate_ids
        LOOP
            SELECT id, branch_code, section, batch, academic_year, semester, is_active, status, published_at, created_at, updated_at
            INTO v_prev_row
            FROM public.published_timetable_versions
            WHERE id = v_prev_id
            FOR UPDATE;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'MISSING_PRIOR_VERSION: Prior version % for % % can no longer be restored because it was deleted.',
                    v_prev_id, v_branch_code, v_section;
            END IF;

            IF v_prev_row.id = ANY(v_batch_rows) THEN
                RAISE EXCEPTION 'INVALID_PRIOR_VERSION: Version % was created by this same batch and cannot be restored as prior state.',
                    v_prev_id;
            END IF;

            IF UPPER(v_prev_row.branch_code) <> UPPER(v_branch_code)
               OR UPPER(v_prev_row.section) <> UPPER(v_section)
               OR COALESCE(v_prev_row.academic_year, '1st Year') <> v_academic_year
               OR v_prev_row.semester <> v_semester THEN
                RAISE EXCEPTION 'INVALID_PRIOR_SCOPE: Prior version % belongs to % % (% % batch %), not affected scope % % (% %).',
                    v_prev_id, v_prev_row.branch_code, v_prev_row.section, v_prev_row.academic_year, v_prev_row.semester, v_prev_row.batch,
                    v_branch_code, v_section, v_academic_year, v_semester;
            END IF;

            IF NOT v_archive_all_batches AND UPPER(v_prev_row.batch) <> v_batch THEN
                RAISE EXCEPTION 'INVALID_PRIOR_BATCH: Partial/batch-specific rollback for batch % cannot reactivate version % (batch %).',
                    v_batch, v_prev_id, v_prev_row.batch;
            END IF;

            IF v_prev_row.is_active = TRUE OR COALESCE(v_prev_row.status, 'archived') <> 'archived' THEN
                RAISE EXCEPTION 'INVALID_PRIOR_STATE: Prior version % is not in archived state (is_active=%, status=%).',
                    v_prev_id, v_prev_row.is_active, v_prev_row.status;
            END IF;

            IF v_prev_row.published_at > v_imported_row.published_at OR v_prev_row.created_at > v_imported_row.created_at THEN
                RAISE EXCEPTION 'INVALID_PRIOR_TIMESTAMP: Candidate version % is newer than imported version %.',
                    v_prev_id, v_imported_id;
            END IF;

            -- Verify the prior version was archived at the time of this batch's publish transaction
            IF v_prev_row.updated_at IS NOT NULL
               AND ABS(EXTRACT(EPOCH FROM (v_prev_row.updated_at - v_imported_row.created_at))) > 10 THEN
                RAISE EXCEPTION 'INVALID_PRIOR_PROVENANCE: Version % was not archived during batch % publish transaction.',
                    v_prev_id, p_batch_id;
            END IF;

            -- Prevent restoring duplicate active rows for the same (scope, batch) OR colliding with surviving sibling active batch
            v_restore_key := LOWER(v_academic_year) || '|' || LOWER(v_semester) || '|' || UPPER(v_branch_code) || '|' || UPPER(v_section) || '|' || UPPER(v_prev_row.batch);
            IF v_restore_key = ANY(v_restore_keys) THEN
                RAISE EXCEPTION 'DUPLICATE_PRIOR_RESTORE: Multiple prior versions target the same scope and batch (%).', v_restore_key;
            END IF;
            IF NOT v_archive_all_batches AND UPPER(v_prev_row.batch) <> v_batch AND (
                SELECT EXISTS (
                    SELECT 1 FROM unnest(v_all_active_ids) AS aid
                    JOIN public.published_timetable_versions av ON av.id = aid
                    WHERE UPPER(av.batch) = UPPER(v_prev_row.batch)
                )
            ) THEN
                RAISE EXCEPTION 'COEXISTING_BATCH_CONFLICT: Prior version % conflicts with active sibling batch version.', v_prev_id;
            END IF;

            v_restore_keys := array_append(v_restore_keys, v_restore_key);
            IF NOT (v_prev_id = ANY(v_restore_ids)) THEN
                v_restore_ids := array_append(v_restore_ids, v_prev_id);
            END IF;
        END LOOP;
    END LOOP;

    -- 2. Strict defensive check on top-level previousVersionIds array:
    --    Every ID in previousVersionIds must also map to an affected scope in this batch and be in v_restore_ids
    --    (reject tampered / unrelated / different-scope / newer IDs instead of restoring or silently passing).
    FOR v_prev_id IN
        SELECT elem::UUID
        FROM jsonb_array_elements_text(COALESCE(v_batch_record->'previousVersionIds', '[]'::jsonb)) AS elem
    LOOP
        IF v_prev_id = ANY(v_restore_ids) THEN
            CONTINUE;
        END IF;

        -- Lock and validate whether it legitimately belongs to a full-scope REPLACE_SCOPE entry in scopesAffected
        SELECT id, branch_code, section, batch, academic_year, semester, is_active, status, published_at, created_at, updated_at
        INTO v_prev_row
        FROM public.published_timetable_versions
        WHERE id = v_prev_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'MISSING_PRIOR_VERSION: Unscoped prior version % in previousVersionIds does not exist.', v_prev_id;
        END IF;

        v_scope_matched := FALSE;
        FOR v_scope IN SELECT * FROM jsonb_array_elements(v_batch_record->'scopesAffected')
        LOOP
            v_imported_id := (v_scope->>'versionId')::UUID;
            v_batch := UPPER(TRIM(COALESCE(v_scope->>'batch', 'ALL')));
            v_import_mode := UPPER(TRIM(COALESCE(v_scope->>'importMode', 'REPLACE_SCOPE')));
            v_archive_all_batches := COALESCE(
                (v_scope->>'archiveAllBatches')::BOOLEAN,
                (v_batch = 'ALL' AND v_import_mode = 'REPLACE_SCOPE')
            );

            IF UPPER(v_prev_row.branch_code) = UPPER(TRIM(COALESCE(v_scope->>'branchCode', '')))
               AND UPPER(v_prev_row.section) = UPPER(TRIM(COALESCE(v_scope->>'section', '')))
               AND COALESCE(v_prev_row.academic_year, '1st Year') = TRIM(COALESCE(v_scope->>'academicYear', '1st Year'))
               AND v_prev_row.semester = TRIM(COALESCE(v_scope->>'semester', 'Semester I'))
               AND (v_archive_all_batches OR UPPER(v_prev_row.batch) = v_batch) THEN
                SELECT published_at, created_at INTO v_imported_row FROM public.published_timetable_versions WHERE id = v_imported_id;
                IF v_prev_row.id <> ANY(v_batch_rows)
                   AND v_prev_row.is_active = FALSE
                   AND COALESCE(v_prev_row.status, 'archived') = 'archived'
                   AND v_prev_row.published_at <= v_imported_row.published_at
                   AND v_prev_row.created_at <= v_imported_row.created_at
                   AND (
                       v_prev_row.updated_at IS NULL
                       OR ABS(EXTRACT(EPOCH FROM (v_prev_row.updated_at - v_imported_row.created_at))) <= 10
                   ) THEN
                    v_scope_matched := TRUE;
                    EXIT;
                END IF;
            END IF;
        END LOOP;

        IF NOT v_scope_matched THEN
            RAISE EXCEPTION 'INVALID_PRIOR_VERSION: previousVersionIds entry % does not belong to an exact affected scope archived by batch %.',
                v_prev_id, p_batch_id;
        END IF;

        v_restore_key := LOWER(COALESCE(v_prev_row.academic_year, '1st Year')) || '|' || LOWER(v_prev_row.semester) || '|' || UPPER(v_prev_row.branch_code) || '|' || UPPER(v_prev_row.section) || '|' || UPPER(v_prev_row.batch);
        IF v_restore_key = ANY(v_restore_keys) THEN
            RAISE EXCEPTION 'DUPLICATE_PRIOR_RESTORE: Multiple prior versions target the same scope and batch (%).', v_restore_key;
        END IF;
        IF EXISTS (
            SELECT 1
            FROM public.published_timetable_versions av
            WHERE av.is_active = TRUE
              AND av.id <> ALL(v_batch_rows)
              AND UPPER(av.branch_code) = UPPER(v_prev_row.branch_code)
              AND UPPER(av.section) = UPPER(v_prev_row.section)
              AND COALESCE(av.academic_year, '1st Year') = COALESCE(v_prev_row.academic_year, '1st Year')
              AND av.semester = v_prev_row.semester
              AND UPPER(av.batch) = UPPER(v_prev_row.batch)
        ) THEN
            RAISE EXCEPTION 'COEXISTING_BATCH_CONFLICT: Prior version % conflicts with an active version for the same scope and batch.', v_prev_id;
        END IF;

        v_restore_keys := array_append(v_restore_keys, v_restore_key);
        v_restore_ids := array_append(v_restore_ids, v_prev_id);
    END LOOP;

    -- 3. Atomically archive all versions created in this batch and restore only verified prior versions
    UPDATE public.published_timetable_versions
    SET is_active = FALSE,
        status = 'archived',
        timetable_data = jsonb_set(timetable_data, '{_importBatch,status}', '"rolled_back"'::jsonb, TRUE),
        updated_at = timezone('utc'::text, now())
    WHERE id = ANY(v_batch_rows);

    GET DIAGNOSTICS v_archived_count = ROW_COUNT;

    IF COALESCE(array_length(v_restore_ids, 1), 0) > 0 THEN
        UPDATE public.published_timetable_versions
        SET is_active = TRUE,
            status = 'active',
            updated_at = timezone('utc'::text, now())
        WHERE id = ANY(v_restore_ids);
        GET DIAGNOSTICS v_restored_count = ROW_COUNT;
    END IF;

    RETURN jsonb_build_object(
        'success', TRUE,
        'archived_count', v_archived_count,
        'restored_count', v_restored_count
    );
END;
$$;

REVOKE ALL ON FUNCTION public.publish_university_pdf_batch_atomic(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.publish_university_pdf_batch_atomic(JSONB) TO service_role;

REVOKE ALL ON FUNCTION public.rollback_university_pdf_batch_atomic(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rollback_university_pdf_batch_atomic(TEXT) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
