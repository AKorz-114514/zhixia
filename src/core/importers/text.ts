import {
  baseName,
  decodeTextBytes,
  mimeTypeFromExtension,
  normalizeLineEndings,
  titleFromFileName,
  type ParsedImport
} from './types.js'

export interface ParseTextOptions {
  fileName?: string
}

/** Extracts the first Markdown heading (ATX or Setext), ignoring fenced code blocks. */
function firstMarkdownHeading(text: string): string | undefined {
  const lines = text.split('\n')
  let fence: string | undefined
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]

    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!fence) fence = marker
      else if (fence === marker) fence = undefined
      continue
    }
    if (fence) continue

    const atx = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line)
    if (atx) {
      const heading = atx[2].trim()
      if (heading) return heading
      continue
    }
    // Setext heading: "Title" followed by a line of === or ---.
    if (index + 1 < lines.length && line.trim()) {
      const next = lines[index + 1]
      if (/^ {0,3}(=+|-+)[ \t]*$/.test(next)) {
        const heading = line.trim()
        if (heading && !/^([-*+]|\d+[.)])\s/.test(heading)) return heading
      }
    }
  }
  return undefined
}

/**
 * Parses plain text / Markdown. Handles UTF-8 BOMs (and UTF-16 BOMs), normalizes
 * CRLF / CR to LF, and derives the title from the first Markdown heading when
 * present, otherwise from the file name.
 */
export function parseText(data: Uint8Array, options: ParseTextOptions = {}): ParsedImport {
  const { fileName } = options
  const decoded = decodeTextBytes(data)
  const text = normalizeLineEndings(decoded)
  const warnings: string[] = []

  const title = firstMarkdownHeading(text) ?? titleFromFileName(fileName)
  const fromExtension = fileName ? mimeTypeFromExtension(baseName(fileName)) : undefined
  const mimeType = fromExtension?.startsWith('text/') ? fromExtension : 'text/plain'

  if (text.trim().length === 0) {
    warnings.push('文件内容为空')
  }

  return {
    kind: 'text',
    sourceKind: 'file',
    title,
    text,
    pages: [{ text }],
    mimeType,
    images: [],
    warnings
  }
}
