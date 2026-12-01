import { PublishedTimetableVersion } from "@/types";
import { normalizeSection } from "@/data/extractedTimetables";
import { defaultSemesterForYear } from "@/lib/studentImportTypes";

export interface ActiveTimetableQueryContext {
  academicYear?: string;
  semester?: string;
  branchCode: string;
  section: string;
  batch?: string;
}

/**
 * Deterministically selects the single authoritative active timetable version
 * when multiple published records exist for the same branch/section/year.
 *
 * Precedence:
 * 1. Filters to `isActive && status !== "archived"` matching branchCode + section + academicYear.
 * 2. Matches requested semester strictly when available (defaulting from academicYear).
 *    Never mixes another batch-exclusive row (e.g. P2_ONLY when student is P1).
 * 3. Orders candidates newest-first by `publishedAt` and prefers exact student batch
 *    (`v.batch === studentBatch`) if published at or after `"ALL"`, otherwise `"ALL"`.
 */
export function selectActivePublishedTimetable(
  versions: PublishedTimetableVersion[],
  context: ActiveTimetableQueryContext
): PublishedTimetableVersion | null {
  const branchCode = (context.branchCode || "").trim().toUpperCase();
  const normSection = normalizeSection(context.section);
  const academicYear = (context.academicYear || "1st Year").trim();
  const expectedSemester = (context.semester || defaultSemesterForYear(academicYear)).trim();
  const studentBatch = (context.batch || "ALL").trim().toUpperCase();

  const scopeMatches = versions.filter(
    (v) =>
      v.isActive &&
      v.status !== "archived" &&
      (v.branchCode || "").trim().toUpperCase() === branchCode &&
      normalizeSection(v.section) === normSection &&
      (v.academicYear || "1st Year").trim() === academicYear
  );

  if (scopeMatches.length === 0) return null;

  // Exclude records belonging exclusively to a DIFFERENT practical batch
  const batchCompatible = scopeMatches.filter((v) => {
    const vBatch = (v.batch || "ALL").trim().toUpperCase();
    return vBatch === "ALL" || (studentBatch !== "ALL" && vBatch === studentBatch);
  });

  if (batchCompatible.length === 0) return null;

  // Prioritize exact semester match over legacy/untagged semester rows
  const exactSemMatches = batchCompatible.filter(
    (v) => (v.semester || "").trim().toLowerCase() === expectedSemester.toLowerCase()
  );
  const pool = exactSemMatches.length > 0 ? exactSemMatches : batchCompatible;

  const sorted = [...pool].sort((a, b) => {
    const tA = new Date(a.publishedAt || 0).getTime();
    const tB = new Date(b.publishedAt || 0).getTime();
    if (tB !== tA) return tB - tA;
    // Tie-breaker: specific student batch takes precedence over "ALL", then "ALL" over anything else
    const aSpec = (a.batch || "ALL").toUpperCase() === studentBatch ? 1 : 0;
    const bSpec = (b.batch || "ALL").toUpperCase() === studentBatch ? 1 : 0;
    return bSpec - aSpec;
  });

  return sorted[0] || null;
}
