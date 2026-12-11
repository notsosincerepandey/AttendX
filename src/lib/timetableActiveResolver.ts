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
 * Unified Precedence Policy:
 * 1. Filters to `isActive && status !== "archived"` matching branchCode + section + academicYear.
 * 2. Excludes rows belonging exclusively to another practical batch (`v.batch` must be `"ALL"` or `studentBatch`).
 * 3. Matches requested semester strictly when available (falling back within the same academic year).
 * 4. Prefers exact active student-batch override (`v.batch === studentBatch`, when `studentBatch !== "ALL"`)
 *    over the generic `"ALL"` fallback; breaks ties within the same specificity tier newest-first by `publishedAt`.
 *    (Complete `"ALL"` publishes/activations archive coexisting batch rows so `"ALL"` takes effect cleanly.)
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
    // Active batch-specific override takes precedence over active "ALL" fallback
    const aSpec = studentBatch !== "ALL" && (a.batch || "ALL").trim().toUpperCase() === studentBatch ? 1 : 0;
    const bSpec = studentBatch !== "ALL" && (b.batch || "ALL").trim().toUpperCase() === studentBatch ? 1 : 0;
    if (bSpec !== aSpec) return bSpec - aSpec;

    const tA = new Date(a.publishedAt || 0).getTime();
    const tB = new Date(b.publishedAt || 0).getTime();
    return tB - tA;
  });

  return sorted[0] || null;
}
