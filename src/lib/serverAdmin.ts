/**
 * AttendX Server-Side Administration Engine
 * 
 * Provides authoritative backend services for:
 * 1. Registered Student Directory (retrieval, search, filtering, pagination)
 * 2. Class Representative (CR) Appointment & Revocation
 * 3. Timetable Review, Consistency Checking & Scoped Publication
 * 
 * Security: Strictly enforces that only the single application Admin (admin@attendx.ac.in)
 * can invoke these operations. Never trusts client-supplied roles or scopes.
 */

import crypto from "crypto";
import {
  UserAccount,
  StudentDirectoryItem,
  PublishedTimetableVersion,
  UniversityTimetable,
  CreateSingleStudentInput,
  TimetableSlot,
  ExtractedPdfTimetable,
  PdfImportBatchRecord,
  PdfValidationIssue,
  UniversityPdfImportSummary,
} from "@/types";
import {
  getAllBranches,
  BRANCH_SECTIONS_MAP,
  BRANCH_NAMES_MAP,
  getSectionsForBranch,
  normalizeSection,
  getBranchFullName,
  findTimetableForStudent,
} from "@/data/extractedTimetables";
import { inferYearFromSemester, validateUniversityPdfImport } from "@/lib/universityPdfTimetableParser";
import { selectActivePublishedTimetable } from "@/lib/timetableActiveResolver";
import { seedUserForTesting } from "@/lib/serverAuth";

// In-memory test store for offline development and fast test runner execution
export class ServerAdminStore {
  private students: Map<string, StudentDirectoryItem> = new Map();
  private publishedTimetables: Map<string, PublishedTimetableVersion> = new Map();
  private importBatches: Map<string, PdfImportBatchRecord> = new Map();

  constructor() {
    this.resetToDefaults();
  }

  public resetToDefaults(): void {
    this.students.clear();
    this.publishedTimetables.clear();
    this.importBatches.clear();

    // Default seed students for isolated test runner
    const defaultStudents: StudentDirectoryItem[] = [
      {
        id: "demo-student-attendx-2026",
        userId: "demo-student-attendx-2026",
        fullName: "Aditya Verma (Demo Student)",
        email: "demo.student@attendx.app",
        rollNumber: "DEMO2026",
        enrollmentNumber: "DEMO2026001",
        branchCode: "IT",
        branchName: "Information Technology",
        section: "SEC-B",
        batch: "P1",
        academicSession: "2026-27",
        academicYear: "1st Year",
        semester: "Semester I",
        role: "student",
        isActive: true,
        status: "ACTIVE",
        createdAt: "2026-11-27T00:00:00.000Z",
        isDemo: true,
      },
      {
        id: "c70936b3-ffe8-4baa-908d-f92fbd62ca9a",
        userId: "c70936b3-ffe8-4baa-908d-f92fbd62ca9a",
        fullName: "Shubh Pandey",
        email: "admin@attendx.ac.in",
        rollNumber: "202501001",
        branchCode: "IT",
        branchName: "Information Technology",
        section: "SEC-B",
        batch: "P1",
        academicSession: "2025-26",
        semester: "Semester I",
        role: "admin",
        managedBranchCode: "IT",
        managedSection: "SEC-B",
        isActive: true,
        createdAt: "2026-11-01T08:00:00.000Z",
      },
      {
        id: "79fdb5a8-9f27-4cde-bd3b-c5abbb0eaded",
        userId: "79fdb5a8-9f27-4cde-bd3b-c5abbb0eaded",
        fullName: "Shailesh",
        email: "shubhpandey304@gmail.com",
        rollNumber: "202501045",
        branchCode: "IT",
        branchName: "Information Technology",
        section: "SEC-B",
        batch: "P2",
        academicSession: "2025-26",
        semester: "Semester I",
        role: "student",
        isActive: true,
        createdAt: "2026-11-02T09:00:00.000Z",
      },
      {
        id: "8f4bec2c-8890-46f7-bc49-4074baa0dcde",
        userId: "8f4bec2c-8890-46f7-bc49-4074baa0dcde",
        fullName: "Harsh",
        email: "harsh@gmail.com",
        // Deliberately missing rollNumber to verify incomplete profile handling
        branchCode: "CSE",
        branchName: "Computer Science & Engineering",
        section: "SEC-A",
        batch: "P1",
        academicSession: "2025-26",
        semester: "Semester I",
        role: "student",
        isActive: true,
        createdAt: "2026-11-03T10:00:00.000Z",
      },
      {
        id: "student-incomplete-003",
        userId: "student-incomplete-003",
        fullName: "Ananya Mishra",
        email: "ananya@mmmut.ac.in",
        // Deliberately missing branch & section to test incomplete display
        role: "student",
        batch: "P1",
        academicSession: "2025-26",
        semester: "Semester I",
        isActive: true,
        createdAt: "2026-11-04T11:00:00.000Z",
      },
    ];

    for (const s of defaultStudents) {
      this.students.set(s.id, s);
    }
  }

  public getAllStudents(): StudentDirectoryItem[] {
    return Array.from(this.students.values());
  }

  public getStudentById(id: string): StudentDirectoryItem | undefined {
    return this.students.get(id) || Array.from(this.students.values()).find((s) => s.userId === id);
  }

  public getStudentByEmail(email: string): StudentDirectoryItem | undefined {
    return Array.from(this.students.values()).find((s) => s.email.toLowerCase() === email.toLowerCase());
  }

  public setStudent(student: StudentDirectoryItem): void {
    this.students.set(student.id, student);
  }

  public getAllPublishedTimetables(): PublishedTimetableVersion[] {
    return Array.from(this.publishedTimetables.values());
  }

  public setPublishedTimetable(version: PublishedTimetableVersion): void {
    this.publishedTimetables.set(version.id, version);
  }

  public deletePublishedTimetable(id: string): void {
    this.publishedTimetables.delete(id);
  }

  public getAllImportBatches(): PdfImportBatchRecord[] {
    return Array.from(this.importBatches.values()).sort(
      (a, b) => new Date(b.importedAt).getTime() - new Date(a.importedAt).getTime()
    );
  }

  public getImportBatch(batchId: string): PdfImportBatchRecord | undefined {
    return this.importBatches.get(batchId);
  }

  public setImportBatch(batch: PdfImportBatchRecord): void {
    this.importBatches.set(batch.batchId, batch);
  }
}

export const serverAdminStore = new ServerAdminStore();

/**
 * Returns a configured Supabase client with service-role permissions.
 */
async function getSupabaseAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return null;

  const { createClient } = await import("@supabase/supabase-js");
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * Maps raw database row from student_profiles to StudentDirectoryItem
 * Resolves human-readable branch codes and section names accurately without confusing UUIDs.
 * Preserves genuinely incomplete profiles as Unassigned (undefined).
 */
export function mapDatabaseRowToStudent(raw: any): StudentDirectoryItem {
  const isUUID = (val?: any): boolean =>
    typeof val === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

  const branchObj = Array.isArray(raw.branches) ? raw.branches[0] : raw.branches;
  const sectionObj = Array.isArray(raw.sections) ? raw.sections[0] : raw.sections;

  // Resolve raw branch code and section
  let branchCode: string | undefined =
    raw.managed_branch_code ||
    branchObj?.code ||
    raw.branch_code ||
    raw.branchCode ||
    undefined;

  let section: string | undefined =
    raw.managed_section ||
    sectionObj?.section_name ||
    (isUUID(raw.section) ? undefined : raw.section) ||
    raw.sectionName ||
    undefined;

  // If section_id was stored as a human-readable section name (like "SEC-A" instead of UUID)
  if (!section && raw.section_id && !isUUID(raw.section_id)) {
    section = raw.section_id;
  }

  // Fallback to known enrolled student record if raw database row is missing enrollment info
  const knownStudent =
    serverAdminStore.getStudentById(raw.id) ||
    serverAdminStore.getStudentById(raw.user_id) ||
    (raw.email ? serverAdminStore.getStudentByEmail(raw.email) : undefined);

  if (!branchCode && knownStudent?.branchCode) {
    branchCode = knownStudent.branchCode;
  }
  if (!section && knownStudent?.section) {
    section = knownStudent.section;
  }

  const branchName: string | undefined =
    branchObj?.name ||
    raw.branch_name ||
    (branchCode ? BRANCH_NAMES_MAP[branchCode] : undefined) ||
    knownStudent?.branchName ||
    undefined;

  const rollNumber: string | undefined =
    raw.roll_number || raw.rollNumber || knownStudent?.rollNumber || undefined;

  const enrollmentNumber: string | undefined =
    raw.enrollment_number || raw.enrollmentNumber || knownStudent?.enrollmentNumber || undefined;

  const fatherName: string | undefined =
    raw.father_name || raw.fatherName || knownStudent?.fatherName || undefined;

  const academicYear: string =
    raw.academic_year || raw.academicYear || knownStudent?.academicYear || "1st Year";

  const status: string =
    raw.status || (raw.is_active === false ? "DEACTIVATED" : "ACTIVE");

  return {
    id: raw.id,
    userId: raw.user_id || raw.id,
    fullName: raw.full_name || raw.fullName || "Unknown Student",
    email: raw.email || "",
    rollNumber,
    enrollmentNumber,
    fatherName,
    branchCode,
    branchName,
    section,
    batch: raw.batch || knownStudent?.batch || undefined,
    academicSession: raw.academic_session || raw.academicSession || knownStudent?.academicSession || undefined,
    academicYear,
    semester: raw.semester || knownStudent?.semester || undefined,
    role: raw.role || knownStudent?.role || "student",
    managedBranchCode: raw.managed_branch_code || raw.managedBranchCode || undefined,
    managedSection: raw.managed_section || raw.managedSection || undefined,
    managedBatch: raw.managed_batch || raw.managedBatch || undefined,
    isActive: raw.is_active !== false && status !== "DEACTIVATED",
    status,
    createdAt: raw.created_at || raw.createdAt,
  };
}

/**
 * Server Operation: Retrieve registered students directory from Supabase with search, filter, and pagination.
 */
export async function serverGetStudentDirectory(
  adminUser: UserAccount,
  params: {
    search?: string;
    branch?: string;
    section?: string;
    batch?: string;
    session?: string;
    academicYear?: string;
    status?: string;
    semester?: string;
    role?: string;
    page?: number;
    pageSize?: number;
  }
): Promise<{
  success: boolean;
  students: StudentDirectoryItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  error?: string;
}> {
  if (adminUser.role !== "admin") {
    return {
      success: false,
      students: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 0,
      error: "Access Denied: Administrator privileges required to access the student directory.",
    };
  }

  const page = Math.max(1, Number(params.page) || 1);
  const pageSize = Math.max(1, Math.min(100, Number(params.pageSize) || 20));

  const supabase = await getSupabaseAdminClient();

  if (supabase) {
    try {
      let query = supabase
        .from("student_profiles")
        .select(`
          *,
          branches:branch_id (id, code, name),
          sections:section_id (id, section_name)
        `);

      if (params.session && params.session !== "ALL") {
        query = query.eq("academic_session", params.session);
      }
      if (params.academicYear && params.academicYear !== "ALL") {
        query = query.eq("academic_year", params.academicYear);
      }
      if (params.semester && params.semester !== "ALL") {
        query = query.eq("semester", params.semester);
      }
      if (params.role && params.role !== "ALL") {
        query = query.eq("role", params.role);
      }
      if (params.batch && params.batch !== "ALL") {
        query = query.eq("batch", params.batch);
      }
      if (params.status && params.status !== "ALL") {
        if (params.status === "ACTIVE") {
          query = query.eq("is_active", true);
        } else if (params.status === "DEACTIVATED") {
          query = query.eq("is_active", false);
        }
      }

      const { data, error } = await query.order("created_at", { ascending: false });

      if (error) {
        throw new Error(error.message);
      }

      // Map rows authoritatively
      let students = (data || []).map(mapDatabaseRowToStudent);

      // Perform unified filtering across mapped students
      if (params.branch && params.branch !== "ALL") {
        students = students.filter(
          (s) => s.branchCode === params.branch || s.managedBranchCode === params.branch
        );
      }
      if (params.section && params.section !== "ALL") {
        students = students.filter(
          (s) => s.section === params.section || s.managedSection === params.section
        );
      }
      if (params.batch && params.batch !== "ALL") {
        students = students.filter((s) => s.batch === params.batch);
      }
      if (params.academicYear && params.academicYear !== "ALL") {
        students = students.filter((s) => s.academicYear === params.academicYear);
      }
      if (params.status && params.status !== "ALL") {
        if (params.status === "ACTIVE") {
          students = students.filter((s) => s.isActive);
        } else if (params.status === "DEACTIVATED") {
          students = students.filter((s) => !s.isActive || s.status === "DEACTIVATED");
        }
      }
      if (params.search && params.search.trim()) {
        const q = params.search.trim().toLowerCase();
        students = students.filter(
          (s) =>
            s.fullName.toLowerCase().includes(q) ||
            s.email.toLowerCase().includes(q) ||
            (s.rollNumber && s.rollNumber.toLowerCase().includes(q)) ||
            (s.enrollmentNumber && s.enrollmentNumber.toLowerCase().includes(q))
        );
      }

      const total = students.length;
      const totalPages = Math.ceil(total / pageSize);
      const from = (page - 1) * pageSize;
      const paginated = students.slice(from, from + pageSize);

      return {
        success: true,
        students: paginated,
        total,
        page,
        pageSize,
        totalPages,
      };
    } catch (err: any) {
      if (process.env.NODE_ENV === "production") {
        return {
          success: false,
          students: [],
          total: 0,
          page,
          pageSize,
          totalPages: 0,
          error: `Database error querying student directory: ${err.message}`,
        };
      }
      console.warn("[DEV MODE] Database query failed, using in-memory store:", err.message);
    }
  }

  if (process.env.NODE_ENV === "production") {
    return {
      success: false,
      students: [],
      total: 0,
      page,
      pageSize,
      totalPages: 0,
      error: "Persistence unavailable: Supabase credentials are required in production.",
    };
  }

  // In-memory fallback for test runner
  let list = serverAdminStore.getAllStudents();

  if (params.search && params.search.trim()) {
    const q = params.search.trim().toLowerCase();
    list = list.filter(
      (s) =>
        s.fullName.toLowerCase().includes(q) ||
        s.email.toLowerCase().includes(q) ||
        (s.rollNumber && s.rollNumber.toLowerCase().includes(q))
    );
  }

  if (params.branch && params.branch !== "ALL") {
    list = list.filter((s) => s.branchCode === params.branch || s.managedBranchCode === params.branch);
  }
  if (params.section && params.section !== "ALL") {
    list = list.filter((s) => s.section === params.section || s.managedSection === params.section);
  }
  if (params.batch && params.batch !== "ALL") {
    list = list.filter((s) => s.batch === params.batch);
  }
  if (params.session && params.session !== "ALL") {
    list = list.filter((s) => s.academicSession === params.session);
  }
  if (params.semester && params.semester !== "ALL") {
    list = list.filter((s) => s.semester === params.semester);
  }
  if (params.role && params.role !== "ALL") {
    list = list.filter((s) => s.role === params.role);
  }

  const total = list.length;
  const totalPages = Math.ceil(total / pageSize);
  const from = (page - 1) * pageSize;
  const pagedStudents = list.slice(from, from + pageSize);

  return {
    success: true,
    students: pagedStudents,
    total,
    page,
    pageSize,
    totalPages,
  };
}

