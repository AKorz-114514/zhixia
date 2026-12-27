import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Only the app's own renderer document may navigate or call the privileged
 * preload bridge. The dev server origin is accepted in development; packaged
 * builds accept exactly the generated index.html file (hash fragments allowed).
 */
export function isTrustedRendererUrl(raw: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    try {
      return parsed.origin === new URL(devUrl).origin
    } catch {
      return false
    }
  }

  const rendererPath = join(__dirname, '../renderer/index.html')
  return parsed.href.split('#')[0] === pathToFileURL(rendererPath).href
}

export function isTrustedRendererNavigation(raw: string): boolean {
  return isTrustedRendererUrl(raw)
}
