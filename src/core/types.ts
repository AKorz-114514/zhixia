export const NOT_FORMAT = 'zhixia.not'
export const NOT_FORMAT_VERSION = 1
export const NOT_MIMETYPE = 'application/vnd.zhixia.not+zip'

export type NoteType =
  | 'detail_note'
  | 'mistake'
  | 'knowledge_map'
  | 'concept_card'
  | 'summary'
  | 'other'

export type NoteStatus = 'unorganized' | 'ai_draft' | 'needs_review' | 'approved'

export type BlockType =
  | 'heading'
  | 'paragraph'
  | 'list'
  | 'table'
  | 'formula'
  | 'image'
  | 'quote'
  | 'callout'
  | 'question'
  | 'code'
  | 'divider'

export type BlockOrigin =
  | 'source_excerpt'
  | 'normalized'
  | 'ai_paraphrase'
  | 'ai_inference'
  | 'image_redraw'
  | 'user_edit'

export type BlockStatus = 'draft' | 'needs_review' | 'accepted' | 'rejected'

export interface SourceRef {
  sourceId: string
  page?: number
  /** Character offsets within the source snapshot text. */
  start?: number
  end?: number
  /** Seconds within an audio/video source. */
  timeStart?: number
  timeEnd?: number
  quote?: string
}

export interface KnowledgePointRef {
  id: string
  name: string
  /** Breadcrumb paths such as "数学 / 函数 / 导数 / 单调性". */
  paths?: string[]
  confidence?: number
}

export type ReviewGrade = 'again' | 'hard' | 'good' | 'easy'

/**
 * Spaced-repetition state stored with the note, so a `.not` package keeps its
 * learning history when copied to another machine or re-indexed.
 */
export interface ReviewState {
  /** ISO timestamp of the next due occurrence. */
  dueAt: string
  /** Whole days until the next review; 0 means the next review is sub-day. */
  intervalDays: number
  /** SM-2-style ease factor, normally 1.3–3.0. */
  ease: number
  /** Number of completed reviews. */
  reps: number
  /** Number of times the learner pressed "again". */
  lapses: number
  /** ISO timestamp of the most recent review. */
  lastReviewedAt: string
  lastGrade: ReviewGrade
}

export interface NoteMetadata {
  subjects: string[]
  primarySubject?: string
  knowledgePoints: KnowledgePointRef[]
  importance: number
  difficulty: number
  types: NoteType[]
  status: NoteStatus
  tags: string[]
  /** Optional P1 learning state; absent for notes that were never reviewed. */
  review?: ReviewState
  /** Read-only protection. Locked notes cannot be edited until explicitly unlocked. */
  locked?: boolean
}

export interface BlockData {
  text?: string
  level?: number
  items?: string[]
  ordered?: boolean
  rows?: string[][]
  header?: string[]
  caption?: string
  latex?: string
  display?: boolean
  /** Relative path inside the .not package, e.g. assets/originals/x.png. */
  assetPath?: string
  svgPath?: string
  alt?: string
  tone?: 'info' | 'warning' | 'success'
  title?: string
  stem?: string
  /** Original quiz type for a `question` block, when known. */
  questionType?: 'single' | 'multiple' | 'judge' | 'fill' | 'short'
  options?: string[]
  answer?: string
  analysis?: string
  difficulty?: number
  language?: string
}

export interface Block {
  id: string
  type: BlockType
  version: number
  data: BlockData
  sourceRefs: SourceRef[]
  origin: BlockOrigin
  confidence?: number
  status?: BlockStatus
  derivedFrom?: string
}

export interface SourceRecord {
  id: string
  kind: 'url' | 'file' | 'image' | 'audio' | 'video' | 'manual'
  uri: string
  title?: string
  author?: string
  publishedAt?: string
  retrievedAt: string
  contentHash: string
  /** Relative path inside the package, e.g. snapshots/src_abc.txt. */
  snapshot?: string
  mimeType?: string
  size?: number
  originalIncluded?: boolean
}

export type RelationType =
  | 'belongsTo'
  | 'relatedTo'
  | 'prerequisite'
  | 'contains'
  | 'contrastsWith'
  | 'sameMistake'
  | 'sourceOf'

export interface RelationRecord {
  id: string
  from: string
  to: string
  type: RelationType
  origin: 'user' | 'ai'
  confidence?: number
  confirmed: boolean
}

export interface NoteManifest {
  format: typeof NOT_FORMAT
  formatVersion: number
  noteId: string
  title: string
  summary?: string
  createdAt: string
  updatedAt: string
  revision: number
  language: string
  metadata: NoteMetadata
  files: {
    blocks: 'blocks.jsonl'
    sources: 'sources.jsonl'
    relations: 'relations.jsonl'
    assets: string[]
    snapshots: string[]
  }
  hashes: Record<string, string>
}

export interface NotePackageData {
  manifest: NoteManifest
  blocks: Block[]
  sources: SourceRecord[]
  relations: RelationRecord[]
  /** Keyed by path relative to the package root, e.g. assets/originals/a.png. */
  assets: Record<string, Uint8Array>
  /** Keyed by path relative to the package root, e.g. snapshots/src_a.txt. */
  snapshots: Record<string, string>
}

export interface NotePackageReadResult {
  pkg: NotePackageData
  warnings: string[]
  damagedAssets: string[]
}

export interface NoteDraft {
  id: string
  title: string
  summary?: string
  metadata: NoteMetadata
  blocks: Block[]
  sources: SourceRecord[]
  relations: RelationRecord[]
  previewText?: string
}

export interface NoteSummary {
  id: string
  title: string
  path: string
  summary: string
  metadata: NoteMetadata
  createdAt: string
  updatedAt: string
  revision: number
  blockCount: number
  sourceCount: number
}

export interface ReviewItem {
  note: NoteSummary
  kind: 'new' | 'due'
  state?: ReviewState
}

export interface ReviewPlan {
  /** Timestamp used to build this plan. */
  now: string
  /** New notes and reviewed notes whose due time has arrived. */
  due: ReviewItem[]
  /** Reviewed notes due within the next seven days. */
  upcoming: ReviewItem[]
  /** Count of all due items, even when the visible queue is limited. */
  totalDue: number
  /** Count of never-reviewed notes. */
  newCount: number
  /** Notes whose most recent review happened on the current local day. */
  reviewedToday: number
  dailyGoal: number
}

export interface ReviewGradeResult {
  noteId: string
  state: ReviewState
}

export function emptyMetadata(): NoteMetadata {
  return {
    subjects: [],
    knowledgePoints: [],
    importance: 3,
    difficulty: 3,
    types: ['detail_note'],
    status: 'unorganized',
    tags: []
  }
}

export function createNoteManifest(
  noteId: string,
  title: string,
  metadata: NoteMetadata = emptyMetadata(),
  now: string = new Date().toISOString()
): NoteManifest {
  return {
    format: NOT_FORMAT,
    formatVersion: NOT_FORMAT_VERSION,
    noteId,
    title: title || '未命名笔记',
    summary: '',
    createdAt: now,
    updatedAt: now,
    revision: 1,
    language: 'zh-CN',
    metadata,
    files: {
      blocks: 'blocks.jsonl',
      sources: 'sources.jsonl',
      relations: 'relations.jsonl',
      assets: [],
      snapshots: []
    },
    hashes: {}
  }
}