/**
 * Server Operation: Appoint a student as Class Representative (CR / Class Admin)
 * Validates:
 * 1. Caller is Admin
 * 2. Student exists and is currently a student
 * 3. Student's enrollment matches the assigned branch and section
 * 4. No conflicting CR already assigned to this exact branch/section/batch
 */
export async function serverAppointCR(
  adminUser: UserAccount,
  data: {
    studentId: string;
    branchCode: string;
    section: string;
    batch?: string;
    academicSession?: string;
    semester?: string;
  }
): Promise<{ success: boolean; student?: StudentDirectoryItem; error?: string }> {
  if (adminUser.role !== "admin") {
    return {
      success: false,
      error: "Access Denied: Only administrators are authorized to appoint Class Representatives.",
    };
  }

  if (!data.studentId || !data.branchCode || !data.section) {
    return {
      success: false,
      error: "Missing required parameters: studentId, branchCode, and section are required.",
    };
  }

  const targetBatch = data.batch || "ALL";

  const supabase = await getSupabaseAdminClient();

  if (supabase) {
    try {
      // 1. Fetch student's authoritative profile
      const { data: profile, error: pErr } = await supabase
        .from("student_profiles")
        .select(`
          *,
          branches:branch_id (code, name),
          sections:section_id (section_name)
        `)
        .eq("id", data.studentId)
        .maybeSingle();

      if (pErr || !profile) {
        return { success: false, error: "Target student profile not found." };
      }

      const isUUID = (val?: any): boolean =>
        typeof val === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

      const branchObj = Array.isArray(profile.branches) ? profile.branches[0] : profile.branches;
      const sectionObj = Array.isArray(profile.sections) ? profile.sections[0] : profile.sections;
      const knownStudent =
        serverAdminStore.getStudentById(data.studentId) ||
        (profile.email ? serverAdminStore.getStudentByEmail(profile.email) : undefined);

      const enrolledBranch =
        profile.managed_branch_code ||
        branchObj?.code ||
        profile.branch_code ||
        knownStudent?.branchCode;

      const enrolledSection =
        profile.managed_section ||
        sectionObj?.section_name ||
        (!isUUID(profile.section) ? profile.section : undefined) ||
        (!isUUID(profile.section_id) ? profile.section_id : undefined) ||
        knownStudent?.section;

      // 2. Validate enrollment matches assigned scope
      if (enrolledBranch && enrolledBranch !== data.branchCode) {
        return {
          success: false,
          error: `Enrollment Mismatch: Student is enrolled in ${enrolledBranch}, cannot be appointed CR for ${data.branchCode}.`,
        };
      }

      if (enrolledSection && enrolledSection !== data.section) {
        return {
          success: false,
          error: `Enrollment Mismatch: Student is enrolled in ${enrolledSection}, cannot be appointed CR for ${data.section}.`,
        };
      }

      // 3. Validate duplicate / conflict
      const { data: existingCRs, error: crErr } = await supabase
        .from("student_profiles")
        .select("id, full_name, role, managed_branch_code, managed_section, managed_batch")
        .eq("role", "class_admin")
        .eq("managed_branch_code", data.branchCode)
        .eq("managed_section", data.section)
        .neq("id", data.studentId);

      if (!crErr && existingCRs && existingCRs.length > 0) {
        const conflict = existingCRs.find(
          (cr: any) =>
            cr.managed_batch === "ALL" ||
            targetBatch === "ALL" ||
            cr.managed_batch === targetBatch
        );
        if (conflict) {
          return {
            success: false,
            error: `Conflicting Appointment: ${conflict.full_name} is already appointed as CR for ${data.branchCode} ${data.section} (Batch ${conflict.managed_batch || "ALL"}).`,
          };
        }
      }

      // 4. Update profile in Supabase
      const { data: updated, error: uErr } = await supabase
        .from("student_profiles")
        .update({
          role: "class_admin",
          managed_branch_code: data.branchCode,
          managed_section: data.section,
          managed_batch: targetBatch,
          updated_at: new Date().toISOString(),
        })
        .eq("id", data.studentId)
        .select(`
          *,
          branches:branch_id (code, name),
          sections:section_id (section_name)
        `)
        .single();

      if (uErr || !updated) {
        throw new Error(uErr?.message || "Failed to update student profile.");
      }

      // 5. Sync role in auth.users app_metadata
      if (profile.user_id) {
        try {
          await supabase.auth.admin.updateUserById(profile.user_id, {
            app_metadata: { role: "class_admin" },
          });
        } catch (authSyncErr) {
          console.warn("Auth metadata sync note:", authSyncErr);
        }
      }

      return {
        success: true,
        student: mapDatabaseRowToStudent(updated),
      };
    } catch (err: any) {
      if (process.env.NODE_ENV === "production") {
        return { success: false, error: err.message };
      }
      console.warn("[DEV MODE] Database appointment failed, using in-memory store:", err.message);
    }
  }

  if (process.env.NODE_ENV === "production") {
    return {
      success: false,
      error: "Persistence unavailable: Supabase credentials are required in production.",
    };
  }

  // In-memory fallback for test runner
  const student = serverAdminStore.getStudentById(data.studentId);
  if (!student) {
    return { success: false, error: "Target student profile not found." };
  }

  if (student.branchCode && student.branchCode !== data.branchCode) {
    return {
      success: false,
      error: `Enrollment Mismatch: Student is enrolled in ${student.branchCode}, cannot be appointed CR for ${data.branchCode}.`,
    };
  }

  if (student.section && student.section !== data.section) {
    return {
      success: false,
      error: `Enrollment Mismatch: Student is enrolled in ${student.section}, cannot be appointed CR for ${data.section}.`,
    };
  }

  // Conflict check in-memory
  const conflict = serverAdminStore
    .getAllStudents()
    .find(
      (s) =>
        s.role === "class_admin" &&
        s.id !== data.studentId &&
        s.managedBranchCode === data.branchCode &&
        s.managedSection === data.section &&
        (s.managedBatch === "ALL" || targetBatch === "ALL" || s.managedBatch === targetBatch)
    );

  if (conflict) {
    return {
      success: false,
      error: `Conflicting Appointment: ${conflict.fullName} is already appointed as CR for ${data.branchCode} ${data.section} (Batch ${conflict.managedBatch || "ALL"}).`,
    };
  }

  student.role = "class_admin";
  student.managedBranchCode = data.branchCode;
  student.managedSection = data.section;
  student.managedBatch = targetBatch;
  serverAdminStore.setStudent(student);

  return { success: true, student };
}

/**
 * Server Operation: Revoke Class Representative (CR) privileges and restore Student role
 */
