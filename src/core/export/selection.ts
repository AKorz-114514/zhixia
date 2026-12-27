import type { NotePackageData } from '../types'

/**
 * Build a note package limited to the chosen blocks while keeping the source
 * package untouched. An empty selection means "export the whole note".
 */
export function selectExportPackage(pkg: NotePackageData, blockIds?: string[]): NotePackageData {
  if (!blockIds || blockIds.length === 0) return pkg
  const selected = new Set(blockIds)
  const blocks = pkg.blocks.filter((block) => selected.has(block.id))
  if (blocks.length === 0) throw new Error('未选择任何内容块')
  return {
    ...pkg,
    manifest: { ...pkg.manifest, title: `${pkg.manifest.title}（节选）` },
    blocks
  }
}
