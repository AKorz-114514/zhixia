/**
 * 公共社区插件系统的数据层：清单校验、一次性命令返回协议、轻量文本分块。
 *
 * 这里只做纯数据校验，不执行任何插件代码；进程启动、笔记读写与超时控制位于
 * src/main/plugins.ts。清单里的 entry 虽然在这里接受
 * parsePluginManifest 校验，但真正传给子进程的永远是 PluginManager 自己解析出的
 * 绝对路径，调用方不能借路径做任何事。
 */
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { newBlockId, newNoteId } from './ids'
import {
  createNoteManifest,
  emptyMetadata,
  type Block,
  type NotePackageData
} from './types'

/** 当前支持的插件 API 版本。清单的 apiVersion 必须与之一致。 */
export const PLUGIN_API_VERSION = '1'

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/
export const PLUGIN_COMMAND_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** plugin.json 的最大字节数（与 PluginManager 的读取上限一致）。 */
export const PLUGIN_MANIFEST_MAX_BYTES = 64 * 1024

/** entry 允许的脚本后缀（大小写不敏感）。 */
export const PLUGIN_ENTRY_EXTENSIONS = ['.js', '.mjs', '.cjs'] as const

/** 清单与命令返回协议的公开长度限制（按 JS 字符数计）。 */
export const PLUGIN_LIMITS = {
  idLength: 64,
  nameLength: 100,
  versionLength: 32,
  descriptionLength: 500,
  authorLength: 100,
  homepageLength: 500,
  entryLength: 300,
  commands: 50,
  commandTitleLength: 100,
  commandDescriptionLength: 500,
  messageLength: 2_000,
  errorLength: 2_000,
  outputLength: 100_000,
  clipboardLength: 100_000,
  appendTextLength: 50_000,
  newNoteTitleLength: 200,
  newNoteTextLength: 200_000
} as const

export interface PluginCommand {
  id: string
  title: string
  description?: string
  /** 为 true 时，命令需要一篇笔记上下文；管理器会拒绝没有 noteId 的调用。 */
  needsNote?: boolean
}

export interface PluginManifest {
  id: string
  name: string
  version: string
  description: string
  author: string
  homepage: string
  apiVersion: string
  /** 相对插件目录的脚本路径，使用 / 分隔，例如 "index.js" 或 "lib/main.mjs"。 */
  entry: string
  commands: PluginCommand[]
}

// ---------------------------------------------------------------------------
// 清单校验
// ---------------------------------------------------------------------------

const versionPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?(?:\+[0-9A-Za-z.-]{1,32})?$/
const reservedDevicePattern = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const homepagePattern = /^https?:\/\/[^\s]+$/i

interface InspectedEntry {
  segments: string[]
}

function inspectEntryPath(entry: string): InspectedEntry | { problem: string } {
  if (entry.length === 0) return { problem: 'entry 不能为空' }
  if (entry.length > PLUGIN_LIMITS.entryLength) {
    return { problem: `entry 长度不能超过 ${PLUGIN_LIMITS.entryLength} 个字符` }
  }
  if (/[\u0000-\u001f\u007f]/.test(entry)) return { problem: 'entry 不能包含控制字符' }
  if (entry.includes('\\')) return { problem: 'entry 必须使用 / 作为路径分隔符' }
  if (entry.startsWith('/')) return { problem: 'entry 必须是插件目录内的相对路径，不能是绝对路径' }
  if (/^[A-Za-z]:/.test(entry)) return { problem: 'entry 不能包含盘符' }
  const segments = entry.split('/')
  for (const segment of segments) {
    if (segment.length === 0) return { problem: 'entry 不能包含空路径段' }
    if (segment === '.' || segment === '..' || /^\.+$/.test(segment)) {
      return { problem: 'entry 不能包含 . 或 .. 路径段' }
    }
    if (segment.includes(':')) return { problem: 'entry 不能包含冒号' }
    if (/[. ]$/.test(segment)) return { problem: 'entry 的路径段不能以点或空格结尾' }
    if (reservedDevicePattern.test(segment)) return { problem: 'entry 不能使用 Windows 保留设备名' }
  }
  const last = segments[segments.length - 1]
  const dot = last.lastIndexOf('.')
  const extension = dot >= 0 ? last.slice(dot).toLowerCase() : ''
  if (!(PLUGIN_ENTRY_EXTENSIONS as readonly string[]).includes(extension)) {
    return { problem: 'entry 必须是 .js、.mjs 或 .cjs 脚本' }
  }
  return { segments }
}

