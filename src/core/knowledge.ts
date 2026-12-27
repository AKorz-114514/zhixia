import type { KnowledgePointRef } from './types'

const PATH_SEPARATOR = /\s*(?:\/|>|→)\s*/
const POINT_SEPARATOR = /[\n,，;；]+/

export interface ParsedKnowledgePoint {
  name: string
  /** Present only when the input has more than one level. */
  path?: string
}

/** Parse one path such as "数学 / 函数 / 导数" into the leaf name plus its breadcrumb. */
export function parseKnowledgePoint(input: string): ParsedKnowledgePoint | null {
  const segments = input
    .replace(/\u3000/g, ' ')
    .trim()
    .split(PATH_SEPARATOR)
    .map((segment) => segment.trim())
    .filter(Boolean)
  if (segments.length === 0) return null
  const name = segments[segments.length - 1]
  return segments.length > 1 ? { name, path: segments.join(' / ') } : { name }
}

/** One editable line per breadcrumb; legacy name-only points fall back to their name. */
export function knowledgePointLines(points: KnowledgePointRef[]): string[] {
  return points.flatMap((point) => (point.paths?.length ? point.paths : [point.name]))
}

/**
 * Rebuild knowledge points from the editor text. Existing IDs and confidence
 * survive by name; duplicate leaf names are merged into one point with
 * multiple paths, which is how the data model represents multi-parent nodes.
 */
export function mergeKnowledgePoints(
  existing: KnowledgePointRef[],
  text: string,
  makeId: (prefix: string) => string
): KnowledgePointRef[] {
  const groups = new Map<string, { name: string; paths: Set<string> }>()
  for (const line of text.split(POINT_SEPARATOR)) {
    const parsed = parseKnowledgePoint(line)
    if (!parsed) continue
    const group = groups.get(parsed.name) ?? { name: parsed.name, paths: new Set<string>() }
    if (parsed.path) group.paths.add(parsed.path)
    groups.set(parsed.name, group)
  }

  const existingByName = new Map(existing.map((point) => [point.name, point]))
  return Array.from(groups.values()).map((group) => {
    const previous = existingByName.get(group.name)
    const paths = Array.from(group.paths)
    const next: KnowledgePointRef = {
      id: previous?.id ?? makeId('kp'),
      name: group.name
    }
    if (previous?.confidence !== undefined) next.confidence = previous.confidence
    if (paths.length > 0) next.paths = paths
    return next
  })
}

/** Join the stored breadcrumbs for display in the reader. */
export function knowledgePointDisplay(points: KnowledgePointRef[]): string {
  const labels = points.flatMap((point) => (point.paths?.length ? point.paths : [point.name]))
  return labels.join('；')
}
