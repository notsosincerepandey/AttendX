export type AttendanceStatus = "PRESENT" | "ABSENT" | "CANCELLED" | "PENDING";
export type AttendanceCategory = "Theory" | "Lab" | "Tutorial";
export type UserRole = "admin" | "class_admin" | "student";

export interface UserAccount {
  id: string;
  fullName: string;
  email: string;
  rollNumber?: string;
  enrollmentNumber?: string;
  fatherName?: string;
  password?: string;
  role: UserRole;
  university?: string;
  degree: string;
  branch: string;
  branchCode: string;
  section: string;
  batch: string; // "P1", "P2", "P3", "P4", "T1", "T2"
  semester: string;
  academicSession: string;
  academicYear?: string; // "1st Year" | "2nd Year" | "3rd Year" | "4th Year"
  academicSessionId?: string;
  universityId?: string;
  attendanceThreshold: number; // default 75
  activeTimetableId: string;
  managedBranchCode?: string; // For Class Admins
  managedSection?: string; // For Class Admins
  managedBatch?: string; // For Batch-restricted Class Admins
  requiresPasswordChange?: boolean;
  passwordChangeConsumed?: boolean;
  status?: string; // "ACTIVE" | "DEACTIVATED" | "SUSPENDED"
  isActive?: boolean;
  isDemo?: boolean;
}

export interface StudentDirectoryItem {
  id: string;
  userId: string;
  fullName: string;
  email: string;
  rollNumber?: string;
  enrollmentNumber?: string;
  fatherName?: string;
  branchCode?: string;
  branchName?: string;
  section?: string;
  batch?: string;
  academicSession?: string;
  academicYear?: string;
  semester?: string;
  role: UserRole;
  managedBranchCode?: string;
  managedSection?: string;
  managedBatch?: string;
  isActive: boolean;
  status?: string;
  createdAt?: string;
  isDemo?: boolean;
}

export interface CreateSingleStudentInput {
  fullName: string;
  rollNumber: string;
  enrollmentNumber?: string;
  fatherName?: string;
  email?: string;
  branchCode: string;
  academicYear?: string;
  semester?: string;
  academicSession?: string;
  section: string;
  batch?: string;
  password?: string;
  status?: "ACTIVE" | "INACTIVE";
  requiresPasswordChange?: boolean;
  isDemo?: boolean;
}

export interface PublishedTimetableVersion {
  id: string;
  branchCode: string;
  section: string;
  batch: string;
  academicSession: string;
  academicYear?: string;
  semester: string;
  versionLabel: string;
  publishedBy: string;
  publishedByEmail: string;
  publishedAt: string;
  timetableData: any;
  slotCount: number;
  isActive: boolean;
  status?: "active" | "archived" | "draft";
}

export interface PeriodDefinition {
  period: number;
  name: string;
  startTime: string;
  endTime: string;
  isLunch: boolean;
}

export interface TimetableSubject {
  code: string;
  name: string;
  credits: string;
  faculty: string;
}

export interface TimetableSlot {
  id?: string;
  day: string; // "Monday", "Tuesday", etc.
  period: number; // 1 to 12
  subjectCode: string;
  subjectName: string;
  category: AttendanceCategory;
  batch: string; // "ALL" | "P1" | "P2" | "P3" | "P4" | "T1" | "T2"
  room: string;
  faculty?: string;
  startTime?: string;
  endTime?: string;
  // Date-specific & One-time modifications
  isOneTime?: boolean; // true if this is an extra/one-time class
  specificDate?: string; // "YYYY-MM-DD" if this class is on a specific date
  occurrenceId?: string; // unique occurrence identifier
  overrideId?: string; // reference to DateSpecificOverride
  originalSlotId?: string; // if rescheduled from a recurring slot
  status?: "SCHEDULED" | "CANCELLED" | "RESCHEDULED";
}

export type DateOverrideType = "EXTRA_CLASS" | "CANCEL_OCCURRENCE" | "RESCHEDULE_OCCURRENCE";

export interface DateSpecificOverride {
  id: string; // Unique override ID (e.g. "ovr-extra-2026-11-28-...")
  scope: "PERSONAL" | "CLASS"; // PERSONAL = student-only, CLASS = CR / Admin class-wide
  studentId?: string; // Required for PERSONAL scope
  branchCode?: string; // Required for CLASS scope
  section?: string; // Required for CLASS scope
  academicYear?: string; // e.g. "1st Year", "2nd Year"
  batch: string; // "ALL" | "P1" | "P2" | "P3" | "P4"
  date: string; // "YYYY-MM-DD"
  type: DateOverrideType;
  slot?: TimetableSlot;
  originalSlotId?: string;
  originalPeriod?: number;
  originalSubjectCode?: string;
  reason?: string;
  createdBy: string;
  createdByName?: string;
  createdByRole?: "student" | "class_admin" | "admin";
  createdAt: string;
}