function formatZodError(label: string, error: unknown, maxLength = 500): string {
  if (!(error instanceof z.ZodError)) return `${label}无效`
  const issues = error.issues.slice(0, 5).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(root)'
    return `${path}: ${issue.message}`
  })
  let detail = issues.join('；')
  if (detail.length > maxLength) detail = `${detail.slice(0, maxLength)}…`
  return `${label}无效：${detail}`
}

const pluginEntrySchema = z
  .string()
  .max(PLUGIN_LIMITS.entryLength, `entry 长度不能超过 ${PLUGIN_LIMITS.entryLength} 个字符`)
  .superRefine((value, ctx) => {
    const inspected = inspectEntryPath(value)
    if ('problem' in inspected) {
      ctx.addIssue({ code: 'custom', message: inspected.problem })
    }
  })

const pluginCommandSchema = z.strictObject({
  id: z
    .string()
    .regex(PLUGIN_COMMAND_ID_PATTERN, '命令 id 必须匹配 ^[a-z0-9][a-z0-9._-]{0,63}$'),
  title: z
    .string()
    .trim()
    .min(1, '命令 title 不能为空')
    .max(PLUGIN_LIMITS.commandTitleLength, `命令 title 不能超过 ${PLUGIN_LIMITS.commandTitleLength} 个字符`),
  description: z
    .string()
    .max(
      PLUGIN_LIMITS.commandDescriptionLength,
      `命令 description 不能超过 ${PLUGIN_LIMITS.commandDescriptionLength} 个字符`
    )
    .optional(),
  needsNote: z.boolean().optional()
})

const pluginManifestSchema = z
  .strictObject({
    id: z.string().regex(PLUGIN_ID_PATTERN, '插件 id 必须匹配 ^[a-z0-9][a-z0-9._-]{2,63}$'),
    name: z
      .string()
      .trim()
      .min(1, 'name 不能为空')
      .max(PLUGIN_LIMITS.nameLength, `name 不能超过 ${PLUGIN_LIMITS.nameLength} 个字符`),
    version: z
      .string()
      .regex(versionPattern, 'version 必须是形如 1.0.0 的语义化版本号')
      .max(PLUGIN_LIMITS.versionLength, `version 不能超过 ${PLUGIN_LIMITS.versionLength} 个字符`),
    description: z
      .string()
      .max(PLUGIN_LIMITS.descriptionLength, `description 不能超过 ${PLUGIN_LIMITS.descriptionLength} 个字符`),
    author: z
      .string()
      .max(PLUGIN_LIMITS.authorLength, `author 不能超过 ${PLUGIN_LIMITS.authorLength} 个字符`),
    homepage: z
      .string()
      .max(PLUGIN_LIMITS.homepageLength, `homepage 不能超过 ${PLUGIN_LIMITS.homepageLength} 个字符`)
      .refine(
        (value) => value === '' || homepagePattern.test(value),
        'homepage 必须为空字符串或 http(s) URL'
      ),
    apiVersion: z
      .string()
      .refine((value) => value === PLUGIN_API_VERSION, `apiVersion 必须为当前支持的 "${PLUGIN_API_VERSION}"`),
    entry: pluginEntrySchema,
    commands: z
      .array(pluginCommandSchema)
      .min(1, '至少需要声明一个命令')
      .max(PLUGIN_LIMITS.commands, `命令数量不能超过 ${PLUGIN_LIMITS.commands} 个`)
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>()
    value.commands.forEach((command, index) => {
      if (seen.has(command.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['commands', index, 'id'],
          message: `命令 id 重复：${command.id}`
        })
      }
      seen.add(command.id)
    })
  })

/**
 * 校验并解析一个插件清单对象。
 *
 * 除了结构校验（未知字段、重复命令 id、长度、API 版本）之外，还会在文件系统上
 * 确认 entry：必须是插件目录内的、逐级不含符号链接的普通脚本文件。任何失败都会
 * 抛出带安全中文说明的 Error（不包含宿主绝对路径或清单原文）。
 */