export async function serverRevokeCR(
  adminUser: UserAccount,
  studentId: string
): Promise<{ success: boolean; student?: StudentDirectoryItem; error?: string }> {
  if (adminUser.role !== "admin") {
    return {
      success: false,
      error: "Access Denied: Only administrators are authorized to revoke Class Representative privileges.",
    };
  }

  const supabase = await getSupabaseAdminClient();

  if (supabase) {
    try {
      const { data: profile } = await supabase
        .from("student_profiles")
        .select("id, user_id")
        .eq("id", studentId)
        .maybeSingle();

      if (!profile) {
        return { success: false, error: "Target student profile not found." };
      }

      const { data: updated, error: uErr } = await supabase
        .from("student_profiles")
        .update({
          role: "student",
          managed_branch_code: null,
          managed_section: null,
          managed_batch: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", studentId)
        .select(`
          *,
          branches:branch_id (code, name),
          sections:section_id (section_name)
        `)
        .single();

      if (uErr || !updated) {
        throw new Error(uErr?.message || "Failed to revoke CR privileges.");
      }

      if (profile.user_id) {
        try {
          await supabase.auth.admin.updateUserById(profile.user_id, {
            app_metadata: { role: "student" },
          });
        } catch (authSyncErr) {
          console.warn("Auth metadata sync note:", authSyncErr);
        }
      }

      return {
        success: true,
        student: mapDatabaseRowToStudent(updated),
      };
    } catch (err: any) {
      if (process.env.NODE_ENV === "production") {
        return { success: false, error: err.message };
      }
      console.warn("[DEV MODE] Database revoke failed, using in-memory store:", err.message);
    }
  }

  if (process.env.NODE_ENV === "production") {
    return {
      success: false,
      error: "Persistence unavailable: Supabase credentials are required in production.",
    };
  }

  const student = serverAdminStore.getStudentById(studentId);
  if (!student) {
    return { success: false, error: "Target student profile not found." };
  }

  student.role = "student";
  student.managedBranchCode = undefined;
  student.managedSection = undefined;
  student.managedBatch = undefined;
  serverAdminStore.setStudent(student);

  return { success: true, student };
}

/**
 * Consistency Checker: Identifies missing fields, duplicates, or scheduling conflicts in timetable entries.
 */
export function inspectTimetableConsistency(timetable: UniversityTimetable): {
  isValid: boolean;
  issues: { type: "missing" | "duplicate" | "conflict"; message: string; slot?: any }[];
} {
  const issues: { type: "missing" | "duplicate" | "conflict"; message: string; slot?: any }[] = [];
  const slotSignatures = new Map<string, any>();

  for (const slot of timetable.slots || []) {
    // 1. Missing data checks
    if (!slot.subjectCode || !slot.subjectCode.trim()) {
      issues.push({ type: "missing", message: `Slot on ${slot.day} Period ${slot.period} is missing Subject Code.`, slot });
    }
    if (!slot.subjectName || !slot.subjectName.trim()) {
      issues.push({ type: "missing", message: `Slot on ${slot.day} Period ${slot.period} is missing Subject Name.`, slot });
    }
    if (!slot.room || !slot.room.trim()) {
      issues.push({ type: "missing", message: `Slot on ${slot.day} Period ${slot.period} (${slot.subjectCode}) is missing Room assignment.`, slot });
    }

    // 2. Duplicate / Collision check (Same Day + Same Period + Overlapping Batch)
    const key = `${slot.day}-P${slot.period}-${slot.batch || "ALL"}`;
    if (slotSignatures.has(key)) {
      issues.push({
        type: "duplicate",
        message: `Duplicate slot detected: ${slot.day} Period ${slot.period} (Batch ${slot.batch || "ALL"}) has multiple conflicting entries.`,
        slot,
      });
    } else {
      slotSignatures.set(key, slot);
    }

    // 3. Whole class vs batch collision check
    if (slot.batch !== "ALL") {
      const allClassKey = `${slot.day}-P${slot.period}-ALL`;
      if (slotSignatures.has(allClassKey)) {
        issues.push({
          type: "conflict",
          message: `Batch collision: Batch ${slot.batch} practical overlaps with whole-class (ALL) lecture on ${slot.day} Period ${slot.period}.`,
          slot,
        });
      }
    }
  }

  return {
    isValid: issues.length === 0,
    issues,
  };
}

/**
 * Server Operation: Publish a timetable with strict scope isolation and versioning.
 * - ALL_BATCHES: Publishes whole timetable for target branch & section.
 * - P1_ONLY: Modifies ONLY Batch P1 slots, leaving P2 completely untouched.
 * - P2_ONLY: Modifies ONLY Batch P2 slots, leaving P1 completely untouched.
 */
export async function serverPublishTimetable(
  adminUser: UserAccount,
  data: {
    branchCode: string;
    section: string;
    scope: "ALL_BATCHES" | "P1_ONLY" | "P2_ONLY" | "SELECTED_BRANCH" | "SELECTED_SECTION" | "CUSTOM";
    batch?: string;
    academicYear?: string;
    academicSession?: string;
    semester?: string;
    timetable: UniversityTimetable;
    versionLabel?: string;
  }
): Promise<{ success: boolean; version?: PublishedTimetableVersion; error?: string }> {
  if (adminUser.role !== "admin") {
    return {
      success: false,
      error: "Access Denied: Only administrators are authorized to publish official master timetables.",
    };
  }

  const branchCode = (data.branchCode || data.timetable.branchCode || "").trim().toUpperCase();
  const section = normalizeSection(data.section || data.timetable.section || "");
  const semester = (data.semester || data.timetable.semester || "").trim();
  const academicYear = (
    data.academicYear ||
    data.timetable.academicYear ||
    (semester ? inferYearFromSemester(semester) : "")
  ).trim();
  const academicSession = (data.academicSession || data.timetable.session || "2026-27").trim();
  const versionLabel = data.versionLabel || `v${Date.now().toString().slice(-4)}`;

  if (!branchCode || branchCode === "UNKNOWN" || !section || !academicYear || !semester) {
    return {
      success: false,
      error:
        "Publish blocked: Missing or ambiguous scope metadata (Academic Year, Semester, Branch, or Section is required).",
    };
  }

  let effectiveBatch = "ALL";
  if (data.scope === "P1_ONLY") effectiveBatch = "P1";
  else if (data.scope === "P2_ONLY") effectiveBatch = "P2";
  else if (data.batch) effectiveBatch = data.batch;

  // Filter slots strictly adhering to target scope
  let publishedSlots = [...data.timetable.slots];
  if (data.scope === "P1_ONLY") {
    publishedSlots = publishedSlots.filter((s) => s.batch === "ALL" || s.batch === "P1");
  } else if (data.scope === "P2_ONLY") {
    publishedSlots = publishedSlots.filter((s) => s.batch === "ALL" || s.batch === "P2");
  }

  if (publishedSlots.length === 0) {
    return {
      success: false,
      error: "Publish blocked: Timetable contains zero valid slots for the selected scope and cannot be activated.",
    };
  }

  const consistency = inspectTimetableConsistency({
    ...data.timetable,
    branchCode,
    section,
    academicYear,
    semester,
    slots: publishedSlots,
  });
  if (!consistency.isValid) {
    const firstIssue = consistency.issues[0];
    return {
      success: false,
      error: `Publish blocked: ${consistency.issues.length} validation error(s) remain${
        firstIssue ? ` (e.g. ${firstIssue.message})` : ""
      }. Resolve all conflicts and missing fields before activating.`,
    };
  }

  const versionId = crypto.randomUUID();
  const versionRecord: PublishedTimetableVersion = {
    id: versionId,
    branchCode,
    section,
    batch: effectiveBatch,
    academicSession,
    academicYear,
    semester,
    versionLabel,
    publishedBy: adminUser.id,
    publishedByEmail: adminUser.email,
    publishedAt: new Date().toISOString(),
    timetableData: {
      ...data.timetable,
      id: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.timetable.id || "")
        ? data.timetable.id
        : versionId,
      branchCode,
      section,
      academicYear,
      semester,
      slots: publishedSlots,
    },
    slotCount: publishedSlots.length,
    isActive: true,
    status: "active",
  };

  const supabase = await getSupabaseAdminClient();

  if (supabase) {
    try {
      const authRes = await resolveAuthoritativePublisherId(supabase, adminUser);
      if (!authRes.ok) {
        return { success: false, error: authRes.error };
      }
      versionRecord.publishedBy = authRes.userId;

      const archiveAllBatches = effectiveBatch === "ALL";

      // Atomically archive existing active scope siblings + insert new version via locked Postgres RPC
      const rpcEntry = {
        id: versionRecord.id,
        branch_code: branchCode,
        section,
        batch: effectiveBatch,
        academic_session: academicSession,
        academic_year: academicYear,
        semester,
        version_label: versionLabel,
        published_by: versionRecord.publishedBy,
        published_by_email: adminUser.email,
        published_at: versionRecord.publishedAt,
        timetable_data: versionRecord.timetableData,
        slot_count: publishedSlots.length,
        archive_all_batches: archiveAllBatches,
      };

      const { data: rpcResult, error: rpcErr } = await supabase.rpc(
        "publish_single_timetable_atomic",
        { p_entry: rpcEntry }
      );

      if (rpcErr) {
        if (
          rpcErr.code === "PGRST202" ||
          /publish_single_timetable_atomic/i.test(rpcErr.message)
        ) {
          throw new Error(
            "Required atomic publish RPC function `publish_single_timetable_atomic` is not installed in Supabase. Apply migration `20261211000100_atomic_single_timetable_rpc_and_unique_active.sql` first."
          );
        }
        throw new Error(rpcErr.message);
      }

      if (!rpcResult?.success) {
        throw new Error("Atomic single-scope publish aborted without committing.");
      }

      const { data: inserted, error: insErr } = await supabase
        .from("published_timetable_versions")
        .select("*")
        .eq("id", versionRecord.id)
        .single();

      if (insErr || !inserted) {
        return { success: true, version: versionRecord };
      }

      return {
        success: true,
        version: mapSupabaseVersionRow(inserted),
      };
    } catch (err: any) {
      if (process.env.NODE_ENV === "production") {
        return { success: false, error: err.message };
      }
      console.warn("[DEV MODE] Database timetable publication failed, using in-memory store:", err.message);
    }
  }

  if (process.env.NODE_ENV === "production") {
    return {
      success: false,
      error: "Persistence unavailable: Supabase credentials are required in production.",
    };
  }

  // In-memory store fallback: serialized to match Postgres pg_advisory_xact_lock(88421001).
  // Complete ALL publishes archive all batches in scope; P1/P2 publishes archive only their own batch.
  const archiveAllBatches = effectiveBatch === "ALL";
  return runSerializedMemoryPdfTx(async () => {
    for (const existing of serverAdminStore.getAllPublishedTimetables()) {
      const existingBatch = (existing.batch || "ALL").trim().toUpperCase();
      if (
        existing.isActive &&
        existing.branchCode.trim().toUpperCase() === branchCode &&
        normalizeSection(existing.section) === section &&
        (existing.academicYear || "1st Year").trim() === academicYear &&
        (existing.semester || "").trim() === semester &&
        (archiveAllBatches || existingBatch === effectiveBatch)
      ) {
        serverAdminStore.setPublishedTimetable({
          ...existing,
          isActive: false,
          status: "archived",
        });
      }
    }
    serverAdminStore.setPublishedTimetable(versionRecord);
    return { success: true, version: versionRecord };
  });
}

/**
 * Server Operation: Bulk Import Students with atomic user creation and rollback
 */
export async function serverBulkImportStudents(
  adminUser: UserAccount,
  studentsToImport: {
    fullName: string;
    rollNumber: string;
    enrollmentNumber?: string;
    fatherName?: string;
    branchCode: string;
    section: string;
    batch?: string;
    academicYear?: string;
    semester?: string;
    academicSession?: string;
    email?: string;
  }[]
): Promise<{
  success: boolean;
  importedCount: number;
  failedCount: number;
  errors: { rollNumber: string; error: string }[];
}> {
  if (adminUser.role !== "admin") {
    return {
      success: false,
      importedCount: 0,
      failedCount: studentsToImport.length,
      errors: [{ rollNumber: "ALL", error: "Access Denied: Administrator privileges required." }],
    };
  }

  const supabase = await getSupabaseAdminClient();
  if (!supabase) {
    return {
      success: false,
      importedCount: 0,
      failedCount: studentsToImport.length,
      errors: [{ rollNumber: "ALL", error: "Database service unavailable." }],
    };
  }

  // Fetch branch and section reference IDs
  const { data: dbBranches } = await supabase.from("branches").select("id, code");
  const { data: dbSections } = await supabase.from("sections").select("id, branch_id, section_name");

  const branchMap = new Map<string, string>();
  (dbBranches || []).forEach((b) => branchMap.set(b.code.toUpperCase(), b.id));

  const sectionMap = new Map<string, string>();
  (dbSections || []).forEach((s) => {
    sectionMap.set(`${s.branch_id}_${s.section_name.toUpperCase()}`, s.id);
  });

  let importedCount = 0;
  const errors: { rollNumber: string; error: string }[] = [];

  const defaultPassword = process.env.DEFAULT_STUDENT_PASSWORD || "AttendX@2026";

  for (const s of studentsToImport) {
    let createdAuthId: string | null = null;
    try {
      const bCode = s.branchCode.toUpperCase();
      const branchId = branchMap.get(bCode);
      const normalizedSec = normalizeSection(s.section);
      const secKey = branchId ? `${branchId}_${normalizedSec.toUpperCase()}` : "";
      let sectionId = sectionMap.get(secKey);

      // If branch or section is missing in DB reference table, resolve or create safely
      if (!branchId) {
        throw new Error(`Branch code "${bCode}" does not exist in university branches table.`);
      }

      if (!sectionId) {
        // Try to fetch or insert section
        const { data: newSec } = await supabase
          .from("sections")
          .insert({ branch_id: branchId, section_name: normalizedSec })
          .select("id")
          .single();
        if (newSec?.id) {
          sectionId = newSec.id;
          sectionMap.set(secKey, newSec.id);
        } else {
          // Fallback to first section of that branch
          const fallbackSec = (dbSections || []).find((sec) => sec.branch_id === branchId);
          sectionId = fallbackSec?.id;
        }
      }

      if (!sectionId) {
        throw new Error(`Section "${normalizedSec}" could not be resolved for branch "${bCode}".`);
      }

      const emailAlias = s.email || `student.${s.rollNumber}@attendx.mmmut.ac.in`;
      const academicYear = s.academicYear || "1st Year";
      const academicSession = s.academicSession || "2026-27";
      const semester = s.semester || (academicYear === "2nd Year" ? "Semester III" : "Semester I");

      // 1. Create Supabase Auth account
      const { data: authResult, error: authErr } = await supabase.auth.admin.createUser({
        email: emailAlias,
        password: defaultPassword,
        email_confirm: true,
        app_metadata: {
          role: "student",
          roll_number: s.rollNumber,
          enrollment_number: s.enrollmentNumber || null,
          father_name: s.fatherName || null,
          branch_code: bCode,
          section: normalizedSec,
          batch: s.batch || "P1",
          academic_year: academicYear,
          academic_session: academicSession,
          password_change_consumed: false,
          requires_password_change: true,
          account_status: "ACTIVE",
        },
        user_metadata: {
          full_name: s.fullName,
          roll_number: s.rollNumber,
        },
      });

      if (authErr || !authResult?.user) {
        throw new Error(`Auth account creation failed: ${authErr?.message}`);
      }

      createdAuthId = authResult.user.id;

      // 2. Insert authoritative student_profiles record
      const { error: profileErr } = await supabase.from("student_profiles").insert({
        id: createdAuthId,
        user_id: createdAuthId,
        full_name: s.fullName,
        roll_number: s.rollNumber,
        enrollment_number: s.enrollmentNumber || null,
        father_name: s.fatherName || null,
        email: emailAlias,
        role: "student",
        branch_id: branchId,
        section_id: sectionId,
        branch_code: bCode,
        section: normalizedSec,
        batch: s.batch || "P1",
        academic_year: academicYear,
        semester,
        academic_session: academicSession,
        attendance_threshold: 75.0,
        is_active: true,
        status: "ACTIVE",
        password_change_consumed: false,
        requires_password_change: true,
      });

      if (profileErr) {
        // Atomic rollback: Delete orphaned Auth user
        await supabase.auth.admin.deleteUser(createdAuthId);
        throw new Error(`Profile insert failed: ${profileErr.message}`);
      }

      importedCount++;
    } catch (rowErr: any) {
      errors.push({ rollNumber: s.rollNumber, error: rowErr.message });
    }
  }

  return {
    success: errors.length === 0,
    importedCount,
    failedCount: errors.length,
    errors,
  };
}

/**
 * Server Operation: Create a single student account manually with atomic provisioning & rollback
 */
export async function serverCreateSingleStudent(
  adminUser: UserAccount,
  input: CreateSingleStudentInput
): Promise<{ success: boolean; student?: StudentDirectoryItem; error?: string }> {
  if (adminUser.role !== "admin") {
    return { success: false, error: "Access Denied: Administrator privileges required." };
  }

  // 1. Sanitize & Validate fields
  const fullName = (input.fullName || "").trim();
  if (!fullName || fullName.length < 2) {
    return { success: false, error: "Student full name is required (at least 2 characters)." };
  }

  const rollNumber = (input.rollNumber || "").trim().toUpperCase();
  if (!rollNumber || rollNumber.length < 2) {
    return { success: false, error: "Valid roll number is required." };
  }
  if (!/^[A-Z0-9_-]+$/i.test(rollNumber)) {
    return { success: false, error: "Roll number must contain alphanumeric characters or hyphens only." };
  }

  const enrollmentNumber = input.enrollmentNumber?.trim() ? input.enrollmentNumber.trim().toUpperCase() : undefined;
  const fatherName = input.fatherName?.trim() || undefined;

  const bCode = (input.branchCode || "").trim().toUpperCase();
  if (!bCode) {
    return { success: false, error: "Branch selection is required." };
  }

  const validBranches = getAllBranches().map((b) => b.code.toUpperCase());
  if (!validBranches.includes(bCode)) {
    return { success: false, error: `Invalid branch code "${bCode}". Please select a valid branch.` };
  }

  const normalizedSec = normalizeSection(input.section || "");
  if (!normalizedSec) {
    return { success: false, error: "Section selection is required." };
  }

  const batch = (input.batch || "P1").trim().toUpperCase();
  const academicYear = input.academicYear || "1st Year";
  const academicSession = input.academicSession || "2026-27";
  const semester = input.semester || (academicYear === "2nd Year" ? "Semester III" : "Semester I");

  let email = (input.email || "").trim().toLowerCase();
  if (email) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return { success: false, error: "Please enter a valid email address (e.g. student@example.com)." };
    }
  } else {
    email = `student.${rollNumber.toLowerCase()}@attendx.mmmut.ac.in`;
  }

  const rawPassword = input.password?.trim();
  if (rawPassword && rawPassword.length < 6) {
    return { success: false, error: "Password must be at least 6 characters long." };
  }
  const password = rawPassword || process.env.DEFAULT_STUDENT_PASSWORD || "AttendX@2026";

  const status = input.status || "ACTIVE";
  const isActive = status !== "INACTIVE";
  const isDemo = Boolean(input.isDemo);

  const requiresPasswordChange =
    input.requiresPasswordChange !== undefined
      ? input.requiresPasswordChange
      : isDemo
      ? false
      : rawPassword
      ? false
      : true;

  const supabase = await getSupabaseAdminClient();

  // 2. Duplicate Validation
  if (supabase) {
    try {
      // Check roll number uniqueness
      const { data: dupRoll } = await supabase
        .from("student_profiles")
        .select("id, roll_number")
        .eq("roll_number", rollNumber)
        .maybeSingle();

      if (dupRoll) {
        return { success: false, error: `Roll Number "${rollNumber}" is already registered to an existing student.` };
      }

      // Check enrollment number uniqueness
      if (enrollmentNumber) {
        const { data: dupEnr } = await supabase
          .from("student_profiles")
          .select("id, enrollment_number")
          .ilike("enrollment_number", enrollmentNumber)
          .maybeSingle();

        if (dupEnr) {
          return { success: false, error: `Enrollment Number "${enrollmentNumber}" is already registered to an existing student.` };
        }
      }

      // Check email uniqueness
      const { data: dupEmail } = await supabase
        .from("student_profiles")
        .select("id, email")
        .ilike("email", email)
        .maybeSingle();

      if (dupEmail) {
        return { success: false, error: `Email address "${email}" is already registered to an existing student.` };
      }
    } catch (checkErr: any) {
      console.warn("Database duplicate check warning:", checkErr.message);
    }
  }

  // Also check duplicate in serverAdminStore
  const inMemoryDupRoll = serverAdminStore.getAllStudents().find(
    (s) => s.rollNumber && s.rollNumber.toUpperCase() === rollNumber
  );
  if (inMemoryDupRoll) {
    return { success: false, error: `Roll Number "${rollNumber}" is already registered to an existing student.` };
  }

  if (enrollmentNumber) {
    const inMemoryDupEnr = serverAdminStore.getAllStudents().find(
      (s) => s.enrollmentNumber && s.enrollmentNumber.toUpperCase() === enrollmentNumber
    );
    if (inMemoryDupEnr) {
      return { success: false, error: `Enrollment Number "${enrollmentNumber}" is already registered to an existing student.` };
    }
  }

  const inMemoryDupEmail = serverAdminStore.getAllStudents().find(
    (s) => s.email && s.email.toLowerCase() === email
  );
  if (inMemoryDupEmail) {
    return { success: false, error: `Email address "${email}" is already registered to an existing student.` };
  }

  // 3. Provisioning
  let studentId: string = isDemo ? "demo-student-attendx-2026" : `student-${crypto.randomUUID()}`;

  if (supabase) {
    let createdAuthId: string | null = null;
    try {
      // Resolve branch_id
      const { data: dbBranches } = await supabase.from("branches").select("id, code");
      const branchId = (dbBranches || []).find((b) => b.code.toUpperCase() === bCode)?.id;
      if (!branchId) {
        return { success: false, error: `Branch code "${bCode}" does not exist in university branches table.` };
      }

      // Resolve section_id
      const { data: dbSections } = await supabase.from("sections").select("id, branch_id, section_name");
      let sectionId = (dbSections || []).find(
        (s) => s.branch_id === branchId && s.section_name.toUpperCase() === normalizedSec.toUpperCase()
      )?.id;

      if (!sectionId) {
        const { data: newSec } = await supabase
          .from("sections")
          .insert({ branch_id: branchId, section_name: normalizedSec })
          .select("id")
          .single();
        sectionId = newSec?.id;
      }

      if (!sectionId) {
        const fallbackSec = (dbSections || []).find((s) => s.branch_id === branchId);
        sectionId = fallbackSec?.id;
      }

      if (!sectionId) {
        return { success: false, error: `Section "${normalizedSec}" could not be resolved for branch "${bCode}".` };
      }

      // 3a. Create Supabase Auth account
      const { data: authResult, error: authErr } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        app_metadata: {
          role: "student",
          roll_number: rollNumber,
          enrollment_number: enrollmentNumber || null,
          father_name: fatherName || null,
          branch_code: bCode,
          section: normalizedSec,
          batch,
          academic_year: academicYear,
          academic_session: academicSession,
          password_change_consumed: !requiresPasswordChange,
          requires_password_change: requiresPasswordChange,
          account_status: status,
          is_demo: isDemo,
        },
        user_metadata: {
          full_name: fullName,
          roll_number: rollNumber,
          is_demo: isDemo,
        },
      });

      if (authErr || !authResult?.user) {
        return { success: false, error: `Auth account creation failed: ${authErr?.message}` };
      }

      createdAuthId = authResult.user.id;
      studentId = createdAuthId;

      // 3b. Insert into student_profiles
      const { error: profileErr } = await supabase.from("student_profiles").insert({
        id: createdAuthId,
        user_id: createdAuthId,
        full_name: fullName,
        roll_number: rollNumber,
        enrollment_number: enrollmentNumber || null,
        father_name: fatherName || null,
        email,
        role: "student",
        branch_id: branchId,
        section_id: sectionId,
        branch_code: bCode,
        section: normalizedSec,
        batch,
        academic_year: academicYear,
        semester,
        academic_session: academicSession,
        attendance_threshold: 75.0,
        is_active: isActive,
        status,
        password_change_consumed: !requiresPasswordChange,
        requires_password_change: requiresPasswordChange,
      });

      if (profileErr) {
        // Atomic rollback
        await supabase.auth.admin.deleteUser(createdAuthId);
        return { success: false, error: `Student profile creation failed: ${profileErr.message}` };
      }
    } catch (dbErr: any) {
      if (createdAuthId) {
        try {
          await supabase.auth.admin.deleteUser(createdAuthId);
        } catch {}
      }
      return { success: false, error: dbErr.message || "Database operation failed." };
    }
  }

  // 4. Update in-memory / local stores
  const branchName = getBranchFullName(bCode) || "Engineering";
  const newStudentItem: StudentDirectoryItem = {
    id: studentId,
    userId: studentId,
    fullName,
    email,
    rollNumber,
    enrollmentNumber,
    fatherName,
    branchCode: bCode,
    branchName,
    section: normalizedSec,
    batch,
    academicSession,
    academicYear,
    semester,
    role: "student",
    isActive,
    status,
    createdAt: new Date().toISOString(),
    isDemo,
  };

  serverAdminStore.setStudent(newStudentItem);

  seedUserForTesting({
    id: studentId,
    fullName,
    email,
    rollNumber,
    enrollmentNumber,
    fatherName,
    role: "student",
    degree: "B.Tech",
    branch: branchName,
    branchCode: bCode,
    section: normalizedSec,
    batch,
    semester,
    academicYear,
    academicSession,
    attendanceThreshold: 75,
    activeTimetableId: `tt-${bCode.toLowerCase()}-${normalizedSec.toLowerCase().replace(/[^a-z0-9]/g, "-")}`,
    password,
    rawPassword: password,
    isActive,
    status,
    requiresPasswordChange,
    passwordChangeConsumed: !requiresPasswordChange,
    isDemo,
  });

  return {
    success: true,
    student: newStudentItem,
  };
}