export interface UniversityTimetable {
  id: string;
  pageNumber: number;
  degree: string;
  branch: string;
  branchCode: string;
  section: string;
  room: string;
  session: string;
  academicYear?: string; // "1st Year" | "2nd Year" | "3rd Year" | "4th Year"
  academicSessionId?: string;
  isSessionActive?: boolean;
  semester: string;
  batches: string[];
  isVerified: boolean;
  status?: "active" | "archived" | "draft";
  subjects: TimetableSubject[];
  slots: TimetableSlot[];
  effectiveFrom?: string;
}

export interface StudentProfile extends UserAccount {
  isPersonalized?: boolean;
}

export interface AttendanceRecord {
  id: string;
  studentId: string;
  date: string; // YYYY-MM-DD
  period: number;
  subjectCode: string;
  subjectName: string;
  category: AttendanceCategory;
  batch: string;
  room: string;
  faculty?: string;
  status: AttendanceStatus;
  markedAt: string;
  markedBy: "STUDENT" | "AUTO_ABSENCE" | "ADMIN_OVERRIDE" | "WEB_PUSH_ACTION";
  notes?: string;
  // One-time extra class & occurrence linkage
  isExtraClass?: boolean;
  occurrenceId?: string;
  slotId?: string;
}

export interface AttendanceMetrics {
  attended: number;
  conducted: number;
  percentage: number;
  safeAbsences: number;
  recoveryNeeded75: number;
  recoveryNeeded80: number;
  status: "safe" | "warning" | "danger"; // green >=85, yellow 75-84.99, red <75
}

export interface SubjectAttendanceSummary {
  subjectCode: string;
  subjectName: string;
  faculty?: string;
  theory: AttendanceMetrics;
  lab: AttendanceMetrics;
  combined: AttendanceMetrics;
  hasTheory: boolean;
  hasLab: boolean;
}

export interface DashboardStats {
  overallCombined: AttendanceMetrics;
  overallTheory: AttendanceMetrics;
  overallLab: AttendanceMetrics;
  totalConducted: number;
  totalAttended: number;
  totalAbsent: number;
  totalCancelled: number;
  subjects: SubjectAttendanceSummary[];
}

export interface CancellationReport {
  id: string;
  studentId: string;
  studentName: string;
  date: string;
  period?: number;
  subjectCode?: string;
  reasonType: "MASS_BUNK" | "TEACHER_ABSENT" | "COLLEGE_HOLIDAY" | "OTHER";
  description: string;
  confirmationCount: number;
  status: "PENDING" | "CONFIRMED" | "REJECTED";
  createdAt: string;
}

export interface AuditLogEntry {
  id: string;
  attendanceRecordId: string;
  studentId: string;
  subjectCode: string;
  date: string;
  period: number;
  oldStatus: AttendanceStatus;
  newStatus: AttendanceStatus;
  reason?: string;
  timestamp: string;
}

export interface NotificationItem {
  id: string;
  title: string;
  message: string;
  type: "warning" | "danger" | "success" | "info";
  timestamp: string;
  isRead: boolean;
  link?: string;
  authorName?: string;
  authorRole?: "admin" | "class_admin";
  targetBranchCode?: string; // e.g. "IT" or "ALL"
  targetSection?: string; // e.g. "SEC-B" or "ALL"
}

export interface PollOption {
  id: string;
  text: string;
  votes: number;
}

export interface ClassPoll {
  id: string;
  title: string;
  description?: string;
  category: "MASS_BUNK" | "RESCHEDULE" | "EXTRA_CLASS" | "GENERAL";
  branchCode: string; // e.g. "IT" or "ALL"
  section: string; // e.g. "SEC-B" or "ALL"
  batch?: string; // e.g. "ALL" | "P1" | "P2"
  academicSession?: string;
  semester?: string;
  options: PollOption[];
  createdBy: {
    id: string;
    name: string;
    role: "admin" | "class_admin";
  };
  votedUserIds: Record<string, string>; // userId -> optionId
  totalVotes: number;
  status: "ACTIVE" | "CLOSED";
  createdAt: string;
  expiresAt?: string;
}

// ==============================================================================
// University-Wide PDF Timetable Import Types
// ==============================================================================

export type ValidationSeverity = "error" | "warning" | "info";

export interface PdfValidationIssue {
  id: string;
  severity: ValidationSeverity;
  category:
    | "scope"
    | "subject"
    | "faculty"
    | "room"
    | "time"
    | "period"
    | "duplicate"
    | "conflict"
    | "batch"
    | "layout"
    | "partial";
  message: string;
  timetableId?: string;
  slotId?: string;
  pageNumber?: number;
  field?: string;
}

