import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  HISTORY_VERSION,
  MAX_QUIZ_ATTEMPTS,
  MAX_VERIFY_REPORTS,
  createQuizAttemptRecord,
  createVerifyReportRecord,
  normalizeQuizAttemptQuery,
  normalizeQuizAttemptRecord,
  normalizeVerifyReportRecord,
  queryQuizAttempts,
  type QuizAttemptInput,
  type QuizAttemptList,
  type QuizAttemptQuery,
  type QuizAttemptRecord,
  type VerifyReportInput,
  type VerifyReportRecord
} from '../core/learning-history'

const HISTORY_FILE_NAME = 'learning-history.json'
/** Best effort: cookies/tokens never live here, but keep the file owner-only where the OS allows it. */
const HISTORY_FILE_MODE = 0o600

interface HistoryFile {
  version: number
  quizAttempts: QuizAttemptRecord[]
  verifyReports: VerifyReportRecord[]
}

/**
 * Small, Electron-free persistence store for learning history. It is loaded
 * once at construction and every mutation is written atomically (temp file +
 * rename) so a crash cannot leave a half-written JSON document behind.
 */
export class LearningHistoryStore {
  readonly filePath: string
  private quizAttempts: QuizAttemptRecord[] = []
  private verifyReports: VerifyReportRecord[] = []

  constructor(dataDir: string) {
    this.filePath = join(dataDir, HISTORY_FILE_NAME)
    this.load()
  }

  recordQuizAttempt(input: QuizAttemptInput): QuizAttemptRecord {
    const record = createQuizAttemptRecord(input)
    this.quizAttempts.push(record)
    if (this.quizAttempts.length > MAX_QUIZ_ATTEMPTS) {
      this.quizAttempts.splice(0, this.quizAttempts.length - MAX_QUIZ_ATTEMPTS)
    }
    this.persist()
    return record
  }

  listQuizAttempts(query: QuizAttemptQuery = {}): QuizAttemptList {
    return queryQuizAttempts(this.quizAttempts, normalizeQuizAttemptQuery(query))
  }

  recordVerifyReport(input: VerifyReportInput): VerifyReportRecord {
    const record = createVerifyReportRecord(input)
    this.verifyReports = this.verifyReports.filter((report) => report.noteId !== record.noteId)
    this.verifyReports.push(record)
    if (this.verifyReports.length > MAX_VERIFY_REPORTS) {
      this.verifyReports.splice(0, this.verifyReports.length - MAX_VERIFY_REPORTS)
    }
    this.persist()
    return record
  }

  /** Latest report per note, newest first. */
  listVerifyReports(): VerifyReportRecord[] {
    return [...this.verifyReports].sort((left, right) => timeOf(right.recordedAt) - timeOf(left.recordedAt))
  }

  latestVerifyReport(noteId: string): VerifyReportRecord | null {
    if (typeof noteId !== 'string' || !noteId.trim()) return null
    const wanted = noteId.trim()
    const matches = this.verifyReports.filter((report) => report.noteId === wanted)
    if (matches.length === 0) return null
    return matches.sort((left, right) => timeOf(right.recordedAt) - timeOf(left.recordedAt))[0]
  }

  private load(): void {
    try {
      if (!existsSync(this.filePath)) return
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<HistoryFile> | null
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      if (parsed.version !== HISTORY_VERSION) return

      if (Array.isArray(parsed.quizAttempts)) {
        const attempts: QuizAttemptRecord[] = []
        const seen = new Set<string>()
        for (const raw of parsed.quizAttempts) {
          const record = normalizeQuizAttemptRecord(raw)
          if (!record || seen.has(record.id)) continue
          seen.add(record.id)
          attempts.push(record)
        }
        this.quizAttempts = attempts.slice(-MAX_QUIZ_ATTEMPTS)
      }

      if (Array.isArray(parsed.verifyReports)) {
        // Keep at most one report per note; a later entry in the file wins.
        const reports: VerifyReportRecord[] = []
        for (const raw of parsed.verifyReports) {
          const record = normalizeVerifyReportRecord(raw)
          if (!record) continue
          const existing = reports.findIndex((report) => report.noteId === record.noteId)
          if (existing >= 0) reports.splice(existing, 1)
          reports.push(record)
        }
        this.verifyReports = reports.slice(-MAX_VERIFY_REPORTS)
      }
    } catch {
      // A corrupt or unreadable file must not block grading/verification; start empty
      // and let the next mutation replace it with a valid document.
      this.quizAttempts = []
      this.verifyReports = []
    }
  }

  private persist(): void {
    const payload: HistoryFile = {
      version: HISTORY_VERSION,
      quizAttempts: this.quizAttempts,
      verifyReports: this.verifyReports
    }
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tempPath = `${this.filePath}.tmp`
    writeFileSync(tempPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: HISTORY_FILE_MODE })
    // Windows can briefly reject an atomic rename while Defender/indexers hold the
    // destination. Retry a few times before surfacing a write failure.
    let lastError: unknown
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        renameSync(tempPath, this.filePath)
        lastError = undefined
        break
      } catch (error) {
        lastError = error
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1))
      }
    }
    if (lastError) throw lastError
    try {
      chmodSync(this.filePath, HISTORY_FILE_MODE)
    } catch {
      // Windows and some filesystems ignore POSIX modes; this is best effort only.
    }
  }
}

function timeOf(iso: string): number {
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}
