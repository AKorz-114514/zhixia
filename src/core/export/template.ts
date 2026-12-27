/**
 * Built-in note export templates shared by PDF (HTML) and Word (DOCX).
 * A template only changes typography/layout; it never changes which blocks or
 * sources are exported.
 */
export type ExportTemplate = 'standard' | 'study' | 'exam'

export const EXPORT_TEMPLATES: readonly ExportTemplate[] = ['standard', 'study', 'exam']

export const DEFAULT_EXPORT_TEMPLATE: ExportTemplate = 'standard'

export const EXPORT_TEMPLATE_LABELS: Record<ExportTemplate, string> = {
  standard: '标准',
  study: '学习',
  exam: '考试'
}

export const EXPORT_TEMPLATE_DESCRIPTIONS: Record<ExportTemplate, string> = {
  standard: '清爽的通用版式，适合直接阅读与归档',
  study: '宽松行距、章节编号与复习友好的标题，标签和来源更紧凑',
  exam: '紧凑版面，题目与答案解析分区，适合打印练习'
}

export function isExportTemplate(value: unknown): value is ExportTemplate {
  return value === 'standard' || value === 'study' || value === 'exam'
}

/** Unknown or missing values fall back to `standard`, keeping old callers working. */
export function normalizeExportTemplate(value: unknown): ExportTemplate {
  return isExportTemplate(value) ? value : DEFAULT_EXPORT_TEMPLATE
}
