/**
 * 公共社区插件系统核心测试。
 *
 * 所有临时文件都放在 os.tmpdir() 下并在每条用例后清理，不触碰应用 .data 目录。
 * 子进程使用真实 Node（process.execPath）运行临时插件脚本，验证 stdin/stdout
 * 协议、笔记写入与环境变量隔离。
 */
import type { SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PLUGIN_API_VERSION,
  PLUGIN_LIMITS,
  PLUGIN_MANIFEST_MAX_BYTES,
  blockText,
  createPluginNotePackage,
  parsePluginManifest,
  parsePluginResponse,
  pluginTextToBlocks
} from '../src/core/plugins'
import {
  createNoteManifest,
  emptyMetadata,
  type NotePackageData
} from '../src/core/types'
import {
  PluginManager,
  type PluginLibrary,
  type PluginSpawn
} from '../src/main/plugins'

// ---------------------------------------------------------------------------
// 通用测试辅助
// ---------------------------------------------------------------------------

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    // Windows may keep a just-exited child process's cwd/stdio handle briefly.
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
})

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'word-count',
    name: '字数统计',
    version: '1.0.0',
    description: '统计当前笔记的字数',
    author: 'zhixia',
    homepage: 'https://example.com/word-count',
    apiVersion: PLUGIN_API_VERSION,
    entry: 'index.js',
    commands: [{ id: 'count', title: '统计字数', description: '返回字数', needsNote: true }],
    ...overrides
  }
}

/** 只在 pluginDir 中创建 plugin.json 与 index.js，不写清单文件本身之外的任何东西。 */
function makePluginFixture(options: { manifest?: Record<string, unknown>; entry?: string } = {}): {
  root: string
  pluginDir: string
} {
  const root = makeTempDir('zhixia-plugin-fixture-')
  const pluginDir = join(root, 'word-count')
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify(baseManifest(options.manifest)), 'utf8')
  writeFileSync(join(pluginDir, 'index.js'), options.entry ?? '// fixture plugin\n', 'utf8')
  return { root, pluginDir }
}

/** 在 dataDir/plugins/<dirName> 写入一个插件；id 默认等于目录名，可用 manifest 覆盖。 */
function writePlugin(
  dataDir: string,
  dirName: string,
  options: { manifest?: Record<string, unknown>; entry?: string; entryName?: string } = {}
): string {
  const dir = join(dataDir, 'plugins', dirName)
  mkdirSync(dir, { recursive: true })
  const entryName = options.entryName ?? 'index.js'
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify(baseManifest({ id: dirName, ...options.manifest })),
    'utf8'
  )
  writeFileSync(join(dir, entryName), options.entry ?? '// plugin\n', 'utf8')
  return dir
}

/** 尝试创建符号链接；Windows 无权限/未开开发者模式时返回 false，相关断言跳过。 */
function trySymlink(target: string, linkPath: string, kind: 'file' | 'dir'): boolean {
  try {
    if (process.platform === 'win32') {
      symlinkSync(target, linkPath, kind === 'dir' ? 'junction' : 'file')
    } else {
      symlinkSync(target, linkPath)
    }
    return true
  } catch {
    return false
  }
}

function makeStoredNote(
  id: string,
  title: string,
  text: string,
  extras: { locked?: boolean } = {}
): NotePackageData {
  const manifest = createNoteManifest(
    id,
    title,
    { ...emptyMetadata(), locked: extras.locked === true },
    '2026-01-01T00:00:00.000Z'
  )
  return {
    manifest,
    blocks: pluginTextToBlocks(text),
    sources: [],
    relations: [],
    assets: {},
    snapshots: {}
  }
}

interface StubLibrary extends PluginLibrary {
  notes: Map<string, NotePackageData>
  saves: NotePackageData[]
}

function makeStubLibrary(options: { notes?: NotePackageData[]; failSave?: string } = {}): StubLibrary {
  const notes = new Map(
    (options.notes ?? []).map((pkg) => [pkg.manifest.noteId, structuredClone(pkg)])
  )
  const saves: NotePackageData[] = []
  return {
    notes,
    saves,
    async get(id: string) {
      const pkg = notes.get(id)
      if (!pkg) throw new Error('笔记文件不存在，可能已被移动或删除')
      return { pkg: structuredClone(pkg) }
    },
    async save(pkg: NotePackageData) {
      if (options.failSave !== undefined) return { ok: false, error: options.failSave }
      saves.push(structuredClone(pkg))
      const copy = structuredClone(pkg)
      notes.set(copy.manifest.noteId, copy)
      return { ok: true, pkg: copy }
    }
  }
}

/** 生成读取 stdin 单个 JSON 请求的 CJS 插件脚本。body 中可用 request 变量。 */
function pluginScript(body: string): string {
  return [
    'const chunks = []',
    "process.stdin.on('data', (chunk) => chunks.push(chunk))",
    "process.stdin.on('end', () => {",
    "  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'))",
    body,
    '})',
    ''
  ].join('\n')
}

const NO_NOTE_MANIFEST = { commands: [{ id: 'count', title: '统计字数' }] }

interface RunScenario {
  manager: PluginManager
  library: StubLibrary
  dataDir: string
  pluginDir: string
  pluginId: string
}

/** 创建带 word-count 插件的 manager（已执行 list），供 run() 用例使用。 */
async function setupRunScenario(options: {
  entry: string
  manifest?: Record<string, unknown>
  notes?: NotePackageData[]
  failSave?: string
  timeoutMs?: number
  stdoutLimitBytes?: number
}): Promise<RunScenario> {
  const dataDir = makeTempDir('zhixia-plugin-data-')
  writePlugin(dataDir, 'word-count', { entry: options.entry, manifest: options.manifest })
  const library = makeStubLibrary({ notes: options.notes, failSave: options.failSave })
  const manager = new PluginManager({
    dataDir,
    library,
    timeoutMs: options.timeoutMs,
    stdoutLimitBytes: options.stdoutLimitBytes
  })
  const listed = await manager.list()
  const plugin = listed.plugins.find((item) => item.id === 'word-count')
  if (!plugin) throw new Error(`测试夹具无效：${listed.warnings.join('；')}`)
  return { manager, library, dataDir, pluginDir: plugin.dir, pluginId: plugin.id }
}

// ---------------------------------------------------------------------------
// 清单校验
// ---------------------------------------------------------------------------