export function parsePluginManifest(raw: unknown, pluginDir: string): PluginManifest {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('插件清单无效：必须是 JSON 对象')
  }
  let serialized = ''
  try {
    serialized = JSON.stringify(raw) ?? ''
  } catch {
    throw new Error('插件清单无效：无法序列化')
  }
  if (Buffer.byteLength(serialized, 'utf8') > PLUGIN_MANIFEST_MAX_BYTES) {
    throw new Error(`插件清单无效：大小超过 ${PLUGIN_MANIFEST_MAX_BYTES / 1024}KB 限制`)
  }
  let parsed: z.infer<typeof pluginManifestSchema>
  try {
    parsed = pluginManifestSchema.parse(raw)
  } catch (error) {
    throw new Error(formatZodError('插件清单', error))
  }
  const inspected = inspectEntryPath(parsed.entry)
  if ('problem' in inspected) {
    throw new Error(`插件清单无效：${inspected.problem}`)
  }
  verifyEntryFile(pluginDir, parsed.entry, inspected.segments)
  const manifest: PluginManifest = {
    id: parsed.id,
    name: parsed.name,
    version: parsed.version,
    description: parsed.description,
    author: parsed.author,
    homepage: parsed.homepage,
    apiVersion: parsed.apiVersion,
    entry: parsed.entry,
    commands: parsed.commands.map((command) => {
      const copy: PluginCommand = { id: command.id, title: command.title }
      if (command.description !== undefined) copy.description = command.description
      if (command.needsNote !== undefined) copy.needsNote = command.needsNote
      return copy
    })
  }
  return manifest
}

/** 逐级检查 entry，确保没有符号链接、每一级父路径都是目录、最终是普通文件。 */
function verifyEntryFile(pluginDir: string, entry: string, segments: string[]): void {
  let root: string
  try {
    root = realpathSync(resolve(pluginDir))
  } catch {
    throw new Error('插件清单无效：插件目录不存在')
  }
  const target = resolve(root, ...segments)
  const lexicalRelative = relative(root, target)
  if (
    lexicalRelative.length === 0 ||
    lexicalRelative.startsWith('..') ||
    isAbsolute(lexicalRelative)
  ) {
    throw new Error('插件清单无效：entry 不能指向插件目录之外')
  }
  let cursor = root
  for (let index = 0; index < segments.length; index += 1) {
    cursor = join(cursor, segments[index])
    let stat
    try {
      stat = lstatSync(cursor)
    } catch {
      throw new Error(`插件清单无效：entry 指向的文件不存在（${entry}）`)
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`插件清单无效：entry 不能经过或指向符号链接（${entry}）`)
    }
    const last = index === segments.length - 1
    if (last) {
      if (!stat.isFile()) {
        throw new Error(`插件清单无效：entry 必须是普通文件（${entry}）`)
      }
    } else if (!stat.isDirectory()) {
      throw new Error(`插件清单无效：entry 的父级必须是目录（${entry}）`)
    }
  }
  let realTarget: string
  try {
    realTarget = realpathSync(target)
  } catch {
    throw new Error(`插件清单无效：entry 指向的文件不存在（${entry}）`)
  }
  const realRelative = relative(root, realTarget)
  if (realRelative.length === 0 || realRelative.startsWith('..') || isAbsolute(realRelative)) {
    throw new Error('插件清单无效：entry 不能指向插件目录之外')
  }
}

// ---------------------------------------------------------------------------
// 一次性命令返回协议
// ---------------------------------------------------------------------------

/**
 * 插件向 stdout 输出的唯一 JSON 对象（严格模式，不允许未知字段）。
 *
 * 公开约定：
 * - `ok` 为 true 时不能带 `error`；可以带 `message`、`output`、`clipboard`、
 *   `appendText`、`newNote`。
 * - `ok` 为 false 时必须带非空的 `error`，且不能带任何写入字段
 *   （`newNote`、`appendText`、`clipboard`），管理器不会执行副作用。
 * - `newNote` 与 `appendText` 互斥：一次命令只做一件事，避免部分成功。
 * - `appendText` 只能用于调用时提供了 noteId 的命令，追加为当前笔记末尾的一个
 *   段落块（origin 为 user_edit）。
 */
