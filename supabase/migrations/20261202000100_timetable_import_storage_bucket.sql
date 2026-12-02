-- ==============================================================================
-- AttendX University-Wide PDF Timetable Private Storage Bucket
-- Migration: 20261202000100_timetable_import_storage_bucket.sql
--
-- Creates a strictly PRIVATE bucket (`timetable-imports`) for direct browser-to-
-- Supabase signed uploads of university timetable PDFs (> 4 MB serverless limit).
--
-- Security model:
-- 1. Bucket is private (`public = FALSE`), MIME-restricted to `application/pdf`,
--    and size-bounded to 50 MB (52,428,800 bytes).
-- 2. NO permissive policies on `storage.objects` are granted to `anon`,
--    `authenticated`, or `public`. Students and anonymous callers cannot list,
--    read, upload, replace, or delete objects in this bucket.
-- 3. Only verified Administrators calling the server `/init` endpoint receive a
--    single-object signed upload URL (upsert = FALSE, unique UUID path).
-- 4. Server `service_role` downloads the PDF for extraction and deletes the
--    temporary object immediately afterward (and on abort/cleanup).
-- ==============================================================================

BEGIN;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'timetable-imports',
    'timetable-imports',
    FALSE,
    52428800,
    ARRAY['application/pdf']::text[]
)
ON CONFLICT (id) DO UPDATE
SET public = FALSE,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

COMMIT;