export const DEMO_STUDENT_CONFIG: CreateSingleStudentInput = {
  fullName: "Aditya Verma (Demo Student)",
  rollNumber: "DEMO2026",
  enrollmentNumber: "DEMO2026001",
  email: "demo.student@attendx.app",
  password: "Demo@AttendX2026",
  branchCode: "IT",
  section: "SEC-B",
  batch: "P1",
  academicYear: "1st Year",
  semester: "Semester I",
  academicSession: "2026-27",
  status: "ACTIVE",
  requiresPasswordChange: false,
  isDemo: true,
};

/**
 * Ensures the dedicated public demo student account exists in the database and in-memory stores.
 */
export async function ensureDemoStudentAccountExists(): Promise<{
  success: boolean;
  student?: StudentDirectoryItem;
  created: boolean;
  error?: string;
}> {
  const adminUser: UserAccount = {
    id: "system-admin-init",
    fullName: "AttendX System",
    email: "admin@attendx.ac.in",
    role: "admin",
    degree: "B.Tech",
    branch: "Administrator",
    branchCode: "ADMIN",
    section: "",
    batch: "ALL",
    semester: "",
    academicSession: "2026-27",
    attendanceThreshold: 75,
    activeTimetableId: "",
  };

  const existing =
    serverAdminStore.getStudentById("demo-student-attendx-2026") ||
    serverAdminStore.getAllStudents().find((s) => s.rollNumber === "DEMO2026" || s.email === "demo.student@attendx.app");

  if (existing) {
    return { success: true, student: existing, created: false };
  }

  const result = await serverCreateSingleStudent(adminUser, DEMO_STUDENT_CONFIG);
  if (result.success && result.student) {
    return { success: true, student: result.student, created: true };
  }
  return { success: false, error: result.error, created: false };
}

/**
 * Server Operation: Safe Student Deactivation (Soft delete / Archive)
 * Preserves historical attendance while disabling access and removing from active views.
 */
export async function serverDeactivateStudent(
  adminUser: UserAccount,
  params: { studentId: string; reason?: string }
): Promise<{ success: boolean; error?: string }> {
  if (adminUser.role !== "admin") {
    return { success: false, error: "Access Denied: Administrator privileges required." };
  }

  const supabase = await getSupabaseAdminClient();
  if (!supabase) {
    // In-memory fallback
    const student = serverAdminStore.getStudentById(params.studentId);
    if (student) {
      student.isActive = false;
      student.status = "DEACTIVATED";
      return { success: true };
    }
    return { success: false, error: "Student not found." };
  }

  try {
    const { data: student, error: fetchErr } = await supabase
      .from("student_profiles")
      .select("id, user_id, full_name, role")
      .eq("id", params.studentId)
      .maybeSingle();

    if (fetchErr || !student) {
      return { success: false, error: "Student account not found." };
    }

    if (student.role === "admin") {
      return { success: false, error: "Primary Administrator cannot be deactivated." };
    }

    const deactivationReason = params.reason || "Deactivated by Administrator";

    // 1. Update student profile status in database
    const { error: updateErr } = await supabase
      .from("student_profiles")
      .update({
        is_active: false,
        status: "DEACTIVATED",
        deactivated_at: new Date().toISOString(),
        deactivation_reason: deactivationReason,
      })
      .eq("id", params.studentId);

    if (updateErr) {
      throw new Error(`Database deactivation error: ${updateErr.message}`);
    }

    // 2. Ban and tag account in Supabase Auth GoTrue
    const authUserId = student.user_id || student.id;
    await supabase.auth.admin.updateUserById(authUserId, {
      ban_duration: "876000h", // 100-year ban
      app_metadata: {
        account_status: "DEACTIVATED",
      },
    });

    return { success: true };
  } catch (err: any) {
    console.error("Error deactivating student:", err);
    return { success: false, error: err.message };
  }
}

/**
 * Server Operation: Bulk Student Deactivation
 */
export async function serverBulkDeactivateStudents(
  adminUser: UserAccount,
  params: { studentIds: string[]; reason?: string }
): Promise<{ success: boolean; deactivatedCount: number; errors: string[] }> {
  if (adminUser.role !== "admin") {
    return { success: false, deactivatedCount: 0, errors: ["Access Denied."] };
  }

  let deactivatedCount = 0;
  const errors: string[] = [];

  for (const id of params.studentIds) {
    const res = await serverDeactivateStudent(adminUser, { studentId: id, reason: params.reason });
    if (res.success) {
      deactivatedCount++;
    } else if (res.error) {
      errors.push(`ID ${id}: ${res.error}`);
    }
  }

  return {
    success: errors.length === 0,
    deactivatedCount,
    errors,
  };
}

/**
 * Server Operation: Reactivate a previously deactivated student
 */