export const pluginNewNoteSchema = z.strictObject({
  title: z
    .string()
    .min(1, 'newNote.title 不能为空')
    .max(PLUGIN_LIMITS.newNoteTitleLength, `newNote.title 不能超过 ${PLUGIN_LIMITS.newNoteTitleLength} 个字符`)
    .refine((value) => value.trim().length > 0, 'newNote.title 不能只有空白字符'),
  text: z
    .string()
    .min(1, 'newNote.text 不能为空')
    .max(PLUGIN_LIMITS.newNoteTextLength, `newNote.text 不能超过 ${PLUGIN_LIMITS.newNoteTextLength} 个字符`)
    .refine((value) => value.trim().length > 0, 'newNote.text 不能只有空白字符')
})

export const pluginResponseSchema = z
  .strictObject({
    ok: z.boolean(),
    message: z
      .string()
      .max(PLUGIN_LIMITS.messageLength, `message 不能超过 ${PLUGIN_LIMITS.messageLength} 个字符`)
      .optional(),
    output: z
      .string()
      .max(PLUGIN_LIMITS.outputLength, `output 不能超过 ${PLUGIN_LIMITS.outputLength} 个字符`)
      .optional(),
    clipboard: z
      .string()
      .min(1, 'clipboard 不能为空字符串')
      .max(PLUGIN_LIMITS.clipboardLength, `clipboard 不能超过 ${PLUGIN_LIMITS.clipboardLength} 个字符`)
      .optional(),
    appendText: z
      .string()
      .min(1, 'appendText 不能为空字符串')
      .max(PLUGIN_LIMITS.appendTextLength, `appendText 不能超过 ${PLUGIN_LIMITS.appendTextLength} 个字符`)
      .refine((value) => value.trim().length > 0, 'appendText 不能只有空白字符')
      .optional(),
    newNote: pluginNewNoteSchema.optional(),
    error: z
      .string()
      .max(PLUGIN_LIMITS.errorLength, `error 不能超过 ${PLUGIN_LIMITS.errorLength} 个字符`)
      .optional()
  })
  .superRefine((value, ctx) => {
    if (!value.ok) {
      if (value.error === undefined || value.error.trim().length === 0) {
        ctx.addIssue({ code: 'custom', path: ['error'], message: 'ok 为 false 时必须提供非空的 error' })
      }
      if (value.newNote !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['newNote'], message: 'ok 为 false 时不能包含 newNote' })
      }
      if (value.appendText !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['appendText'], message: 'ok 为 false 时不能包含 appendText' })
      }
      if (value.clipboard !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['clipboard'], message: 'ok 为 false 时不能包含 clipboard' })
      }
    } else {
      if (value.error !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['error'], message: 'ok 为 true 时不能包含 error' })
      }
      if (value.newNote !== undefined && value.appendText !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['appendText'],
          message: 'newNote 与 appendText 不能同时使用'
        })
      }
    }
  })

export type PluginNewNote = z.infer<typeof pluginNewNoteSchema>
export type PluginCommandResponse = z.infer<typeof pluginResponseSchema>

/** 校验插件返回对象；失败时抛出安全说明的 Error。 */
export function parsePluginResponse(raw: unknown): PluginCommandResponse {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('插件返回数据无效：必须是单个 JSON 对象')
  }
  try {
    return pluginResponseSchema.parse(raw)
  } catch (error) {
    throw new Error(formatZodError('插件返回数据', error))
  }
}

// ---------------------------------------------------------------------------
// 文本 / 备注辅助
// ---------------------------------------------------------------------------

function textBlock(type: Block['type'], data: Block['data']): Block {
  return {
    id: newBlockId(),
    type,
    version: 1,
    data,
    sourceRefs: [],
    origin: 'user_edit'
  }
}

/**
 * 把纯文本 / markdown-lite 转为 Block 列表。只识别：
 * - `# `、`## `、`### ` 标题（1–3 级）
 * - 以 `- ` 开头的连续行组成一个无序列表块
 * - 其余连续非空行组成一个段落块（保留行内换行）
 *
 * 空行分隔块；其余 Markdown 语法（表格、代码块、图片等）按普通文本处理。
 * 生成的所有块 origin 均为 user_edit，sourceRefs 为空，version 为 1。
 */