export interface NormalizedBoundingBox {
  x: number; // 0..1 relative to page width
  y: number; // 0..1 relative to page height
  width: number; // 0..1 relative to page width
  height: number; // 0..1 relative to page height
}

export interface ExtractedPdfSlot extends TimetableSlot {
  id: string;
  sourcePage: number;
  rawCellText?: string;
  boundingBox?: NormalizedBoundingBox;
  cellColor?: string;
  spanPeriods?: number;
  mergedGroupId?: string;
  confidence: "high" | "medium" | "low";
  needsReview: boolean;
  reviewReason?: string;
}

export interface ExtractedPdfTimetable {
  id: string;
  pageNumber: number;
  pageNumbers: number[];
  degree: string;
  branch: string;
  branchCode: string;
  section: string;
  room: string;
  session: string;
  academicYear: string;
  semester: string;
  batches: string[];
  subjects: TimetableSubject[];
  facultyLegend: Record<string, string>;
  slots: ExtractedPdfSlot[];
  scopeConfidence: "high" | "medium" | "low";
  missingScopeFields: string[];
  requiresManualReview: boolean;
  reviewReasons: string[];
  isPartialSchedule: boolean;
  importMode: "REPLACE_SCOPE" | "MERGE_PARTIAL";
  targetBatch?: "ALL" | "P1" | "P2" | "P3" | "P4";
  existingMatch?: {
    versionId: string;
    versionLabel: string;
    slotCount: number;
    source: "database" | "static";
  } | null;
  layoutType: "standard_grid" | "transposed_grid" | "tabular" | "scanned" | "unrecognized";
  rawHeaderText?: string;
  sourceType?: "pdf" | "xlsx";
  sourceSheetName?: string;
  sourceSheetHidden?: boolean;
  sourceBlockIndex?: number;
  isOutdatedSession?: boolean;
  ambiguousScope?: boolean;
}

export interface ExcelSheetDiagnostic {
  sheetName: string;
  hidden: boolean;
  blocksDetected: number;
  slotsExtracted: number;
  sessions: string[];
  semesters: string[];
  branches: string[];
  sections: string[];
  status: "parsed" | "stale_empty" | "stale" | "ambiguous" | "empty";
  notes: string[];
}

export interface PdfPageExtractionStatus {
  pageNumber: number;
  status: "parsed" | "manual_review" | "error" | "empty";
  timetablesDetected: number;
  entriesExtracted: number;
  isScanned: boolean;
  error?: string;
  message?: string;
  pageWidth: number;
  pageHeight: number;
}

export interface PdfImportBatchSummaryGroup {
  academicYear: string;
  semester: string;
  branchCode: string;
  branchName: string;
  section: string;
  batches: string[];
  timetableId: string;
  slotCount: number;
  entriesCreated: number;
  entriesReplaced: number;
  importMode: "REPLACE_SCOPE" | "MERGE_PARTIAL";
  isPartialSchedule: boolean;
  errorCount: number;
  warningCount: number;
  needsReviewCount: number;
}

export interface UniversityPdfImportSummary {
  totalPagesProcessed: number;
  totalTimetableGridsDetected: number;
  totalScheduleEntriesExtracted: number;
  totalBranchesAffected: number;
  totalSectionsAffected: number;
  totalBatchesAffected: number;
  totalEntriesToCreate: number;
  totalEntriesToReplace: number;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  entriesRequiringManualReview: number;
  pagesRequiringManualReview: number;
  groupedBreakdown: PdfImportBatchSummaryGroup[];
}

export interface UniversityPdfImportPreview {
  importSessionId: string;
  fileName: string;
  fileSizeBytes: number;
  extractedAt: string;
  totalPages: number;
  pagesProcessed: number;
  pageStatuses: PdfPageExtractionStatus[];
  timetables: ExtractedPdfTimetable[];
  issues: PdfValidationIssue[];
  summary: UniversityPdfImportSummary;
  sourceType?: "pdf" | "xlsx";
  sheetDiagnostics?: ExcelSheetDiagnostic[];
  coverageWarnings?: string[];
}

export interface PdfImportBatchRecord {
  batchId: string;
  fileName: string;
  importedAt: string;
  importedBy: string;
  importedByEmail: string;
  totalPages: number;
  scopesAffected: {
    academicYear: string;
    semester: string;
    branchCode: string;
    section: string;
    batch: string;
    importMode: "REPLACE_SCOPE" | "MERGE_PARTIAL";
    archiveAllBatches?: boolean;
    slotCount: number;
    versionId: string;
    previousVersionId?: string | null;
    archivedPreviousIds?: string[];
  }[];
  totalSchedulesImported: number;
  importedVersionIds: string[];
  previousVersionIds: string[];
  status: "active" | "rolled_back" | "partial";
}