export async function serverReactivateStudent(
  adminUser: UserAccount,
  params: { studentId: string }
): Promise<{ success: boolean; error?: string }> {
  if (adminUser.role !== "admin") {
    return { success: false, error: "Access Denied: Administrator privileges required." };
  }

  const supabase = await getSupabaseAdminClient();
  if (!supabase) {
    const student = serverAdminStore.getStudentById(params.studentId);
    if (student) {
      student.isActive = true;
      student.status = "ACTIVE";
      return { success: true };
    }
    return { success: false, error: "Student not found." };
  }

  try {
    const { data: student } = await supabase
      .from("student_profiles")
      .select("id, user_id")
      .eq("id", params.studentId)
      .maybeSingle();

    if (!student) {
      return { success: false, error: "Student account not found." };
    }

    await supabase
      .from("student_profiles")
      .update({
        is_active: true,
        status: "ACTIVE",
        deactivated_at: null,
        deactivation_reason: null,
      })
      .eq("id", params.studentId);

    const authUserId = student.user_id || student.id;
    await supabase.auth.admin.updateUserById(authUserId, {
      ban_duration: "none",
      app_metadata: {
        account_status: "ACTIVE",
      },
    });

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Server Operation: Permanent Student Deletion (Safe cascade)
 */
export async function serverDeleteStudentPermanently(
  adminUser: UserAccount,
  params: { studentId: string }
): Promise<{ success: boolean; error?: string }> {
  if (adminUser.role !== "admin") {
    return { success: false, error: "Access Denied: Administrator privileges required." };
  }

  const supabase = await getSupabaseAdminClient();
  if (!supabase) {
    return { success: false, error: "Database unavailable." };
  }

  try {
    const { data: student } = await supabase
      .from("student_profiles")
      .select("id, user_id, role")
      .eq("id", params.studentId)
      .maybeSingle();

    if (!student) {
      return { success: false, error: "Student not found." };
    }

    if (student.role === "admin") {
      return { success: false, error: "Cannot delete the primary Administrator account." };
    }

    const authUserId = student.user_id || student.id;

    // Safely delete associated dependencies
    await supabase.from("push_subscriptions").delete().or(`student_id.eq.${authUserId},student_id.eq.${student.id}`);
    await supabase.from("student_timetable_overrides").delete().eq("student_id", student.id);
    await supabase.from("student_attendance").delete().eq("student_id", student.id);
    await supabase.from("student_profiles").delete().eq("id", student.id);
    await supabase.auth.admin.deleteUser(authUserId);

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Server Operation: Retrieve published timetables with multi-dimensional filtering
 */
export async function serverGetTimetables(
  adminUser: UserAccount,
  filters?: {
    academicYear?: string;
    semester?: string;
    branchCode?: string;
    section?: string;
    status?: "active" | "archived" | "all";
  }
): Promise<{ success: boolean; timetables: PublishedTimetableVersion[]; error?: string }> {
  if (adminUser.role !== "admin") {
    return { success: false, timetables: [], error: "Access Denied." };
  }

  const supabase = await getSupabaseAdminClient();
  if (!supabase) {
    let all = serverAdminStore.getAllPublishedTimetables();
    if (filters?.academicYear && filters.academicYear !== "ALL") {
      all = all.filter((v) => (v.academicYear || "1st Year") === filters.academicYear);
    }
    if (filters?.semester && filters.semester !== "ALL") {
      all = all.filter((v) => v.semester === filters.semester);
    }
    if (filters?.branchCode && filters.branchCode !== "ALL") {
      all = all.filter((v) => v.branchCode === filters.branchCode);
    }
    if (filters?.section && filters.section !== "ALL") {
      all = all.filter((v) => v.section === filters.section);
    }
    if (filters?.status && filters.status !== "all") {
      if (filters.status === "active") {
        all = all.filter((v) => v.isActive && v.status !== "archived");
      } else if (filters.status === "archived") {
        all = all.filter((v) => !v.isActive || v.status === "archived");
      }
    }
    return { success: true, timetables: all };
  }

  try {
    let query = supabase.from("published_timetable_versions").select("*");

    if (filters?.academicYear && filters.academicYear !== "ALL") {
      query = query.eq("academic_year", filters.academicYear);
    }
    if (filters?.semester && filters.semester !== "ALL") {
      query = query.eq("semester", filters.semester);
    }
    if (filters?.branchCode && filters.branchCode !== "ALL") {
      query = query.eq("branch_code", filters.branchCode);
    }
    if (filters?.section && filters.section !== "ALL") {
      query = query.eq("section", filters.section);
    }
    if (filters?.status && filters.status !== "all") {
      if (filters.status === "active") {
        query = query.eq("is_active", true);
      } else if (filters.status === "archived") {
        query = query.eq("is_active", false);
      }
    }

    const { data, error } = await query.order("created_at", { ascending: false });
    if (error) throw new Error(error.message);

    const versions: PublishedTimetableVersion[] = (data || []).map((row) => ({
      id: row.id,
      branchCode: row.branch_code,
      section: row.section,
      batch: row.batch,
      academicSession: row.academic_session,
      academicYear: row.academic_year || "1st Year",
      semester: row.semester,
      versionLabel: row.version_label,
      publishedBy: row.published_by,
      publishedByEmail: row.published_by_email,
      publishedAt: row.published_at,
      timetableData: row.timetable_data,
      slotCount: row.slot_count,
      isActive: row.is_active,
      status: row.status || (row.is_active ? "active" : "archived"),
    }));

    return { success: true, timetables: versions };
  } catch (err: any) {
    return { success: false, timetables: [], error: err.message };
  }
}

/**
 * Server Operation: Archive an active timetable version
 */
export async function serverArchiveTimetable(
  adminUser: UserAccount,
  versionId: string
): Promise<{ success: boolean; error?: string }> {
  if (adminUser.role !== "admin") {
    return { success: false, error: "Access Denied." };
  }

  const supabase = await getSupabaseAdminClient();
  if (!supabase) return { success: true };

  try {
    const { error } = await supabase
      .from("published_timetable_versions")
      .update({ is_active: false, status: "archived" })
      .eq("id", versionId);

    if (error) throw new Error(error.message);
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Server Operation: Activate a timetable version (archives conflicting active version)
 */
export async function serverActivateTimetable(
  adminUser: UserAccount,
  versionId: string
): Promise<{ success: boolean; error?: string }> {
  if (adminUser.role !== "admin") {
    return { success: false, error: "Access Denied." };
  }

  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const supabase = await getSupabaseAdminClient();
  if (!supabase) {
    return runSerializedMemoryPdfTx(async () => {
      const localTarget = serverAdminStore.getAllPublishedTimetables().find((v) => v.id === versionId);
      if (!localTarget) {
        return { success: false, error: "Timetable version not found." };
      }
      if (
        !localTarget.branchCode?.trim() ||
        !localTarget.section?.trim() ||
        !localTarget.academicYear?.trim() ||
        !localTarget.semester?.trim()
      ) {
        return {
          success: false,
          error: "Activation blocked: Target timetable version has missing or ambiguous scope metadata.",
        };
      }
      const localSlots = localTarget.timetableData?.slots || [];
      if (localSlots.length === 0) {
        return {
          success: false,
          error: "Activation blocked: Cannot activate an empty/incomplete timetable version.",
        };
      }
      const localConsistency = inspectTimetableConsistency(localTarget.timetableData);
      if (!localConsistency.isValid) {
        return {
          success: false,
          error: `Activation blocked: ${localConsistency.issues.length} validation error(s) remain (${localConsistency.issues[0]?.message || ""}).`,
        };
      }

      const localBatch = (localTarget.batch || "ALL").trim().toUpperCase();
      const scopesAffected = localTarget.timetableData?._importBatch?.scopesAffected;
      const matchingScopeEntry = Array.isArray(scopesAffected)
        ? scopesAffected.find((sc: any) => sc?.versionId === localTarget.id)
        : undefined;
      const isPartialAll =
        localBatch === "ALL" &&
        matchingScopeEntry !== undefined &&
        (matchingScopeEntry.archiveAllBatches === false ||
          (matchingScopeEntry.archiveAllBatches === undefined &&
            String(matchingScopeEntry.importMode || "").trim().toUpperCase() === "MERGE_PARTIAL"));
      const archiveAllBatches = localBatch === "ALL" && !isPartialAll;

      for (const existing of serverAdminStore.getAllPublishedTimetables()) {
        const existingBatch = (existing.batch || "ALL").trim().toUpperCase();
        if (
          existing.isActive &&
          existing.id !== localTarget.id &&
          existing.branchCode.trim().toUpperCase() === localTarget.branchCode.trim().toUpperCase() &&
          normalizeSection(existing.section) === normalizeSection(localTarget.section) &&
          (existing.academicYear || "1st Year").trim() ===
            (localTarget.academicYear || "1st Year").trim() &&
          (existing.semester || "").trim() === (localTarget.semester || "").trim() &&
          (archiveAllBatches || existingBatch === localBatch)
        ) {
          serverAdminStore.setPublishedTimetable({
            ...existing,
            isActive: false,
            status: "archived",
          });
        }
      }
      serverAdminStore.setPublishedTimetable({ ...localTarget, isActive: true, status: "active" });
      return { success: true };
    });
  }

  if (!uuidRegex.test((versionId || "").trim())) {
    return {
      success: false,
      error: `Invalid timetable version ID "${versionId}": expected a valid UUID.`,
    };
  }

  try {
    const { data: target, error: fetchErr } = await supabase
      .from("published_timetable_versions")
      .select("*")
      .eq("id", versionId)
      .single();

    if (fetchErr || !target) {
      return { success: false, error: "Timetable version not found." };
    }

    if (
      !target.branch_code?.trim() ||
      !target.section?.trim() ||
      !target.academic_year?.trim() ||
      !target.semester?.trim()
    ) {
      return {
        success: false,
        error: "Activation blocked: Target timetable version has missing or ambiguous scope metadata.",
      };
    }

    const slots = target.timetable_data?.slots || [];
    if (slots.length === 0) {
      return {
        success: false,
        error: "Activation blocked: Cannot activate an empty/incomplete timetable version.",
      };
    }

    const consistency = inspectTimetableConsistency(target.timetable_data);
    if (!consistency.isValid) {
      return {
        success: false,
        error: `Activation blocked: ${consistency.issues.length} validation error(s) remain (${consistency.issues[0]?.message || ""}).`,
      };
    }

    // Atomically lock, archive other active siblings, and activate target version
    const { data: rpcResult, error: rpcErr } = await supabase.rpc(
      "activate_timetable_version_atomic",
      { p_version_id: versionId }
    );

    if (rpcErr) {
      if (
        rpcErr.code === "PGRST202" ||
        /activate_timetable_version_atomic/i.test(rpcErr.message)
      ) {
        throw new Error(
          "Required atomic activation RPC function `activate_timetable_version_atomic` is not installed in Supabase. Apply migration `20261211000100_atomic_single_timetable_rpc_and_unique_active.sql` first."
        );
      }
      throw new Error(rpcErr.message);
    }

    if (!rpcResult?.success) {
      throw new Error("Atomic version activation aborted without committing.");
    }

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Server Operation: Bulk or single timetable removal
 */
export async function serverDeleteTimetables(
  adminUser: UserAccount,
  params: { versionIds: string[]; hardDelete?: boolean }
): Promise<{ success: boolean; count: number; error?: string }> {
  if (adminUser.role !== "admin") {
    return { success: false, count: 0, error: "Access Denied." };
  }

  const supabase = await getSupabaseAdminClient();
  if (!supabase) return { success: true, count: params.versionIds.length };

  try {
    if (params.hardDelete) {
      // Permanent removal of timetable version records (does not affect attendance!)
      const { error } = await supabase
        .from("published_timetable_versions")
        .delete()
        .in("id", params.versionIds);
      if (error) throw new Error(error.message);
    } else {
      // Soft archival
      const { error } = await supabase
        .from("published_timetable_versions")
        .update({ is_active: false, status: "archived" })
        .in("id", params.versionIds);
      if (error) throw new Error(error.message);
    }

    return { success: true, count: params.versionIds.length };
  } catch (err: any) {
    return { success: false, count: 0, error: err.message };
  }
}

// ============================================================================
// UNIVERSITY-WIDE PDF TIMETABLE SAFE SCOPED PUBLISH & BATCH ROLLBACK
// ============================================================================

const DAY_ORDER: Record<string, number> = {
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6,
};

function sanitizeExtractedSlotToTimetableSlot(slot: ExtractedPdfTimetable["slots"][number]): TimetableSlot {
  return {
    id: slot.id,
    day: slot.day,
    period: slot.period,
    startTime: slot.startTime,
    endTime: slot.endTime,
    subjectCode: slot.subjectCode,
    subjectName: slot.subjectName,
    faculty: slot.faculty,
    room: slot.room,
    category: slot.category,
    batch: slot.batch,
  };
}

/**
 * Safely merges incoming partial-update slots into an existing timetable.
 *
 * Batch preservation rules:
 * - ALL -> P1 (or P2/P3/P4) update: splits existing `"ALL"` slot cleanly into explicit
 *   sibling batch clones (e.g. `P2`, or `P2..P4` when active) so non-updated batches
 *   NEVER lose their scheduled class!
 * - P1 -> ALL / P1+P2 -> ALL: unified `"ALL"` entry supersedes partial batch rows at `(day, period)`.
 * - Independent batches (P1, P2, P3, P4) & multi-period practicals merge per `(day, period, batch)`.
 * - Ambiguous incoming schedules (duplicate `(day, period, batch)` or mixing `"ALL"` + specific batch
 *   in the same incoming slot set) are reported cleanly so publishing is blocked rather than guessed.
 */
export function mergePartialTimetableSlotsSafe(
  existingSlots: TimetableSlot[],
  incomingSlots: TimetableSlot[],
  knownBatchesHint?: string[]
): { slots: TimetableSlot[]; conflicts: string[] } {
  const conflicts: string[] = [];
  const validBatches = new Set(["ALL", "P1", "P2", "P3", "P4"]);

  // 1. Validate incoming partial slots for ambiguity / self-conflicts
  const incomingGroups = new Map<string, TimetableSlot[]>();
  for (const rawInc of incomingSlots) {
    const inc: TimetableSlot = {
      ...rawInc,
      batch: (rawInc.batch || "ALL").trim().toUpperCase(),
    };
    if (!validBatches.has(inc.batch)) {
      conflicts.push(
        `Incompatible batch "${inc.batch}" on ${inc.day} Period ${inc.period} (${inc.subjectCode}).`
      );
      continue;
    }
    const dpKey = `${inc.day}|${inc.period}`;
    const list = incomingGroups.get(dpKey) || [];
    if (list.some((x) => x.batch === inc.batch)) {
      conflicts.push(
        `Duplicate incoming partial entry on ${inc.day} Period ${inc.period} for Batch ${inc.batch}.`
      );
      continue;
    }
    if (
      (inc.batch === "ALL" && list.some((x) => x.batch !== "ALL")) ||
      (inc.batch !== "ALL" && list.some((x) => x.batch === "ALL"))
    ) {
      conflicts.push(
        `Ambiguous incoming merge on ${inc.day} Period ${inc.period}: mixes full-section "ALL" and specific practical batch.`
      );
      continue;
    }
    list.push(inc);
    incomingGroups.set(dpKey, list);
  }

  if (conflicts.length > 0) {
    return { slots: existingSlots, conflicts };
  }

  // 2. Determine full practical batch roster for this section (at least P1..P2, up to P4 if used)
  let maxBatchNum = 2;
  const scanBatchNum = (b?: string) => {
    const m = (b || "").trim().toUpperCase().match(/^P([1-4])$/);
    if (m) {
      maxBatchNum = Math.max(maxBatchNum, parseInt(m[1], 10));
    }
  };
  for (const b of knownBatchesHint || []) scanBatchNum(b);
  for (const s of existingSlots) scanBatchNum(s.batch);
  for (const s of incomingSlots) scanBatchNum(s.batch);
  const sectionBatches: string[] = [];
  for (let i = 1; i <= maxBatchNum; i++) sectionBatches.push(`P${i}`);

  // 3. Index existing slots by (day, period) and apply deterministic merge per cell
  const result: TimetableSlot[] = [];
  const handledExistingIds = new Set<TimetableSlot>();

  for (const existing of existingSlots) {
    const dpKey = `${existing.day}|${existing.period}`;
    const incomingForDp = incomingGroups.get(dpKey);

    // Untouched (day, period) preserved verbatim
    if (!incomingForDp || incomingForDp.length === 0) {
      result.push(existing);
      handledExistingIds.add(existing);
      continue;
    }

    const incomingHasAll = incomingForDp.some((x) => x.batch === "ALL");
    const exBatch = (existing.batch || "ALL").trim().toUpperCase();

    if (incomingHasAll) {
      // ALL supersedes existing P1 / P1+P2 / ALL at this exact (day, period)
      handledExistingIds.add(existing);
      continue;
    }

    // Incoming updates specific batch(es), e.g. P1 or P1+P3
    const incomingBatches = new Set(incomingForDp.map((x) => x.batch));

    if (exBatch === "ALL") {
      // Critical safety guarantee: preserve ALL sibling batches (P2, P3, P4...) untouched!
      const preservedSiblingBatches = sectionBatches.filter((b) => !incomingBatches.has(b));
      for (const siblingBatch of preservedSiblingBatches) {
        result.push({
          ...existing,
          id: existing.id ? `${existing.id}-split-${siblingBatch}` : `split-${existing.day}-p${existing.period}-${siblingBatch}`,
          batch: siblingBatch,
        });
      }
      handledExistingIds.add(existing);
    } else if (incomingBatches.has(exBatch)) {
      // Incoming explicitly replaces this specific batch
      handledExistingIds.add(existing);
    } else {
      // Other batch (e.g. P2 while incoming updates P1) stays untouched
      result.push(existing);
      handledExistingIds.add(existing);
    }
  }

  for (const [, incList] of incomingGroups.entries()) {
    for (const inc of incList) {
      result.push(inc);
    }
  }

  // Sort deterministically & verify no lingering overlap
  const sorted = result.sort((a, b) => {
    const dA = DAY_ORDER[a.day] || 99;
    const dB = DAY_ORDER[b.day] || 99;
    if (dA !== dB) return dA - dB;
    if (a.period !== b.period) return a.period - b.period;
    return a.batch.localeCompare(b.batch);
  });

  // Final post-merge invariant check
  const dpCheck = new Map<string, Set<string>>();
  for (const s of sorted) {
    const k = `${s.day}|${s.period}`;
    if (!dpCheck.has(k)) dpCheck.set(k, new Set());
    const bSet = dpCheck.get(k)!;
    if (bSet.has(s.batch) || (s.batch === "ALL" && bSet.size > 0) || (s.batch !== "ALL" && bSet.has("ALL"))) {
      conflicts.push(
        `Post-merge conflict on ${s.day} Period ${s.period}: batch overlap involving "${s.batch}" (${s.subjectCode}).`
      );
    }
    bSet.add(s.batch);
  }

  return { slots: sorted, conflicts };
}

/**
 * Backward-compatible wrapper around mergePartialTimetableSlotsSafe.
 * Throws if an unresolvable merge ambiguity exists.
 */
export function mergePartialTimetableSlots(
  existingSlots: TimetableSlot[],
  incomingSlots: TimetableSlot[],
  knownBatchesHint?: string[]
): TimetableSlot[] {
  const { slots, conflicts } = mergePartialTimetableSlotsSafe(
    existingSlots,
    incomingSlots,
    knownBatchesHint
  );
  if (conflicts.length > 0) {
    throw new Error(`Ambiguous partial timetable merge: ${conflicts[0]}`);
  }
  return slots;
}

// Mutex queue serializing concurrent in-memory PDF publish & rollback calls
let inMemoryPdfTxQueue: Promise<void> = Promise.resolve();
async function runSerializedMemoryPdfTx<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = inMemoryPdfTxQueue;
  inMemoryPdfTxQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * Verifies that `published_by` resolves to a genuine existing row in Supabase `auth.users`
 * without ever fabricating user IDs or bypassing database FK security.
 */
async function resolveAuthoritativePublisherId(
  supabase: NonNullable<Awaited<ReturnType<typeof getSupabaseAdminClient>>>,
  adminUser: UserAccount
): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuidRegex.test(adminUser.id || "")) {
    try {
      const { data, error } = await supabase.auth.admin.getUserById(adminUser.id);
      if (!error && data?.user?.id) {
        return { ok: true, userId: data.user.id };
      }
    } catch {
      // Fall through to email lookup
    }
  }

  // Fallback for valid HMAC sessions where session user.id wasn't synced from auth.users
  if (adminUser.email) {
    try {
      const { data: prof } = await supabase
        .from("student_profiles")
        .select("user_id")
        .eq("email", adminUser.email.toLowerCase())
        .eq("role", "admin")
        .maybeSingle();
      if (prof?.user_id && uuidRegex.test(prof.user_id)) {
        const { data: authCheck } = await supabase.auth.admin.getUserById(prof.user_id);
        if (authCheck?.user?.id) {
          return { ok: true, userId: authCheck.user.id };
        }
      }
    } catch {
      // Ignore profile miss
    }

    try {
      const { data: listed } = await supabase.auth.admin.listUsers({ page: 1, perPage: 50 });
      const matchedAuth = listed?.users?.find(
        (u: any) => (u.email || "").toLowerCase() === adminUser.email.toLowerCase()
      );
      if (matchedAuth?.id) {
        return { ok: true, userId: matchedAuth.id };
      }
    } catch {
      // Fall through to explicit FK error
    }
  }

  return {
    ok: false,
    error:
      "Database Integrity Guard: No matching Supabase auth.users account exists for the signed-in Administrator. Please sign in or initialize your Supabase Admin account first.",
  };
}

async function fetchActiveVersionsSnapshot(
  supabase: Awaited<ReturnType<typeof getSupabaseAdminClient>>
): Promise<PublishedTimetableVersion[]> {
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from("published_timetable_versions")
        .select("*")
        .eq("is_active", true);
      if (!error && data) {
        return data.map((row: any) => ({
          id: row.id,
          branchCode: row.branch_code,
          section: row.section,
          batch: row.batch,
          academicSession: row.academic_session,
          academicYear: row.academic_year || "1st Year",
          semester: row.semester,
          versionLabel: row.version_label,
          publishedBy: row.published_by,
          publishedByEmail: row.published_by_email,
          publishedAt: row.published_at,
          timetableData: row.timetable_data,
          slotCount: row.slot_count,
          isActive: row.is_active,
          status: row.status || "active",
        }));
      }
    } catch {
      // Fallback handled below
    }
  }
  return serverAdminStore
    .getAllPublishedTimetables()
    .filter((v) => v.isActive && v.status !== "archived");
}

function mapSupabaseVersionRow(row: any): PublishedTimetableVersion {
  return {
    id: row.id,
    branchCode: row.branch_code,
    section: row.section,
    batch: row.batch,
    academicSession: row.academic_session,
    academicYear: row.academic_year || "1st Year",
    semester: row.semester,
    versionLabel: row.version_label,
    publishedBy: row.published_by,
    publishedByEmail: row.published_by_email,
    publishedAt: row.published_at,
    timetableData: row.timetable_data,
    slotCount: row.slot_count,
    isActive: row.is_active,
    status: row.status || (row.is_active ? "active" : "archived"),
  };
}

/**
 * Resolves the active published master timetable for a student/CR/class scope from
 * Supabase `published_timetable_versions` (or in-memory store when offline), strictly
 * falling back to matching static master data only when no published DB record exists.
 */
export async function serverResolveActiveTimetableForScope(context: {
  academicYear?: string;
  semester?: string;
  branchCode: string;
  section: string;
  batch?: string;
}): Promise<{
  source: "published_database" | "static_master" | "none";
  version: PublishedTimetableVersion | null;
  timetable: UniversityTimetable | null;
}> {
  const academicYear = (context.academicYear || "1st Year").trim();
  const branchCode = (context.branchCode || "").trim().toUpperCase();
  const section = normalizeSection(context.section);
  const batch = (context.batch || "ALL").trim().toUpperCase();
  const semester = (context.semester || "").trim();

  if (branchCode && section) {
    const supabase = await getSupabaseAdminClient();
    if (supabase) {
      try {
        const { data: rows, error: dbErr } = await supabase
          .from("published_timetable_versions")
          .select("*")
          .eq("is_active", true)
          .eq("branch_code", branchCode)
          .eq("section", section)
          .eq("academic_year", academicYear)
          .order("published_at", { ascending: false })
          .limit(50);

        if (!dbErr && rows && rows.length > 0) {
          const mapped = rows.map(mapSupabaseVersionRow);
          const selected = selectActivePublishedTimetable(mapped, {
            academicYear,
            semester,
            branchCode,
            section,
            batch,
          });
          if (selected?.timetableData) {
            return {
              source: "published_database",
              version: selected,
              timetable: selected.timetableData,
            };
          }
        }
      } catch (err) {
        console.warn("Error resolving active timetable from Supabase:", err);
      }
    } else {
      const localVersions = serverAdminStore.getAllPublishedTimetables();
      const selected = selectActivePublishedTimetable(localVersions, {
        academicYear,
        semester,
        branchCode,
        section,
        batch,
      });
      if (selected?.timetableData) {
        return {
          source: "published_database",
          version: selected,
          timetable: selected.timetableData,
        };
      }
    }
  }

  const staticTimetable = findTimetableForStudent({
    branchCode,
    section,
    academicYear,
    semester,
  });
  if (staticTimetable) {
    return {
      source: "static_master",
      version: null,
      timetable: staticTimetable,
    };
  }

  return {
    source: "none",
    version: null,
    timetable: null,
  };
}

/**
 * Publishes an approved batch of University-Wide PDF timetables safely and atomically:
 * - Re-validates server-side (blocks when blocking errors remain)
 * - Enforces explicit admin confirmation
 * - Isolates scopes cleanly and handles REPLACE_SCOPE vs MERGE_PARTIAL
 * - Snapshots prior active versions and automatically rolls back all changes on failure
 */
export async function serverPublishUniversityPdfTimetables(
  adminUser: UserAccount,
  input: {
    fileName: string;
    totalPages: number;
    timetables: ExtractedPdfTimetable[];
    selectedTimetableIds?: string[];
    confirmed: boolean;
    versionLabelPrefix?: string;
    simulateFailureAtIndex?: number;
  }
): Promise<{
  success: boolean;
  batch?: PdfImportBatchRecord;
  publishedVersions?: PublishedTimetableVersion[];
  validationIssues?: PdfValidationIssue[];
  summary?: UniversityPdfImportSummary;
  error?: string;
  rolledBack?: boolean;
}> {
  if (adminUser.role !== "admin") {
    return {
      success: false,
      error: "Access Denied: Only administrators are authorized to publish university timetables.",
    };
  }

  if (!input.confirmed) {
    return {
      success: false,
      error: "Explicit confirmation is required before publishing extracted timetables.",
    };
  }

  const targetTimetables =
    input.selectedTimetableIds && input.selectedTimetableIds.length > 0
      ? input.timetables.filter((tt) => input.selectedTimetableIds!.includes(tt.id))
      : input.timetables;

  if (targetTimetables.length === 0) {
    return {
      success: false,
      error: "No timetable scopes selected for publication.",
    };
  }

  const supabase = await getSupabaseAdminClient();
  const activeVersions = await fetchActiveVersionsSnapshot(supabase);

  // Explicit Duplicate & Mixed Scope Gate before revalidation / DB work
  const seenBatchScopes = new Map<string, number>();
  const seenFullReplaceScopes = new Map<string, number>();
  for (const tt of targetTimetables) {
    const tBatch = (tt.targetBatch || "ALL").trim().toUpperCase();
    const baseKey = `${(tt.academicYear || "").trim().toLowerCase()}|${(tt.semester || "").trim().toLowerCase()}|${(tt.branchCode || "").trim().toUpperCase()}|${normalizeSection(tt.section)}`;
    const batchKey = `${baseKey}|${tBatch}`;
    const prevPage = seenBatchScopes.get(batchKey);
    if (prevPage !== undefined) {
      return {
        success: false,
        error: `Publish blocked: Duplicate scope detected inside this upload for ${tt.academicYear} ${tt.semester} ${tt.branchCode} ${normalizeSection(tt.section)} (${tBatch}) (Pages ${prevPage} & ${tt.pageNumber}). Consolidate or uncheck duplicate scopes first.`,
      };
    }
    const isFullReplace = tt.importMode === "REPLACE_SCOPE" && tBatch === "ALL";
    if (isFullReplace && Array.from(seenBatchScopes.keys()).some((k) => k.startsWith(`${baseKey}|`))) {
      return {
        success: false,
        error: `Publish blocked: Full-scope replacement for ${tt.academicYear} ${tt.semester} ${tt.branchCode} ${normalizeSection(tt.section)} conflicts with another batch entry in the same upload.`,
      };
    }
    if (seenFullReplaceScopes.has(baseKey)) {
      return {
        success: false,
        error: `Publish blocked: Entry for ${tt.academicYear} ${tt.semester} ${tt.branchCode} ${normalizeSection(tt.section)} (${tBatch}) conflicts with a full-scope replacement in the same upload.`,
      };
    }
    seenBatchScopes.set(batchKey, tt.pageNumber);
    if (isFullReplace) seenFullReplaceScopes.set(baseKey, tt.pageNumber);
  }

  // Server-side re-validation before committing anything
  const revalidation = validateUniversityPdfImport(targetTimetables, activeVersions);
  if (revalidation.summary.errorCount > 0) {
    const firstErr = revalidation.issues.find((i) => i.severity === "error");
    return {
      success: false,
      error: `Publish blocked: ${revalidation.summary.errorCount} blocking validation error(s) remain${
        firstErr ? ` (e.g., ${firstErr.message})` : ""
      }. Resolve or exclude conflicted scopes first.`,
      validationIssues: revalidation.issues,
      summary: revalidation.summary,
    };
  }

  // Verify publisher UUID in Supabase auth.users before building DB records
  let effectivePublisherId = adminUser.id;
  if (supabase) {
    const authRes = await resolveAuthoritativePublisherId(supabase, adminUser);
    if (!authRes.ok) {
      return {
        success: false,
        error: authRes.error,
      };
    }
    effectivePublisherId = authRes.userId;
  }

  const batchId = crypto.randomUUID();
  const importedAt = new Date().toISOString();
  const shortTag = (input.versionLabelPrefix || "pdf").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 18) || "pdf";
  const versionLabel = `${shortTag}-${importedAt.slice(0, 10).replace(/-/g, "")}-${batchId.slice(0, 6)}`;

  const batchRecord: PdfImportBatchRecord = {
    batchId,
    fileName: String(input.fileName || "university-timetable.pdf").slice(0, 180),
    importedAt,
    importedBy: effectivePublisherId,
    importedByEmail: adminUser.email,
    totalPages: input.totalPages,
    scopesAffected: [],
    totalSchedulesImported: 0,
    importedVersionIds: [],
    previousVersionIds: [],
    status: "active",
  };

  // Pre-build versions per scope so payload consistency and merge safety are verified before any DB write
  const preparedEntries: {
    versionRecord: PublishedTimetableVersion;
    matchingActiveIds: string[];
    archiveAllBatches: boolean;
    scopeInfo: PdfImportBatchRecord["scopesAffected"][number];
  }[] = [];

  for (const tt of revalidation.enrichedTimetables) {
    const branchCode = tt.branchCode.trim().toUpperCase().slice(0, 50);
    const section = normalizeSection(tt.section).slice(0, 50);
    const academicYear = (tt.academicYear || "1st Year").trim().slice(0, 50);
    const semester = (tt.semester || "Semester I").trim().slice(0, 50);
    const academicSession = (tt.session || "2026-27").trim().slice(0, 50);

    const targetBatch = (tt.targetBatch || "ALL").trim().toUpperCase() as "ALL" | "P1" | "P2" | "P3" | "P4";
    const archiveAllBatches = tt.importMode === "REPLACE_SCOPE" && targetBatch === "ALL";

    // Scope active version matching:
    // - Full REPLACE_SCOPE ("ALL") archives ALL batches in the exact (branch, section, year, semester).
    // - Batch-specific publish OR MERGE_PARTIAL only archives active rows matching `targetBatch`,
    //   leaving sibling coexisting batches (ALL / P1 / P2) intact!
    const allScopeActive = activeVersions.filter(
      (v) =>
        v.branchCode.toUpperCase() === branchCode &&
        normalizeSection(v.section) === section &&
        (v.academicYear || "1st Year") === academicYear &&
        v.semester === semester &&
        v.isActive
    );
    const matchingBatchActive = allScopeActive.filter(
      (v) => (v.batch || "ALL").toUpperCase() === targetBatch
    );
    const matchingAllActive = allScopeActive.filter(
      (v) => (v.batch || "ALL").toUpperCase() === "ALL"
    );
    const targetsToArchive = archiveAllBatches ? allScopeActive : matchingBatchActive;

    const incomingSlots = tt.slots.map(sanitizeExtractedSlotToTimetableSlot);
    let finalSlots = incomingSlots;
    let finalSubjects: UniversityTimetable["subjects"] = [...tt.subjects];
    const finalFaculty: Record<string, string> = { ...tt.facultyLegend };

    if (tt.importMode === "MERGE_PARTIAL") {
      const priorDb = matchingBatchActive[0] || matchingAllActive[0];
      const staticFallback =
        !priorDb && academicYear === "1st Year" && semester === "Semester I"
          ? findTimetableForStudent({ branchCode, section, academicYear, semester })
          : null;
      const baseTimetable = (priorDb?.timetableData || staticFallback) as
        | (Partial<UniversityTimetable> & { _facultyLegend?: Record<string, string> })
        | null
        | undefined;
      if (baseTimetable) {
        const mergedRes = mergePartialTimetableSlotsSafe(
          baseTimetable.slots || [],
          incomingSlots,
          baseTimetable.batches
        );
        if (mergedRes.conflicts.length > 0) {
          return {
            success: false,
            error: `Merge blocked for ${branchCode} ${section} (${academicYear} ${semester}): ${mergedRes.conflicts[0]}`,
          };
        }
        finalSlots = mergedRes.slots;
        const subjMap = new Map<string, UniversityTimetable["subjects"][number]>(
          (baseTimetable.subjects || []).map((s) => [s.code.toUpperCase(), s])
        );
        for (const s of finalSubjects) {
          subjMap.set(s.code.toUpperCase(), s);
        }
        finalSubjects = Array.from(subjMap.values());
        for (const [k, v] of Object.entries(baseTimetable._facultyLegend || {})) {
          if (!finalFaculty[k] && typeof v === "string") finalFaculty[k] = v;
        }
      }
    }

    const versionId = crypto.randomUUID();
    const archivedPrevIds = targetsToArchive.map((m) => m.id);
    const previousVersionId = archivedPrevIds[0] || null;

    const scopeEntry: PdfImportBatchRecord["scopesAffected"][number] = {
      academicYear,
      semester,
      branchCode,
      section,
      batch: targetBatch,
      importMode: tt.importMode,
      archiveAllBatches,
      slotCount: finalSlots.length,
      versionId,
      previousVersionId,
      archivedPreviousIds: archivedPrevIds,
    };

    batchRecord.scopesAffected.push(scopeEntry);
    batchRecord.importedVersionIds.push(versionId);
    for (const prev of targetsToArchive) {
      if (!batchRecord.previousVersionIds.includes(prev.id)) {
        batchRecord.previousVersionIds.push(prev.id);
      }
    }

    const timetableData: UniversityTimetable & {
      _importBatch?: PdfImportBatchRecord;
      _facultyLegend?: Record<string, string>;
    } = {
      id: versionId,
      pageNumber: tt.pageNumber,
      degree: tt.degree || (branchCode === "BBA" ? "B.B.A." : branchCode === "PHARM" ? "B.Pharm." : "B.Tech."),
      branch: tt.branch || getBranchFullName(branchCode),
      branchCode,
      section,
      room: tt.room || "",
      session: academicSession,
      academicYear,
      semester,
      batches: Array.from(new Set([targetBatch, ...finalSlots.map((s) => s.batch).filter((b) => b !== "ALL")])),
      isVerified: true,
      subjects: finalSubjects,
      slots: finalSlots,
      _facultyLegend: finalFaculty,
      _importBatch: batchRecord,
    };

    preparedEntries.push({
      versionRecord: {
        id: versionId,
        branchCode,
        section,
        batch: targetBatch,
        academicSession,
        academicYear,
        semester,
        versionLabel,
        publishedBy: effectivePublisherId,
        publishedByEmail: adminUser.email,
        publishedAt: importedAt,
        timetableData,
        slotCount: finalSlots.length,
        isActive: true,
        status: "active",
      },
      matchingActiveIds: archivedPrevIds,
      archiveAllBatches,
      scopeInfo: scopeEntry,
    });
  }

  batchRecord.totalSchedulesImported = preparedEntries.length;

  if (supabase) {
    try {
      const rpcEntries = preparedEntries.map((pe) => ({
        id: pe.versionRecord.id,
        branch_code: pe.versionRecord.branchCode,
        section: pe.versionRecord.section,
        batch: pe.versionRecord.batch,
        academic_session: pe.versionRecord.academicSession,
        academic_year: pe.versionRecord.academicYear,
        semester: pe.versionRecord.semester,
        version_label: pe.versionRecord.versionLabel,
        published_by: pe.versionRecord.publishedBy,
        published_by_email: pe.versionRecord.publishedByEmail,
        published_at: pe.versionRecord.publishedAt,
        timetable_data: {
          ...pe.versionRecord.timetableData,
          _importBatch: batchRecord,
        },
        slot_count: pe.versionRecord.slotCount,
        archive_all_batches: pe.archiveAllBatches,
        matching_active_ids: pe.matchingActiveIds,
      }));

      const { data: rpcResult, error: rpcErr } = await supabase.rpc(
        "publish_university_pdf_batch_atomic",
        { p_entries: rpcEntries }
      );

      if (rpcErr) {
        if (
          rpcErr.code === "PGRST202" ||
          /publish_university_pdf_batch_atomic/i.test(rpcErr.message)
        ) {
          throw new Error(
            "Required atomic publish RPC function `publish_university_pdf_batch_atomic` is not installed in Supabase. Apply migration `20261201000100_atomic_pdf_timetable_rpc.sql` first."
          );
        }
        throw new Error(rpcErr.message);
      }

      if (!rpcResult?.success) {
        throw new Error("Atomic publish transaction aborted without committing.");
      }

      const createdIds: string[] = preparedEntries.map((p) => p.versionRecord.id);
      const { data: insertedRows } = await supabase
        .from("published_timetable_versions")
        .select("*")
        .in("id", createdIds);

      const publishedVersions = (insertedRows || []).map(mapSupabaseVersionRow);
      serverAdminStore.setImportBatch(batchRecord);

      return {
        success: true,
        batch: batchRecord,
        publishedVersions,
        validationIssues: revalidation.issues,
        summary: revalidation.summary,
      };
    } catch (err: any) {
      return {
        success: false,
        rolledBack: true,
        error: `Publish aborted safely by database transaction (zero partial changes committed): ${err.message}`,
      };
    }
  }

  // Non-production / synthetic in-memory test harness (serialized + atomic snapshot)
  if (process.env.NODE_ENV === "production") {
    return {
      success: false,
      error: "Persistence unavailable: Supabase credentials are required in production.",
    };
  }

  return runSerializedMemoryPdfTx(async () => {
    const archivedPriorIds: string[] = [];
    const createdVersionIds: string[] = [];
    const publishedVersions: PublishedTimetableVersion[] = [];

    const prevMemorySnapshots = new Map<string, PublishedTimetableVersion>();
    for (const v of serverAdminStore.getAllPublishedTimetables()) {
      prevMemorySnapshots.set(v.id, { ...v });
    }

    try {
      // Re-verify inside serialized critical section against concurrent modifications
      const currentActiveNow = serverAdminStore
        .getAllPublishedTimetables()
        .filter((v) => v.isActive && v.status !== "archived");

      for (const pe of preparedEntries) {
        const expectedSet = new Set(pe.matchingActiveIds);
        const currentScopeActive = currentActiveNow.filter(
          (v) =>
            v.branchCode.toUpperCase() === pe.versionRecord.branchCode &&
            normalizeSection(v.section) === pe.versionRecord.section &&
            (v.academicYear || "1st Year") === pe.versionRecord.academicYear &&
            v.semester === pe.versionRecord.semester &&
            (pe.archiveAllBatches || (v.batch || "ALL").toUpperCase() === pe.versionRecord.batch)
        );
        const unexpected = currentScopeActive.find((v) => !expectedSet.has(v.id));
        if (unexpected) {
          throw new Error(
            `CONCURRENT_MODIFICATION: Scope ${pe.versionRecord.branchCode} ${pe.versionRecord.section} (${pe.versionRecord.academicYear} ${pe.versionRecord.semester} batch ${pe.versionRecord.batch}) was modified concurrently by version ${unexpected.id}. Refresh and retry.`
          );
        }
      }

      for (let i = 0; i < preparedEntries.length; i++) {
        if (input.simulateFailureAtIndex !== undefined && i === input.simulateFailureAtIndex) {
          throw new Error(`Simulated atomic publish failure at scope index ${i}.`);
        }
        const { versionRecord, matchingActiveIds } = preparedEntries[i];
        for (const prevId of matchingActiveIds) {
          const existing = serverAdminStore.getAllPublishedTimetables().find((v) => v.id === prevId);
          if (existing) {
            const existingTd = { ...(existing.timetableData || {}), _archivedByBatchId: batchId };
            serverAdminStore.setPublishedTimetable({
              ...existing,
              isActive: false,
              status: "archived",
              timetableData: existingTd,
            });
            archivedPriorIds.push(prevId);
          }
        }
        const finalRecord: PublishedTimetableVersion = {
          ...versionRecord,
          timetableData: {
            ...versionRecord.timetableData,
            _importBatch: batchRecord,
          },
        };
        serverAdminStore.setPublishedTimetable(finalRecord);
        createdVersionIds.push(finalRecord.id);
        publishedVersions.push(finalRecord);
      }

      serverAdminStore.setImportBatch(batchRecord);
      return {
        success: true,
        batch: batchRecord,
        publishedVersions,
        validationIssues: revalidation.issues,
        summary: revalidation.summary,
      };
    } catch (err: any) {
      for (const id of createdVersionIds) {
        serverAdminStore.deletePublishedTimetable(id);
      }
      for (const prevId of archivedPriorIds) {
        const snap = prevMemorySnapshots.get(prevId);
        if (snap) {
          serverAdminStore.setPublishedTimetable(snap);
        }
      }
      return {
        success: false,
        rolledBack: true,
        error: `Publish failed cleanly and rolled back all partial changes: ${err.message}`,
      };
    }
  });
}

/**
 * Lists all traceable University-Wide PDF import batches along with live active/rolled-back status.
 */
export async function serverGetPdfImportBatches(
  adminUser: UserAccount
): Promise<{ success: boolean; batches: PdfImportBatchRecord[]; error?: string }> {
  if (adminUser.role !== "admin") {
    return { success: false, batches: [], error: "Access Denied." };
  }

  const batchMap = new Map<string, PdfImportBatchRecord>();
  const versionsById = new Map<string, PublishedTimetableVersion>();

  const supabase = await getSupabaseAdminClient();
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from("published_timetable_versions")
        .select("*")
        .order("published_at", { ascending: false })
        .limit(500);
      if (!error && data) {
        for (const row of data) {
          const mapped = mapSupabaseVersionRow(row);
          versionsById.set(mapped.id, mapped);
          const embeddedBatch = (row.timetable_data as any)?._importBatch as
            | PdfImportBatchRecord
            | undefined;
          if (embeddedBatch && embeddedBatch.batchId && !batchMap.has(embeddedBatch.batchId)) {
            batchMap.set(embeddedBatch.batchId, { ...embeddedBatch });
          }
        }
      }
    } catch {
      // ignore fallback to memory
    }
  } else {
    for (const v of serverAdminStore.getAllPublishedTimetables()) {
      versionsById.set(v.id, v);
      const embeddedBatch = (v.timetableData as any)?._importBatch as
        | PdfImportBatchRecord
        | undefined;
      if (embeddedBatch && embeddedBatch.batchId && !batchMap.has(embeddedBatch.batchId)) {
        batchMap.set(embeddedBatch.batchId, { ...embeddedBatch });
      }
    }
  }

  for (const memBatch of serverAdminStore.getAllImportBatches()) {
    if (!batchMap.has(memBatch.batchId)) {
      batchMap.set(memBatch.batchId, { ...memBatch });
    }
  }

  // Reconcile live active state from existing version rows
  const batches = Array.from(batchMap.values())
    .map((batch) => {
      if (batch.status === "rolled_back") return batch;
      const versionStates = batch.importedVersionIds
        .map((id) => versionsById.get(id))
        .filter((v): v is PublishedTimetableVersion => Boolean(v));
      if (versionStates.length === 0) return batch;
      const activeCount = versionStates.filter((v) => v.isActive && v.status !== "archived").length;
      const status: PdfImportBatchRecord["status"] =
        activeCount === 0
          ? "rolled_back"
          : activeCount < batch.importedVersionIds.length
          ? "partial"
          : "active";
      return { ...batch, status };
    })
    .sort((a, b) => new Date(b.importedAt).getTime() - new Date(a.importedAt).getTime());

  return { success: true, batches };
}

/**
 * Safely rolls back an entire University-Wide PDF import batch:
 * - Uses atomic Postgres RPC (`rollback_university_pdf_batch_atomic`) in Supabase mode
 * - Refuses stale rollbacks whenever ANY scope in the batch has newer active versions
 * - Rejects repeated rollbacks cleanly (idempotent status check + advisory lock)
 * - Guarantees zero partial mutations if an error occurs mid-rollback
 */
export async function serverRollbackPdfImportBatch(
  adminUser: UserAccount,
  batchId: string,
  internalOptions?: {
    simulateRollbackFailureAtIndex?: number;
  }
): Promise<{
  success: boolean;
  archivedCount: number;
  restoredCount: number;
  rolledBackOnError?: boolean;
  error?: string;
}> {
  if (adminUser.role !== "admin") {
    return { success: false, archivedCount: 0, restoredCount: 0, error: "Access Denied." };
  }

  const cleanBatchId = String(batchId || "").trim();
  if (!cleanBatchId) {
    return { success: false, archivedCount: 0, restoredCount: 0, error: "Invalid batchId." };
  }

  const supabase = await getSupabaseAdminClient();
  if (supabase) {
    try {
      const { data: rpcResult, error: rpcErr } = await supabase.rpc(
        "rollback_university_pdf_batch_atomic",
        { p_batch_id: cleanBatchId }
      );

      if (rpcErr) {
        if (
          rpcErr.code === "PGRST202" ||
          /rollback_university_pdf_batch_atomic/i.test(rpcErr.message)
        ) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error:
              "Required atomic rollback RPC function `rollback_university_pdf_batch_atomic` is not installed in Supabase. Apply migration `20261201000100_atomic_pdf_timetable_rpc.sql` first.",
          };
        }
        return {
          success: false,
          archivedCount: 0,
          restoredCount: 0,
          error: rpcErr.message,
        };
      }

      const memBatch = serverAdminStore.getImportBatch(cleanBatchId);
      if (memBatch) {
        serverAdminStore.setImportBatch({ ...memBatch, status: "rolled_back" });
      }

      return {
        success: true,
        archivedCount: Number(rpcResult?.archived_count || 0),
        restoredCount: Number(rpcResult?.restored_count || 0),
      };
    } catch (err: any) {
      return {
        success: false,
        archivedCount: 0,
        restoredCount: 0,
        error: err.message,
      };
    }
  }

  // In-memory store rollback (serialized & atomic snapshot)
  if (process.env.NODE_ENV === "production") {
    return {
      success: false,
      archivedCount: 0,
      restoredCount: 0,
      error: "Persistence unavailable: Supabase credentials are required in production.",
    };
  }

  return runSerializedMemoryPdfTx(async () => {
    const { batches } = await serverGetPdfImportBatches(adminUser);
    const targetBatch = batches.find((b) => b.batchId === cleanBatchId);
    if (!targetBatch) {
      return {
        success: false,
        archivedCount: 0,
        restoredCount: 0,
        error: "Import batch not found.",
      };
    }

    if (targetBatch.status === "rolled_back") {
      return {
        success: false,
        archivedCount: 0,
        restoredCount: 0,
        error: "This import batch has already been rolled back.",
      };
    }

    const allVersionsNow = serverAdminStore.getAllPublishedTimetables();
    const batchRowSet = new Set(targetBatch.importedVersionIds);
    const validatedRestoreIds: string[] = [];
    const restoreKeys = new Set<string>();

    // Critical stale-rollback, coexistence, and provenance verification per affected scope
    for (const sc of targetBatch.scopesAffected) {
      const scBatch = (sc.batch || "ALL").trim().toUpperCase();
      const archiveAll =
        sc.archiveAllBatches ?? (scBatch === "ALL" && sc.importMode === "REPLACE_SCOPE");
      const importedRow = allVersionsNow.find(
        (v) => v.id === sc.versionId && batchRowSet.has(v.id)
      );
      if (!importedRow) {
        return {
          success: false,
          archivedCount: 0,
          restoredCount: 0,
          error: `Invalid batch metadata: imported version ${sc.versionId} does not belong to batch ${cleanBatchId}.`,
        };
      }

      const allActiveForScope = allVersionsNow.filter(
        (v) =>
          v.isActive &&
          v.status !== "archived" &&
          v.branchCode.toUpperCase() === sc.branchCode.toUpperCase() &&
          normalizeSection(v.section) === normalizeSection(sc.section) &&
          (v.academicYear || "1st Year") === (sc.academicYear || "1st Year") &&
          v.semester === sc.semester
      );
      const sameBatchActive = allActiveForScope.filter(
        (v) => (v.batch || "ALL").toUpperCase() === scBatch
      );

      if (sameBatchActive.length !== 1 || sameBatchActive[0].id !== sc.versionId) {
        return {
          success: false,
          archivedCount: 0,
          restoredCount: 0,
          error: `Stale rollback rejected: Scope ${sc.branchCode} ${sc.section} (${sc.academicYear} ${sc.semester} batch ${scBatch}) has newer or modified timetable versions. Rollback aborted to preserve newer changes.`,
        };
      }

      if (archiveAll) {
        if (allActiveForScope.length !== 1 || allActiveForScope[0].id !== sc.versionId) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error: `Stale rollback rejected: Scope ${sc.branchCode} ${sc.section} (${sc.academicYear} ${sc.semester}) has newer or coexisting batch versions.`,
          };
        }
      } else if (scBatch === "ALL") {
        const newerOther = allActiveForScope.find(
          (v) =>
            v.id !== sc.versionId &&
            new Date(v.publishedAt || 0).getTime() > new Date(importedRow.publishedAt || 0).getTime()
        );
        if (newerOther) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error: `Stale rollback rejected: Scope ${sc.branchCode} ${sc.section} (${sc.academicYear} ${sc.semester}) has newer version ${newerOther.id}.`,
          };
        }
      } else {
        const newerAll = allActiveForScope.find(
          (v) =>
            v.id !== sc.versionId &&
            (v.batch || "ALL").toUpperCase() === "ALL" &&
            new Date(v.publishedAt || 0).getTime() > new Date(importedRow.publishedAt || 0).getTime()
        );
        if (newerAll) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error: `Stale rollback rejected: Batch ${scBatch} was superseded by newer ALL version ${newerAll.id}.`,
          };
        }
      }

      const candidatePrevIds =
        Array.isArray(sc.archivedPreviousIds)
          ? sc.archivedPreviousIds
          : sc.previousVersionId
          ? [sc.previousVersionId]
          : [];

      for (const prevId of candidatePrevIds) {
        const prevRow = allVersionsNow.find((v) => v.id === prevId);
        if (!prevRow) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error: `Cannot roll back: Prior version ${prevId} for ${sc.branchCode} ${sc.section} no longer exists.`,
          };
        }
        if (batchRowSet.has(prevRow.id)) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error: `Invalid prior version: ${prevId} was created by this same batch.`,
          };
        }
        if (
          prevRow.branchCode.toUpperCase() !== sc.branchCode.toUpperCase() ||
          normalizeSection(prevRow.section) !== normalizeSection(sc.section) ||
          (prevRow.academicYear || "1st Year") !== (sc.academicYear || "1st Year") ||
          prevRow.semester !== sc.semester
        ) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error: `Invalid prior scope: ${prevId} belongs to ${prevRow.branchCode} ${prevRow.section}, not ${sc.branchCode} ${sc.section}.`,
          };
        }
        if (!archiveAll && (prevRow.batch || "ALL").toUpperCase() !== scBatch) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error: `Invalid prior batch: rollback for batch ${scBatch} cannot reactivate ${prevId} (batch ${prevRow.batch}).`,
          };
        }
        if (prevRow.isActive || (prevRow.status && prevRow.status !== "archived")) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error: `Invalid prior state: ${prevId} is not archived.`,
          };
        }
        if (
          new Date(prevRow.publishedAt || 0).getTime() >
          new Date(importedRow.publishedAt || 0).getTime()
        ) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error: `Invalid prior version: ${prevId} is newer than this import batch.`,
          };
        }
        const archivedByBatch = (prevRow.timetableData as any)?._archivedByBatchId;
        if (archivedByBatch && archivedByBatch !== cleanBatchId) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error: `Invalid prior provenance: ${prevId} was archived by another operation (${archivedByBatch}), not batch ${cleanBatchId}.`,
          };
        }

        const rKey = `${(sc.academicYear || "1st Year").toLowerCase()}|${sc.semester.toLowerCase()}|${sc.branchCode.toUpperCase()}|${normalizeSection(sc.section)}|${(prevRow.batch || "ALL").toUpperCase()}`;
        if (restoreKeys.has(rKey)) {
          return {
            success: false,
            archivedCount: 0,
            restoredCount: 0,
            error: `Duplicate prior restore target for ${rKey}.`,
          };
        }
        restoreKeys.add(rKey);
        if (!validatedRestoreIds.includes(prevId)) validatedRestoreIds.push(prevId);
      }
    }

    // Defensive check on every ID in top-level previousVersionIds (reject tampered/unrelated IDs)
    for (const prevId of targetBatch.previousVersionIds || []) {
      if (validatedRestoreIds.includes(prevId)) continue;
      const prevRow = allVersionsNow.find((v) => v.id === prevId);
      if (!prevRow) {
        return {
          success: false,
          archivedCount: 0,
          restoredCount: 0,
          error: `Cannot roll back: Prior version ${prevId} no longer exists.`,
        };
      }
      const matchingScope = targetBatch.scopesAffected.find((sc) => {
        const scBatch = (sc.batch || "ALL").trim().toUpperCase();
        const archiveAll =
          sc.archiveAllBatches ?? (scBatch === "ALL" && sc.importMode === "REPLACE_SCOPE");
        return (
          prevRow.branchCode.toUpperCase() === sc.branchCode.toUpperCase() &&
          normalizeSection(prevRow.section) === normalizeSection(sc.section) &&
          (prevRow.academicYear || "1st Year") === (sc.academicYear || "1st Year") &&
          prevRow.semester === sc.semester &&
          (archiveAll || (prevRow.batch || "ALL").toUpperCase() === scBatch)
        );
      });
      if (!matchingScope) {
        return {
          success: false,
          archivedCount: 0,
          restoredCount: 0,
          error: `Invalid prior version ${prevId}: does not belong to any exact scope affected by batch ${cleanBatchId}.`,
        };
      }
      const archivedByBatch = (prevRow.timetableData as any)?._archivedByBatchId;
      if (
        batchRowSet.has(prevRow.id) ||
        prevRow.isActive ||
        (prevRow.status && prevRow.status !== "archived") ||
        (archivedByBatch && archivedByBatch !== cleanBatchId)
      ) {
        return {
          success: false,
          archivedCount: 0,
          restoredCount: 0,
          error: `Invalid prior provenance for ${prevId}: was not archived by batch ${cleanBatchId}.`,
        };
      }
      validatedRestoreIds.push(prevId);
    }

    // Full snapshot before mutating anything so failed mid-rollback restores 100% cleanly
    const versionSnapshots = allVersionsNow.map((v) => ({
      ...v,
      timetableData: v.timetableData
        ? JSON.parse(JSON.stringify(v.timetableData))
        : v.timetableData,
    }));
    const batchSnapshot = serverAdminStore.getImportBatch(cleanBatchId)
      ? { ...serverAdminStore.getImportBatch(cleanBatchId)! }
      : { ...targetBatch };

    let archivedCount = 0;
    let restoredCount = 0;

    try {
      for (let i = 0; i < targetBatch.importedVersionIds.length; i++) {
        if (
          internalOptions?.simulateRollbackFailureAtIndex !== undefined &&
          i === internalOptions.simulateRollbackFailureAtIndex
        ) {
          throw new Error(`Simulated rollback failure at index ${i}.`);
        }
        const id = targetBatch.importedVersionIds[i];
        const existing = serverAdminStore.getAllPublishedTimetables().find((v) => v.id === id);
        if (existing) {
          const td: any = { ...existing.timetableData };
          if (td._importBatch) {
            td._importBatch = { ...td._importBatch, status: "rolled_back" };
          }
          serverAdminStore.setPublishedTimetable({
            ...existing,
            isActive: false,
            status: "archived",
            timetableData: td,
          });
          archivedCount++;
        }
      }

      for (const prevId of validatedRestoreIds) {
        const existing = serverAdminStore.getAllPublishedTimetables().find((v) => v.id === prevId);
        if (existing) {
          serverAdminStore.setPublishedTimetable({
            ...existing,
            isActive: true,
            status: "active",
          });
          restoredCount++;
        }
      }

      serverAdminStore.setImportBatch({ ...targetBatch, status: "rolled_back" });

      return {
        success: true,
        archivedCount,
        restoredCount,
      };
    } catch (err: any) {
      // Restore full pre-rollback state
      for (const snap of versionSnapshots) {
        serverAdminStore.setPublishedTimetable(snap);
      }
      serverAdminStore.setImportBatch(batchSnapshot);
      return {
        success: false,
        archivedCount: 0,
        restoredCount: 0,
        rolledBackOnError: true,
        error: `Rollback failed cleanly and preserved previous state: ${err.message}`,
      };
    }
  });
}

