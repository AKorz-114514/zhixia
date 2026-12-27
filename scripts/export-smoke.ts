/**
 * Electron export smoke test.
 *
 * Run through Electron (not Node):
 *   esbuild scripts/export-smoke.ts --bundle --platform=node --format=cjs \
 *     --external:electron --outfile=scripts/export-smoke.cjs
 *   electron scripts/export-smoke.cjs --no-sandbox --disable-gpu
 *
 * It stubs the native save dialog so the real .not/DOCX/PDF export code paths
 * can be exercised headlessly without click automation.
 */
import { app, dialog } from 'electron'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SettingsStore } from '../src/main/settings'
import { LibraryService } from '../src/main/library'
import { renderNoteHtml } from '../src/main/print-html'

const root = 'D:\\dsh_workspace\\zhixia'
const dataDir = join(root, '.data', 'export-smoke')
const sourceLibrary = join(root, '.data', 'library')
const outputDir = join(root, '.data', 'export-smoke', 'out')

async function main(): Promise<void> {
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(outputDir, { recursive: true })
  cpSync(sourceLibrary, join(dataDir, 'library'), { recursive: true })

  const settings = new SettingsStore(dataDir)
  const library = new LibraryService(settings)
  await library.init()
  const listing = await library.search({ limit: 20, sort: 'updated' })
  const note = listing.hits.find((hit) => hit.note.title.includes('proposal'))?.note ?? listing.hits[0]?.note
  if (!note) throw new Error('no notes available for export smoke')
  const detail = await library.get(note.id)
  writeFileSync(join(outputDir, 'smoke.html'), renderNoteHtml(detail.pkg), 'utf8')

  let target = ''
  const original = dialog.showSaveDialog
  ;(dialog as unknown as { showSaveDialog: (...args: unknown[]) => Promise<unknown> }).showSaveDialog = async () => ({
    canceled: false,
    filePath: target
  })
  try {
    const results: Record<string, { ok: boolean; path?: string; error?: string; size?: number; magic?: string }> = {}
    for (const format of ['not', 'docx', 'pdf'] as const) {
      target = join(outputDir, `smoke.${format}`)
      const result = format === 'not'
        ? await library.exportNot(note.id)
        : format === 'docx'
          ? await library.exportDocx(note.id)
          : await library.exportPdf(note.id)
      let size: number | undefined
      let magic: string | undefined
      if (result.ok && result.path) {
        size = statSync(result.path).size
        magic = readFileSync(result.path).subarray(0, 5).toString('latin1')
      }
      results[format] = { ...result, size, magic }
    }
    console.log(JSON.stringify({ noteId: note.id, title: note.title, results }, null, 2))
    const failed = Object.entries(results).filter(([, value]) => !value.ok)
    if (failed.length) process.exitCode = 1
  } finally {
    ;(dialog as unknown as { showSaveDialog: typeof original }).showSaveDialog = original
  }
}

app.whenReady().then(async () => {
  try {
    await main()
    app.exit(process.exitCode ?? 0)
  } catch (error) {
    console.error(error)
    app.exit(1)
  }
})