describe('parsePluginManifest', () => {
  it('解析合法清单并返回只含公开字段的结果', () => {
    const { pluginDir } = makePluginFixture()
    const raw = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')) as Record<string, unknown>
    raw.name = '  字数统计  '
    raw.commands = [
      { id: 'count', title: '  统计字数  ', description: '返回字数', needsNote: true },
      { id: 'plain', title: '普通命令' }
    ]
    const manifest = parsePluginManifest(raw, pluginDir)
    expect(manifest).toEqual({
      id: 'word-count',
      name: '字数统计',
      version: '1.0.0',
      description: '统计当前笔记的字数',
      author: 'zhixia',
      homepage: 'https://example.com/word-count',
      apiVersion: '1',
      entry: 'index.js',
      commands: [
        { id: 'count', title: '统计字数', description: '返回字数', needsNote: true },
        { id: 'plain', title: '普通命令' }
      ]
    })
    expect(Object.keys(manifest.commands[1]).sort()).toEqual(['id', 'title'])
  })

  it.each(['ab', 'UPPER-CASE', '-leading', 'bad id', '中文插件', 'a'.repeat(65)])(
    '拒绝非法插件 id：%j',
    (id) => {
      const { pluginDir } = makePluginFixture()
      expect(() => parsePluginManifest(baseManifest({ id }), pluginDir)).toThrow(/插件 id/)
    }
  )

  it('拒绝不支持的 apiVersion、未知字段与重复命令 id', () => {
    const { pluginDir } = makePluginFixture()
    expect(() => parsePluginManifest(baseManifest({ apiVersion: '2' }), pluginDir)).toThrow(/apiVersion/)
    expect(() => parsePluginManifest(baseManifest(), pluginDir)).not.toThrow()
    expect(() => parsePluginManifest({ ...baseManifest(), extra: true }, pluginDir)).toThrow(
      /Unrecognized key/
    )
    const duplicate = baseManifest({
      commands: [
        { id: 'count', title: '统计字数' },
        { id: 'count', title: '再次统计' }
      ]
    })
    expect(() => parsePluginManifest(duplicate, pluginDir)).toThrow(/命令 id 重复/)
  })

  it('拒绝非法命令声明与非法元数据', () => {
    const { pluginDir } = makePluginFixture()
    expect(() => parsePluginManifest(baseManifest({ commands: [] }), pluginDir)).toThrow(/至少需要声明一个命令/)
    expect(() =>
      parsePluginManifest(baseManifest({ commands: [{ id: 'Bad_ID', title: '统计' }] }), pluginDir)
    ).toThrow(/命令 id/)
    expect(() =>
      parsePluginManifest(baseManifest({ commands: [{ id: 'count', title: '   ' }] }), pluginDir)
    ).toThrow(/命令 title/)
    expect(() =>
      parsePluginManifest(baseManifest({ commands: [{ id: 'count', title: '统计', extra: 1 }] }), pluginDir)
    ).toThrow(/Unrecognized key/)
    expect(() => parsePluginManifest(baseManifest({ version: 'v1' }), pluginDir)).toThrow(/version/)
    expect(() => parsePluginManifest(baseManifest({ homepage: 'javascript:alert(1)' }), pluginDir)).toThrow(
      /homepage/
    )
    expect(() => parsePluginManifest(baseManifest({ homepage: '' }), pluginDir)).not.toThrow()
    expect(() => parsePluginManifest(null, pluginDir)).toThrow(/必须是 JSON 对象/)
    expect(() => parsePluginManifest([], pluginDir)).toThrow(/必须是 JSON 对象/)
  })

  it.each([
    '/etc/passwd.js',
    'C:/Windows/evil.js',
    'C:\\evil.js',
    '../outside.js',
    'lib/../../outside.js',
    'lib\\evil.js',
    './index.js',
    'lib//index.js',
    'lib/./index.js',
    'index.ts',
    'CON.js',
    ''
  ])('拒绝危险或非法的 entry 路径：%j', (entry) => {
    const { pluginDir } = makePluginFixture()
    expect(() => parsePluginManifest(baseManifest({ entry }), pluginDir)).toThrow(/entry/)
  })

  it('拒绝不存在、目录类型或被符号链接穿过的 entry', () => {
    const { root, pluginDir } = makePluginFixture()
    writeFileSync(join(root, 'outside.js'), '// outside\n', 'utf8')
    mkdirSync(join(pluginDir, 'fake.js'))

    expect(() => parsePluginManifest(baseManifest({ entry: 'missing.js' }), pluginDir)).toThrow(/不存在/)
    expect(() => parsePluginManifest(baseManifest({ entry: 'fake.js' }), pluginDir)).toThrow(/普通文件/)

    const fileLink = join(pluginDir, 'linked.js')
    if (trySymlink(join(root, 'outside.js'), fileLink, 'file')) {
      expect(() => parsePluginManifest(baseManifest({ entry: 'linked.js' }), pluginDir)).toThrow(/符号链接/)
    }

    const outsideDir = makeTempDir('zhixia-plugin-outside-')
    writeFileSync(join(outsideDir, 'evil.js'), '// evil\n', 'utf8')
    const dirLink = join(pluginDir, 'linked-dir')
    if (trySymlink(outsideDir, dirLink, 'dir')) {
      expect(() =>
        parsePluginManifest(baseManifest({ entry: 'linked-dir/evil.js' }), pluginDir)
      ).toThrow(/符号链接/)
    }
  })

  it('拒绝超过大小上限的清单且错误信息不回显原内容', () => {
    const { pluginDir } = makePluginFixture()
    const huge = baseManifest({ description: 'x'.repeat(PLUGIN_MANIFEST_MAX_BYTES + 100) })
    let message = ''
    try {
      parsePluginManifest(huge, pluginDir)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toMatch(/大小超过/)
    expect(message.length).toBeLessThan(200)
    expect(message).not.toContain('xxxxxxxxxx')
  })

  it('接受子目录中的 entry，并拒绝声称合法但实际缺失的父目录', () => {
    const { pluginDir } = makePluginFixture()
    mkdirSync(join(pluginDir, 'lib'))
    writeFileSync(join(pluginDir, 'lib', 'main.mjs'), '// nested\n', 'utf8')
    expect(parsePluginManifest(baseManifest({ entry: 'lib/main.mjs' }), pluginDir).entry).toBe('lib/main.mjs')
    expect(() => parsePluginManifest(baseManifest({ entry: 'lib/none.js' }), pluginDir)).toThrow(/不存在/)
  })
})

// ---------------------------------------------------------------------------
// 文本分块 / 笔记构造 / 块压平
// ---------------------------------------------------------------------------

describe('pluginTextToBlocks', () => {
  it('把标题、段落、无序列表转换为合法 Block', () => {
    const blocks = pluginTextToBlocks(
      [
        '# 一级标题',
        '第一段第一行',
        '第一段第二行',
        '',
        '## 二级标题',
        '### 三级标题',
        '',
        '- 条目一',
        '- 条目二',
        '',
        '普通段落'
      ].join('\n')
    )
    expect(blocks.map((block) => block.type)).toEqual([
      'heading',
      'paragraph',
      'heading',
      'heading',
      'list',
      'paragraph'
    ])
    expect(blocks[0]).toMatchObject({ type: 'heading', data: { text: '一级标题', level: 1 } })
    expect(blocks[1]).toMatchObject({
      type: 'paragraph',
      data: { text: '第一段第一行\n第一段第二行' }
    })
    expect(blocks[2]).toMatchObject({ type: 'heading', data: { text: '二级标题', level: 2 } })
    expect(blocks[3]).toMatchObject({ type: 'heading', data: { text: '三级标题', level: 3 } })
    expect(blocks[4]).toMatchObject({
      type: 'list',
      data: { items: ['条目一', '条目二'], ordered: false }
    })
    expect(blocks[5]).toMatchObject({ type: 'paragraph', data: { text: '普通段落' } })

    for (const block of blocks) {
      expect(block.id).toMatch(/^bk_/)
      expect(block.version).toBe(1)
      expect(block.origin).toBe('user_edit')
      expect(block.sourceRefs).toEqual([])
    }
    expect(new Set(blocks.map((block) => block.id)).size).toBe(blocks.length)
  })

  it('统一 CRLF，跳过空白内容，不把四级标题或普通连字符当成标题/列表', () => {
    expect(pluginTextToBlocks('')).toEqual([])
    expect(pluginTextToBlocks('  \n\n\t\n')).toEqual([])

    const blocks = pluginTextToBlocks('第一行\r\n第二行\r\n\r\n- 项目\r\n')
    expect(blocks.map((block) => block.type)).toEqual(['paragraph', 'list'])
    expect(blocks[0].data).toMatchObject({ text: '第一行\n第二行' })
    expect(blocks[1].data).toMatchObject({ items: ['项目'], ordered: false })

    expect(pluginTextToBlocks('#### 四级标题')).toMatchObject([
      { type: 'paragraph', data: { text: '#### 四级标题' } }
    ])
    expect(pluginTextToBlocks('---')).toMatchObject([
      { type: 'paragraph', data: { text: '---' } }
    ])
    expect(pluginTextToBlocks('# C#')).toMatchObject([
      { type: 'heading', data: { text: 'C#', level: 1 } }
    ])
    expect(pluginTextToBlocks('# 标题 ##')).toMatchObject([
      { type: 'heading', data: { text: '标题', level: 1 } }
    ])
  })
})

describe('createPluginNotePackage', () => {
  it('构造带插件标签、待复核状态与 detail_note 类型的新笔记包', () => {
    const pkg = createPluginNotePackage(
      { title: '新笔记', text: '# 标题\n正文\n\n- 甲\n- 乙' },
      { noteId: 'nt_plugin_fixed', now: '2026-01-01T00:00:00.000Z' }
    )
    expect(pkg.manifest.noteId).toBe('nt_plugin_fixed')
    expect(pkg.manifest.title).toBe('新笔记')
    expect(pkg.manifest.metadata.tags).toContain('插件')
    expect(pkg.manifest.metadata.status).toBe('needs_review')
    expect(pkg.manifest.metadata.types).toEqual(['detail_note'])
    expect(pkg.blocks.map((block) => block.type)).toEqual(['heading', 'paragraph', 'list'])
    expect(pkg.sources).toEqual([])
    expect(pkg.relations).toEqual([])
    expect(pkg.assets).toEqual({})
    expect(pkg.snapshots).toEqual({})
    for (const block of pkg.blocks) {
      expect(block.origin).toBe('user_edit')
      expect(block.version).toBe(1)
      expect(block.sourceRefs).toEqual([])
    }
    expect(pluginTextToBlocks('正文')[0].origin).toBe('user_edit')
  })

  it('默认生成新的笔记 id', () => {
    const first = createPluginNotePackage({ title: 'A', text: '内容' })
    const second = createPluginNotePackage({ title: 'B', text: '内容' })
    expect(first.manifest.noteId).toMatch(/^nt_/)
    expect(second.manifest.noteId).toMatch(/^nt_/)
    expect(first.manifest.noteId).not.toBe(second.manifest.noteId)
  })
})

describe('blockText', () => {
  it('压平常见块类型', () => {
    expect(blockText({ type: 'paragraph', data: { text: '  正文  ' } })).toBe('正文')
    expect(blockText({ type: 'heading', data: { text: '标题', level: 2 } })).toBe('标题')
    expect(blockText({ type: 'list', data: { items: ['甲', '乙'], ordered: true } })).toBe(
      '1. 甲\n2. 乙'
    )
    expect(blockText({ type: 'list', data: { items: ['甲', '乙'], ordered: false } })).toBe(
      '- 甲\n- 乙'
    )
    expect(blockText({ type: 'table', data: { header: ['A', 'B'], rows: [['1', '2']] } })).toBe(
      'A | B\n1 | 2'
    )
    expect(blockText({ type: 'divider', data: {} })).toBe('')
  })
})

// ---------------------------------------------------------------------------
// 命令返回协议
// ---------------------------------------------------------------------------

describe('parsePluginResponse', () => {
  it('接受文档约定的成功与失败形状', () => {
    expect(parsePluginResponse({ ok: true })).toEqual({ ok: true })
    expect(
      parsePluginResponse({ ok: true, message: '完成', output: '结果', clipboard: '复制' })
    ).toEqual({ ok: true, message: '完成', output: '结果', clipboard: '复制' })
    expect(parsePluginResponse({ ok: true, newNote: { title: 'T', text: '正文' } })).toEqual({
      ok: true,
      newNote: { title: 'T', text: '正文' }
    })
    expect(parsePluginResponse({ ok: true, appendText: '追加' })).toEqual({
      ok: true,
      appendText: '追加'
    })
    expect(parsePluginResponse({ ok: false, error: '处理失败' })).toEqual({
      ok: false,
      error: '处理失败'
    })
    expect(
      parsePluginResponse({ ok: false, error: '处理失败', message: '说明', output: '日志' })
    ).toEqual({ ok: false, error: '处理失败', message: '说明', output: '日志' })
  })

  it.each([
    ['未知字段', { ok: true, extra: 1 }, /Unrecognized key/],
    ['非对象 null', null, /必须是单个 JSON 对象/],
    ['数组', [], /必须是单个 JSON 对象/],
    ['非布尔 ok', { ok: 'yes' }, /ok/],
    ['成功却带 error', { ok: true, error: '错误' }, /ok 为 true 时不能包含 error/],
    ['失败缺少 error', { ok: false }, /必须提供非空的 error/],
    ['失败 error 为空白', { ok: false, error: '   ' }, /必须提供非空的 error/],
    ['失败却带 newNote', { ok: false, error: 'x', newNote: { title: 'T', text: 'B' } }, /不能包含 newNote/],
    ['失败却带 appendText', { ok: false, error: 'x', appendText: 'A' }, /不能包含 appendText/],
    ['失败却带 clipboard', { ok: false, error: 'x', clipboard: 'C' }, /不能包含 clipboard/],
    [
      'newNote 与 appendText 同时存在',
      { ok: true, newNote: { title: 'T', text: 'B' }, appendText: 'A' },
      /不能同时使用/
    ],
    ['空 clipboard', { ok: true, clipboard: '' }, /clipboard/],
    ['newNote 含未知字段', { ok: true, newNote: { title: 'T', text: 'B', x: 1 } }, /Unrecognized key/],
    ['newNote.title 为空白', { ok: true, newNote: { title: '  ', text: 'B' } }, /newNote\.title/],
    ['newNote.text 为空白', { ok: true, newNote: { title: 'T', text: '  ' } }, /newNote\.text/],
    ['appendText 为空白', { ok: true, appendText: '  ' }, /appendText/]
  ])('拒绝非法返回：%s', (_label, raw, pattern) => {
    expect(() => parsePluginResponse(raw)).toThrow(/插件返回数据无效/)
    expect(() => parsePluginResponse(raw)).toThrow(pattern)
  })

  it('执行长度上限：达到上限可接受，超过即拒绝', () => {
    expect(() => parsePluginResponse({ ok: true, output: 'x'.repeat(PLUGIN_LIMITS.outputLength) })).not.toThrow()
    expect(() =>
      parsePluginResponse({ ok: true, output: 'x'.repeat(PLUGIN_LIMITS.outputLength + 1) })
    ).toThrow(/output/)

    expect(() => parsePluginResponse({ ok: true, clipboard: 'c'.repeat(PLUGIN_LIMITS.clipboardLength) })).not.toThrow()
    expect(() =>
      parsePluginResponse({ ok: true, clipboard: 'c'.repeat(PLUGIN_LIMITS.clipboardLength + 1) })
    ).toThrow(/clipboard/)

    expect(() =>
      parsePluginResponse({
        ok: true,
        newNote: { title: 'T', text: 'x'.repeat(PLUGIN_LIMITS.newNoteTextLength) }
      })
    ).not.toThrow()
    expect(() =>
      parsePluginResponse({
        ok: true,
        newNote: { title: 'T', text: 'x'.repeat(PLUGIN_LIMITS.newNoteTextLength + 1) }
      })
    ).toThrow(/newNote\.text/)

    expect(() => parsePluginResponse({ ok: true, appendText: 'a'.repeat(PLUGIN_LIMITS.appendTextLength) })).not.toThrow()
    expect(() =>
      parsePluginResponse({ ok: true, appendText: 'a'.repeat(PLUGIN_LIMITS.appendTextLength + 1) })
    ).toThrow(/appendText/)
  })

  it('超长内容不会回显进错误信息', () => {
    let message = ''
    try {
      parsePluginResponse({ ok: true, output: 'z'.repeat(PLUGIN_LIMITS.outputLength + 100) })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message.length).toBeLessThan(700)
    expect(message).not.toContain('zzzzzzzzzz')
  })
})

// ---------------------------------------------------------------------------
// PluginManager.list / installExample
// ---------------------------------------------------------------------------

describe('PluginManager.list', () => {
  it('没有插件时创建插件目录并返回空列表', async () => {
    const dataDir = makeTempDir('zhixia-plugin-data-')
    const manager = new PluginManager({ dataDir, library: makeStubLibrary() })
    const result = await manager.list()
    expect(result.ok).toBe(true)
    expect(result.pluginDir).toBe(join(dataDir, 'plugins'))
    expect(result.plugins).toEqual([])
    expect(result.warnings).toEqual([])
    expect(result.error).toBeUndefined()
    expect(existsSync(result.pluginDir)).toBe(true)
    expect(manager.pluginDir).toBe(join(dataDir, 'plugins'))
  })

  it('按名称排序返回有效插件，list 不执行插件代码', async () => {
    const dataDir = makeTempDir('zhixia-plugin-data-')
    const markerEntry =
      "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ran.txt'), 'ran')"
    const betaDir = writePlugin(dataDir, 'zzz-folder', {
      manifest: { id: 'alpha-plugin', name: 'Beta 插件' },
      entry: markerEntry
    })
    const alphaDir = writePlugin(dataDir, 'aaa-folder', {
      manifest: { id: 'beta-plugin', name: 'Alpha 插件', commands: [{ id: 'run', title: '运行' }] },
      entry: markerEntry
    })

    const result = await new PluginManager({ dataDir, library: makeStubLibrary() }).list()
    expect(result.ok).toBe(true)
    expect(result.warnings).toEqual([])
    expect(result.plugins.map((plugin) => plugin.id)).toEqual(['beta-plugin', 'alpha-plugin'])
    expect(result.plugins.map((plugin) => plugin.name)).toEqual(['Alpha 插件', 'Beta 插件'])

    const alpha = result.plugins[0]
    expect(alpha).toMatchObject({
      id: 'beta-plugin',
      name: 'Alpha 插件',
      version: '1.0.0',
      apiVersion: '1',
      entry: 'index.js',
      dir: realpathSync(alphaDir),
      commands: [{ id: 'run', title: '运行' }]
    })
    expect(alpha.commands[0].needsNote).toBeUndefined()
    expect(result.plugins[1].dir).toBe(realpathSync(betaDir))
    expect(result.plugins[1].commands).toEqual([
      { id: 'count', title: '统计字数', description: '返回字数', needsNote: true }
    ])

    expect(existsSync(join(alphaDir, 'ran.txt'))).toBe(false)
    expect(existsSync(join(betaDir, 'ran.txt'))).toBe(false)
  })

  it('无效插件进入 warnings 且不加载，不影响其他有效插件', async () => {
    const dataDir = makeTempDir('zhixia-plugin-data-')
    const pluginsRoot = join(dataDir, 'plugins')
    writePlugin(dataDir, 'good-plugin', { manifest: { id: 'good-plugin', name: 'AAA' } })

    mkdirSync(join(pluginsRoot, 'no-manifest'), { recursive: true })

    mkdirSync(join(pluginsRoot, 'bad-json'), { recursive: true })
    writeFileSync(join(pluginsRoot, 'bad-json', 'plugin.json'), '{not json', 'utf8')

    mkdirSync(join(pluginsRoot, 'bad-manifest'), { recursive: true })
    writeFileSync(
      join(pluginsRoot, 'bad-manifest', 'plugin.json'),
      JSON.stringify(baseManifest({ id: 'bad-manifest', apiVersion: '99' })),
      'utf8'
    )
    writeFileSync(join(pluginsRoot, 'bad-manifest', 'index.js'), '// x\n', 'utf8')

    mkdirSync(join(pluginsRoot, 'huge-manifest'), { recursive: true })
    writeFileSync(
      join(pluginsRoot, 'huge-manifest', 'plugin.json'),
      `{"pad":"${'x'.repeat(PLUGIN_MANIFEST_MAX_BYTES + 100)}"}`,
      'utf8'
    )
    writeFileSync(join(pluginsRoot, 'huge-manifest', 'index.js'), '// x\n', 'utf8')

    writePlugin(dataDir, 'dup-one', {
      manifest: { id: 'same-plugin', name: 'BBB' },
      entry: "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ran.txt'), 'ran')"
    })
    writePlugin(dataDir, 'dup-two', { manifest: { id: 'same-plugin', name: 'BBB' } })

    mkdirSync(join(pluginsRoot, 'missing-entry'), { recursive: true })
    writeFileSync(
      join(pluginsRoot, 'missing-entry', 'plugin.json'),
      JSON.stringify(baseManifest({ id: 'missing-entry', entry: 'missing.js' })),
      'utf8'
    )

    const linkedOk = trySymlink(
      join(pluginsRoot, 'good-plugin'),
      join(pluginsRoot, 'linked-plugin'),
      'dir'
    )

    const result = await new PluginManager({ dataDir, library: makeStubLibrary() }).list()
    expect(result.ok).toBe(true)
    expect(result.plugins.map((plugin) => plugin.id)).toEqual(['good-plugin', 'same-plugin'])
    expect(result.plugins[0].dir).toBe(realpathSync(join(pluginsRoot, 'good-plugin')))

    const hasWarning = (fragment: string): boolean =>
      result.warnings.some((warning) => warning.includes(fragment))
    expect(hasWarning('"no-manifest"')).toBe(true)
    expect(hasWarning('"bad-json"')).toBe(true)
    expect(hasWarning('"bad-manifest"')).toBe(true)
    expect(hasWarning('"huge-manifest"')).toBe(true)
    expect(hasWarning('"dup-two"')).toBe(true)
    expect(hasWarning('"missing-entry"')).toBe(true)
    expect(result.warnings.some((warning) => warning.includes('dup-two') && warning.includes('重复'))).toBe(true)
    expect(result.warnings.some((warning) => warning.includes('huge-manifest') && warning.includes('64KB'))).toBe(true)
    expect(hasWarning('"linked-plugin"')).toBe(linkedOk)
    expect(result.warnings).toHaveLength(linkedOk ? 7 : 6)
    expect(existsSync(join(pluginsRoot, 'dup-one', 'ran.txt'))).toBe(false)
    expect(existsSync(join(pluginsRoot, 'good-plugin', 'ran.txt'))).toBe(false)
  })
})

describe('PluginManager.installExample', () => {
  function setupExamples(): { examplesDir: string; dataDir: string } {
    const examplesDir = makeTempDir('zhixia-plugin-examples-')
    const exampleDir = join(examplesDir, 'word-count')
    mkdirSync(exampleDir, { recursive: true })
    writeFileSync(join(exampleDir, 'plugin.json'), JSON.stringify(baseManifest()), 'utf8')
    writeFileSync(join(exampleDir, 'index.js'), '// example plugin\n', 'utf8')
    return { examplesDir, dataDir: makeTempDir('zhixia-plugin-data-') }
  }

  it('把示例插件复制到插件目录，已存在时不覆盖', async () => {
    const { examplesDir, dataDir } = setupExamples()
    const manager = new PluginManager({ dataDir, library: makeStubLibrary(), examplesDir })
    const first = await manager.installExample()
    expect(first.ok).toBe(true)
    expect(first.installed).toBe(true)
    expect(first.pluginId).toBe('word-count')
    expect(first.pluginDir).toBe(join(dataDir, 'plugins'))
    const targetEntry = join(dataDir, 'plugins', 'word-count', 'index.js')
    expect(readFileSync(targetEntry, 'utf8')).toBe('// example plugin\n')

    const listed = await manager.list()
    expect(listed.plugins.map((plugin) => plugin.id)).toEqual(['word-count'])
    expect(listed.warnings).toEqual([])

    writeFileSync(targetEntry, '// customized by user\n', 'utf8')
    const second = await manager.installExample()
    expect(second.ok).toBe(true)
    expect(second.installed).toBe(false)
    expect(readFileSync(targetEntry, 'utf8')).toBe('// customized by user\n')
  })

  it('未配置或缺少示例目录时返回清晰错误', async () => {
    const dataDir = makeTempDir('zhixia-plugin-data-')
    const withoutExamples = await new PluginManager({ dataDir, library: makeStubLibrary() }).installExample()
    expect(withoutExamples.ok).toBe(false)
    expect(withoutExamples.installed).toBe(false)
    expect(withoutExamples.error).toContain('示例插件目录')

    const emptyExamples = makeTempDir('zhixia-plugin-examples-')
    const missing = await new PluginManager({
      dataDir,
      library: makeStubLibrary(),
      examplesDir: emptyExamples
    }).installExample()
    expect(missing.ok).toBe(false)
    expect(missing.installed).toBe(false)
    expect(missing.error).toContain('示例插件不可用')
    expect(existsSync(join(dataDir, 'plugins', 'word-count'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// PluginManager.run：真实子进程 + 桩 library
// ---------------------------------------------------------------------------

describe('PluginManager.run', () => {
  it('通过真实 Node 子进程运行命令，校验 stdin 请求与笔记上下文', async () => {
    const entry = pluginScript(`
      const note = request.context.note
      process.stdout.write(JSON.stringify({
        ok: true,
        message: '统计完成',
        output: JSON.stringify({
          apiVersion: request.apiVersion,
          action: request.action,
          commandId: request.commandId,
          title: note.title,
          text: note.text,
          summary: note.summary,
          hasMetadata: typeof note.metadata === 'object' && note.metadata !== null,
          blockTypes: note.blocks.map((block) => block.type),
          firstBlockText: note.blocks[0].text,
          firstBlockId: note.blocks[0].id
        }),
        clipboard: '已复制'
      }))
    `)
    const note = makeStoredNote('nt_note_1', '测试笔记', '# 标题\n你好世界')
    const scenario = await setupRunScenario({ entry, notes: [note] })

    const result = await scenario.manager.run(scenario.pluginId, 'count', 'nt_note_1')
    expect(result.ok).toBe(true)
    expect(result.pluginId).toBe('word-count')
    expect(result.commandId).toBe('count')
    expect(result.message).toBe('统计完成')
    expect(result.clipboard).toBe('已复制')
    expect(result.createdNoteId).toBeUndefined()
    expect(result.appended).toBeUndefined()
    expect(result.error).toBeUndefined()
    expect(scenario.library.saves).toEqual([])

    const output = JSON.parse(result.output ?? '{}') as Record<string, unknown>
    expect(output).toEqual({
      apiVersion: '1',
      action: 'command',
      commandId: 'count',
      title: '测试笔记',
      text: '标题\n\n你好世界',
      summary: '',
      hasMetadata: true,
      blockTypes: ['heading', 'paragraph'],
      firstBlockText: '标题',
      firstBlockId: note.blocks[0].id
    })
  })

  it('宿主环境变量不会传给插件子进程，且设置 ELECTRON_RUN_AS_NODE 与插件 cwd', async () => {
    const entry = pluginScript(`
      process.stdout.write(JSON.stringify({
        ok: true,
        output: JSON.stringify({
          cwd: process.cwd(),
          hasSecret: Object.prototype.hasOwnProperty.call(process.env, 'ZHIXIA_PLUGIN_TEST_SECRET'),
          secretValue: process.env.ZHIXIA_PLUGIN_TEST_SECRET ?? null,
          electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null
        })
      }))
    `)
    const previous = process.env.ZHIXIA_PLUGIN_TEST_SECRET
    process.env.ZHIXIA_PLUGIN_TEST_SECRET = 'sentinel-should-not-leak'
    try {
      const scenario = await setupRunScenario({ entry, manifest: NO_NOTE_MANIFEST })
      const result = await scenario.manager.run(scenario.pluginId, 'count')
      expect(result.ok).toBe(true)
      const output = JSON.parse(result.output ?? '{}') as Record<string, unknown>
      expect(output.hasSecret).toBe(false)
      expect(output.secretValue).toBeNull()
      expect(output.electronRunAsNode).toBe('1')
      expect(realpathSync(output.cwd as string).toLowerCase()).toBe(
        realpathSync(scenario.pluginDir).toLowerCase()
      )
      expect(JSON.stringify(result)).not.toContain('sentinel-should-not-leak')
    } finally {
      if (previous === undefined) delete process.env.ZHIXIA_PLUGIN_TEST_SECRET
      else process.env.ZHIXIA_PLUGIN_TEST_SECRET = previous
    }
  })

  it('needsNote 命令缺少 noteId 时拒绝执行且不启动子进程', async () => {
    const entry =
      "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ran.txt'), 'ran')"
    const scenario = await setupRunScenario({ entry })
    const result = await scenario.manager.run(scenario.pluginId, 'count')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('需要笔记上下文')
    expect(existsSync(join(scenario.pluginDir, 'ran.txt'))).toBe(false)
  })

  it('拒绝未知插件、未知命令与非法 id，不启动子进程', async () => {
    const entry =
      "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ran.txt'), 'ran')"
    const scenario = await setupRunScenario({ entry, manifest: NO_NOTE_MANIFEST })
    const unknownCommand = await scenario.manager.run(scenario.pluginId, 'missing')
    expect(unknownCommand.ok).toBe(false)
    expect(unknownCommand.error).toContain('未提供该命令')

    const unknownPlugin = await scenario.manager.run('no-such-plugin', 'count')
    expect(unknownPlugin.ok).toBe(false)
    expect(unknownPlugin.error).toContain('插件不存在')

    const badPluginId = await scenario.manager.run('../evil', 'count')
    expect(badPluginId.ok).toBe(false)
    expect(badPluginId.error).toContain('插件 id 无效')

    const badCommandId = await scenario.manager.run(scenario.pluginId, 'Bad_ID')
    expect(badCommandId.ok).toBe(false)
    expect(badCommandId.error).toContain('命令 id 无效')

    expect(existsSync(join(scenario.pluginDir, 'ran.txt'))).toBe(false)
  })

  it('读取笔记失败时返回清晰错误且不启动子进程', async () => {
    const entry =
      "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ran.txt'), 'ran')"
    const scenario = await setupRunScenario({ entry, notes: [] })
    const result = await scenario.manager.run(scenario.pluginId, 'count', 'missing-note')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('无法读取笔记')
    expect(result.error).toContain('笔记文件不存在')
    expect(existsSync(join(scenario.pluginDir, 'ran.txt'))).toBe(false)
  })

  it('未先调用 list 时 run 会按需扫描加载插件', async () => {
    const dataDir = makeTempDir('zhixia-plugin-data-')
    writePlugin(dataDir, 'word-count', {
      manifest: NO_NOTE_MANIFEST,
      entry: 'process.stdout.write(\'{"ok":true,"output":"hi"}\')'
    })
    const manager = new PluginManager({ dataDir, library: makeStubLibrary() })
    const result = await manager.run('word-count', 'count')
    expect(result.ok).toBe(true)
    expect(result.output).toBe('hi')
  })

  it('插件返回 ok:false 时原样透传 message/output/error，不执行副作用、不带 clipboard', async () => {
    const entry = pluginScript(`
      process.stderr.write('SECRET_STDERR_MARKER')
      process.stdout.write(JSON.stringify({
        ok: false,
        error: '插件内部处理失败',
        message: '无法处理',
        output: '调试信息'
      }))
    `)
    const scenario = await setupRunScenario({ entry, manifest: NO_NOTE_MANIFEST })
    const result = await scenario.manager.run(scenario.pluginId, 'count')
    expect(result.ok).toBe(false)
    expect(result.error).toBe('插件内部处理失败')
    expect(result.message).toBe('无法处理')
    expect(result.output).toBe('调试信息')
    expect(result.clipboard).toBeUndefined()
    expect(result.createdNoteId).toBeUndefined()
    expect(result.appended).toBeUndefined()
    expect(scenario.library.saves).toEqual([])
    expect(JSON.stringify(result)).not.toContain('SECRET_STDERR_MARKER')
  })

  it('插件输出非 JSON、多段 JSON 或非对象时返回安全错误，且不回显 stderr', async () => {
    const nonJson = await setupRunScenario({
      entry: "process.stderr.write('SECRET_STDERR_MARKER'); process.stdout.write('not json')",
      manifest: NO_NOTE_MANIFEST
    })
    const nonJsonResult = await nonJson.manager.run(nonJson.pluginId, 'count')
    expect(nonJsonResult.ok).toBe(false)
    expect(nonJsonResult.error).toContain('不是有效的 JSON')
    expect(JSON.stringify(nonJsonResult)).not.toContain('SECRET_STDERR_MARKER')

    const twoValues = await setupRunScenario({
      entry: 'process.stdout.write(\'{"ok":true,"output":"a"}{"ok":true}\')',
      manifest: NO_NOTE_MANIFEST
    })
    const twoValuesResult = await twoValues.manager.run(twoValues.pluginId, 'count')
    expect(twoValuesResult.ok).toBe(false)
    expect(twoValuesResult.error).toContain('不是有效的 JSON')

    const arrayResponse = await setupRunScenario({
      entry: 'process.stdout.write(\'[{"ok":true}]\')',
      manifest: NO_NOTE_MANIFEST
    })
    const arrayResult = await arrayResponse.manager.run(arrayResponse.pluginId, 'count')
    expect(arrayResult.ok).toBe(false)
    expect(arrayResult.error).toContain('必须是单个 JSON 对象')

    const unknownKeyResponse = await setupRunScenario({
      entry: pluginScript(`
        process.stdout.write(JSON.stringify({ ok: true, output: 'ok', extra: 'nope' }))
      `),
      manifest: NO_NOTE_MANIFEST
    })
    const unknownKeyResult = await unknownKeyResponse.manager.run(unknownKeyResponse.pluginId, 'count')
    expect(unknownKeyResult.ok).toBe(false)
    expect(unknownKeyResult.error).toContain('插件返回数据无效')
    expect(unknownKeyResult.error).not.toContain('nope')
    expect(unknownKeyResponse.library.saves).toEqual([])
  })

  it('插件进程非零退出时返回退出码并丢弃 stderr 内容', async () => {
    const scenario = await setupRunScenario({
      entry: "process.stderr.write('SECRET_STDERR_MARKER'); process.exit(3)",
      manifest: NO_NOTE_MANIFEST
    })
    const result = await scenario.manager.run(scenario.pluginId, 'count')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('退出码 3')
    expect(JSON.stringify(result)).not.toContain('SECRET_STDERR_MARKER')
  })

  it('appendText：向当前笔记末尾追加一个 user_edit 段落块并保存', async () => {
    const entry = pluginScript(`
      process.stdout.write(JSON.stringify({
        ok: true,
        message: '已追加',
        clipboard: '应保留',
        appendText: '追加的段落'
      }))
    `)
    const note = makeStoredNote('nt_append_1', '追加测试', '原有内容')
    const scenario = await setupRunScenario({ entry, notes: [note] })
    const result = await scenario.manager.run(scenario.pluginId, 'count', 'nt_append_1')
    expect(result.ok).toBe(true)
    expect(result.appended).toBe(true)
    expect(result.clipboard).toBe('应保留')
    expect(result.createdNoteId).toBeUndefined()
    expect(result.error).toBeUndefined()
    expect(scenario.library.saves).toHaveLength(1)

    const saved = scenario.library.saves[0]
    expect(saved.blocks).toHaveLength(2)
    expect(saved.blocks[0]).toEqual(note.blocks[0])
    const appended = saved.blocks[1]
    expect(appended.id).toMatch(/^bk_/)
    expect(appended.id).not.toBe(note.blocks[0].id)
    expect(appended.type).toBe('paragraph')
    expect(appended.version).toBe(1)
    expect(appended.origin).toBe('user_edit')
    expect(appended.sourceRefs).toEqual([])
    expect(appended.data).toEqual({ text: '追加的段落' })
    expect(scenario.library.notes.get('nt_append_1')?.blocks).toHaveLength(2)
  })

  it('appendText：笔记已锁定时拒绝写入、保留错误并清除 clipboard', async () => {
    const entry = pluginScript(`
      process.stdout.write(JSON.stringify({
        ok: true,
        message: '已追加',
        clipboard: '应保留',
        appendText: '追加的段落'
      }))
    `)
    const note = makeStoredNote('nt_locked', '锁定笔记', '内容', { locked: true })
    const scenario = await setupRunScenario({ entry, notes: [note] })
    const result = await scenario.manager.run(scenario.pluginId, 'count', 'nt_locked')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('追加内容失败')
    expect(result.error).toContain('锁定')
    expect(result.appended).toBeUndefined()
    expect(result.clipboard).toBeUndefined()
    expect(scenario.library.saves).toEqual([])
  })

  it('appendText：保存失败时返回错误、保留原笔记且清除 clipboard', async () => {
    const entry = pluginScript(`
      process.stdout.write(JSON.stringify({
        ok: true,
        clipboard: '应清除',
        appendText: '追加的段落'
      }))
    `)
    const note = makeStoredNote('nt_append_fail', '追加失败', '内容')
    const scenario = await setupRunScenario({
      entry,
      notes: [note],
      failSave: '磁盘已写满'
    })
    const result = await scenario.manager.run(scenario.pluginId, 'count', 'nt_append_fail')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('追加内容失败')
    expect(result.error).toContain('磁盘已写满')
    expect(result.appended).toBeUndefined()
    expect(result.clipboard).toBeUndefined()
    expect(scenario.library.saves).toEqual([])
    expect(scenario.library.notes.get('nt_append_fail')?.blocks).toHaveLength(note.blocks.length)
  })

  it('appendText：没有 noteId 时拒绝追加，不写入任何内容', async () => {
    const entry = pluginScript(`
      process.stdout.write(JSON.stringify({
        ok: true,
        clipboard: '应清除',
        appendText: '追加的段落'
      }))
    `)
    const scenario = await setupRunScenario({ entry, manifest: NO_NOTE_MANIFEST })
    const result = await scenario.manager.run(scenario.pluginId, 'count')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('没有提供 noteId')
    expect(result.appended).toBeUndefined()
    expect(result.clipboard).toBeUndefined()
    expect(scenario.library.saves).toEqual([])
  })

  it('newNote：通过 library.save 创建带插件元数据的新笔记并返回 createdNoteId', async () => {
    const entry = pluginScript(`
      process.stdout.write(JSON.stringify({
        ok: true,
        message: '已创建',
        clipboard: '已复制',
        newNote: { title: '由插件创建的笔记', text: '# 标题\\n正文段落\\n\\n- 条目一\\n- 条目二' }
      }))
    `)
    const scenario = await setupRunScenario({ entry, manifest: NO_NOTE_MANIFEST })
    const result = await scenario.manager.run(scenario.pluginId, 'count')
    expect(result.ok).toBe(true)
    expect(result.message).toBe('已创建')
    expect(result.clipboard).toBe('已复制')
    expect(result.createdNoteId).toMatch(/^nt_/)
    expect(result.appended).toBeUndefined()
    expect(result.error).toBeUndefined()
    expect(scenario.library.saves).toHaveLength(1)

    const saved = scenario.library.saves[0]
    expect(saved.manifest.noteId).toBe(result.createdNoteId)
    expect(saved.manifest.title).toBe('由插件创建的笔记')
    expect(saved.manifest.metadata.tags).toContain('插件')
    expect(saved.manifest.metadata.status).toBe('needs_review')
    expect(saved.manifest.metadata.types).toEqual(['detail_note'])
    expect(saved.blocks.map((block) => block.type)).toEqual(['heading', 'paragraph', 'list'])
    for (const block of saved.blocks) {
      expect(block.origin).toBe('user_edit')
      expect(block.version).toBe(1)
      expect(block.sourceRefs).toEqual([])
      expect(block.id).toMatch(/^bk_/)
    }
    expect(scenario.library.notes.has(result.createdNoteId ?? '')).toBe(true)
  })

  it('newNote：保存失败时返回清晰错误、不返回 createdNoteId 并清除 clipboard', async () => {
    const entry = pluginScript(`
      process.stdout.write(JSON.stringify({
        ok: true,
        clipboard: '应清除',
        newNote: { title: '新笔记', text: '正文' }
      }))
    `)
    const scenario = await setupRunScenario({
      entry,
      manifest: NO_NOTE_MANIFEST,
      failSave: '磁盘只读'
    })
    const result = await scenario.manager.run(scenario.pluginId, 'count')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('创建笔记失败')
    expect(result.error).toContain('磁盘只读')
    expect(result.createdNoteId).toBeUndefined()
    expect(result.clipboard).toBeUndefined()
    expect(scenario.library.saves).toEqual([])
  })

  it('命令超时后被终止并返回超时错误', async () => {
    const scenario = await setupRunScenario({
      entry: 'setInterval(() => {}, 1000)\n',
      manifest: NO_NOTE_MANIFEST,
      timeoutMs: 300
    })
    const startedAt = Date.now()
    const result = await scenario.manager.run(scenario.pluginId, 'count')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('超时')
    expect(Date.now() - startedAt).toBeLessThan(5000)
  })

  it('stdout 超过上限时终止并返回输出超限错误', async () => {
    const scenario = await setupRunScenario({
      entry: "process.stdout.write('x'.repeat(5000))",
      manifest: NO_NOTE_MANIFEST,
      stdoutLimitBytes: 1000
    })
    const result = await scenario.manager.run(scenario.pluginId, 'count')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('超过')
    expect(result.error).toContain('1KB')
  })

  it('注入 spawn 时使用 nodePath/入口/cwd/受控 env 且不经过 shell', async () => {
    const scenario = await setupRunScenario({
      entry: '// injected\n',
      manifest: NO_NOTE_MANIFEST
    })
    const calls: Array<{
      command: string
      args: string[]
      options: SpawnOptions
    }> = []
    const received: string[] = []
    const fakeSpawn: PluginSpawn = (command, args, options) => {
      calls.push({ command, args, options })
      // 用极简的 ChildProcess 形状驱动管理器：stdin 写入完成后输出成功 JSON 并 close。
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        kill: () => true
      })
      let written = ''
      stdin.on('data', (chunk: Buffer) => {
        written += chunk.toString('utf8')
      })
      stdin.on('finish', () => {
        received.push(written)
        stdout.write(JSON.stringify({ ok: true, output: 'injected' }))
        child.emit('close', 0, null)
      })
      return child as unknown as ReturnType<PluginSpawn>
    }
    const managerWithSpawn = new PluginManager({
      dataDir: scenario.dataDir,
      library: scenario.library,
      nodePath: 'C:/fake/node.exe',
      spawn: fakeSpawn
    })
    const result = await managerWithSpawn.run(scenario.pluginId, 'count')
    expect(result.ok).toBe(true)
    expect(result.output).toBe('injected')
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe('C:/fake/node.exe')
    expect(calls[0].args).toEqual([join(scenario.pluginDir, 'index.js')])
    const options = calls[0].options
    expect(options.cwd).toBe(scenario.pluginDir)
    expect(options.shell).toBe(false)
    expect(options.env?.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(options.env?.ZHIXIA_PLUGIN_TEST_SECRET).toBeUndefined()
    expect(received).toHaveLength(1)
    const request = JSON.parse(received[0]) as Record<string, unknown>
    expect(request).toEqual({
      apiVersion: '1',
      action: 'command',
      commandId: 'count',
      context: {}
    })
  })
})