export function pluginTextToBlocks(text: string): Block[] {
  const normalized = (typeof text === 'string' ? text : '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const blocks: Block[] = []
  let paragraph: string[] = []
  let listItems: string[] = []

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return
    const value = paragraph.join('\n').trim()
    paragraph = []
    if (value.length > 0) blocks.push(textBlock('paragraph', { text: value }))
  }
  const flushList = (): void => {
    if (listItems.length === 0) return
    const items = listItems
    listItems = []
    blocks.push(textBlock('list', { items, ordered: false }))
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.length === 0) {
      flushParagraph()
      flushList()
      continue
    }
    const heading = /^(#{1,3})\s+(.*?)(?:\s+#+)?\s*$/.exec(line)
    if (heading) {
      flushParagraph()
      flushList()
      const headingTextValue = heading[2].trim()
      if (headingTextValue.length > 0) {
        blocks.push(textBlock('heading', { text: headingTextValue, level: heading[1].length }))
      }
      continue
    }
    const bullet = /^-\s+(.+)$/.exec(line)
    if (bullet) {
      flushParagraph()
      const item = bullet[1].trim()
      if (item.length > 0) listItems.push(item)
      continue
    }
    flushList()
    paragraph.push(line)
  }
  flushParagraph()
  flushList()
  return blocks
}

/** 把一篇块数据压平成适合放进插件上下文或普通文本处理的纯文本。 */
export function blockText(block: Pick<Block, 'type' | 'data'>): string {
  const data = block.data ?? {}
  const parts: string[] = []
  const push = (value: unknown): void => {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0) parts.push(trimmed)
    }
  }
  switch (block.type) {
    case 'heading':
      push(data.text)
      break
    case 'paragraph':
    case 'quote':
    case 'callout':
    case 'code':
      push(data.title)
      push(data.text)
      push(data.caption)
      break
    case 'list': {
      const items = Array.isArray(data.items) ? data.items : []
      const lines = items
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter((item) => item.length > 0)
        .map((item, index) => (data.ordered ? `${index + 1}. ${item}` : `- ${item}`))
      if (lines.length > 0) parts.push(lines.join('\n'))
      break
    }
    case 'table': {
      const header = Array.isArray(data.header) ? data.header : []
      if (header.length > 0) parts.push(header.join(' | '))
      for (const row of data.rows ?? []) {
        if (Array.isArray(row) && row.length > 0) parts.push(row.join(' | '))
      }
      push(data.caption)
      break
    }
    case 'formula':
      push(data.latex)
      push(data.text)
      break
    case 'image':
      push(data.alt)
      push(data.caption)
      break
    case 'question': {
      push(data.title)
      push(data.stem)
      push(data.text)
      for (const option of data.options ?? []) push(option)
      if (typeof data.answer === 'string' && data.answer.trim().length > 0) {
        parts.push(`答案：${data.answer.trim()}`)
      }
      if (typeof data.analysis === 'string' && data.analysis.trim().length > 0) {
        parts.push(`解析：${data.analysis.trim()}`)
      }
      break
    }
    case 'divider':
      break
    default: {
      push(data.title)
      push(data.text)
      push(data.caption)
      push(data.alt)
      push(data.latex)
      for (const item of data.items ?? []) push(item)
      break
    }
  }
  return parts.join('\n')
}

export interface PluginNoteBuildOptions {
  /** 指定新笔记的 noteId；不传时生成新的 nt_ 前缀 ID。 */
  noteId?: string
  /** 指定创建时间（ISO 字符串）；不传时取当前时间。 */
  now?: string
}

/**
 * 把插件返回的 newNote 转成一份完整的新笔记包：
 * metadata 使用 emptyMetadata，tags 为 ["插件"]，status 为 needs_review，
 * types 为 ["detail_note"]；正文由 pluginTextToBlocks 生成。
 */
export function createPluginNotePackage(
  newNote: Pick<PluginNewNote, 'title' | 'text'>,
  options: PluginNoteBuildOptions = {}
): NotePackageData {
  const title =
    (typeof newNote.title === 'string' ? newNote.title.trim() : '').slice(0, PLUGIN_LIMITS.newNoteTitleLength) ||
    '未命名笔记'
  const noteId = options.noteId ?? newNoteId()
  const now = options.now ?? new Date().toISOString()
  const metadata = emptyMetadata()
  metadata.tags = ['插件']
  metadata.status = 'needs_review'
  metadata.types = ['detail_note']
  const manifest = createNoteManifest(noteId, title, metadata, now)
  const blocks = pluginTextToBlocks(typeof newNote.text === 'string' ? newNote.text : '')
  return {
    manifest,
    blocks,
    sources: [],
    relations: [],
    assets: {},
    snapshots: {}
  }
}
