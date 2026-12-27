import { app, BrowserWindow, dialog, Menu, session, shell } from 'electron'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { SettingsStore } from './settings'
import { LibraryService } from './library'
import { registerIpc } from './ipc'
import { ReviewReminder } from './review-reminder'
import { isTrustedRendererNavigation } from './security'
import { PluginManager } from './plugins'
import { WorkBuddyAuth } from './workbuddy'

// electron-vite injects an ESM-safe __dirname shim in the main bundle.
const isDev = Boolean(process.env['ELECTRON_RENDERER_URL'])

function writeMainLog(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}\n`
  console.error(line.trimEnd())
  try {
    const dir = app.getPath('userData')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'zhixia-main.log'), line, 'utf8')
  } catch {
    // Logging must never prevent the app from starting.
  }
}

// In development keep the library inside the checkout so a confined shell can
// still read/write it. Packaged builds use the normal per-user data directory.
if (!app.isPackaged) {
  const devDataDir = process.env['ZHIXIA_USER_DATA'] ?? join(process.cwd(), '.data')
  mkdirSync(devDataDir, { recursive: true })
  app.setPath('userData', devDataDir)
} else {
  // Portable builds keep their data beside the executable. On some Windows
  // profiles Chromium cannot create its ProcessSingleton lock under Roaming,
  // which makes requestSingleInstanceLock() return false and exits silently.
  const portableDataDir = join(dirname(app.getPath('exe')), 'data')
  try {
    mkdirSync(portableDataDir, { recursive: true })
    app.setPath('userData', portableDataDir)
  } catch {
    // Keep the default path as a fallback when the portable folder is read-only.
  }
}

let settings: SettingsStore
let library: LibraryService
let plugins: PluginManager
let workbuddy: WorkBuddyAuth
let reviewReminder: ReviewReminder | null = null
// Keep a strong reference; otherwise Chromium may collect the window and the
// app silently exits on Windows.
let mainWindow: BrowserWindow | null = null

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    show: false,
    backgroundColor: '#f7f4ee',
    title: '知匣',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  })

  win.center()
  // Do not let a renderer failure leave an invisible process running forever:
  // show the window even if ready-to-show never fires.
  const revealTimer = setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) win.show()
  }, 5000)
  win.once('ready-to-show', () => {
    clearTimeout(revealTimer)
    win.show()
  })
  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame) return
    const message = `页面加载失败 (${code}): ${description} ${url}`
    writeMainLog(message)
    if (!win.isDestroyed()) win.show()
    dialog.showErrorBox('知匣页面加载失败', `${message}\n\n请重新启动应用；若问题持续，请查看数据目录下的 zhixia-main.log。`)
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    const message = `渲染进程退出: ${details.reason}`
    writeMainLog(message)
    if (!win.isDestroyed()) win.show()
  })
  win.on('closed', () => {
    clearTimeout(revealTimer)
    if (mainWindow === win) mainWindow = null
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  const guardNavigation = (event: { preventDefault(): void }, url: string) => {
    if (isTrustedRendererNavigation(url)) return
    event.preventDefault()
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
  }
  win.webContents.on('will-navigate', guardNavigation)
  win.webContents.on('will-redirect', guardNavigation)

  if (process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  if (process.env['ZHIXIA_DEVTOOLS'] === '1') win.webContents.openDevTools({ mode: 'detach' })
  mainWindow = win
  return win
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  console.error('Zhixia: another instance already holds the single-instance lock')
  app.quit()
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows()
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.zhixia.app')
    Menu.setApplicationMenu(null)
    // The renderer has no need for camera, microphone, geolocation, notifications,
    // clipboard-read or any other browser permission. Deny all of them by default.
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false)
    })
    session.defaultSession.setPermissionCheckHandler(() => false)
    settings = new SettingsStore()
    library = new LibraryService(settings)
    await library.init()
    plugins = new PluginManager({
      dataDir: settings.dataDir,
      library,
      examplesDir: app.isPackaged
        ? join(process.resourcesPath, 'plugins-examples')
        : join(app.getAppPath(), 'examples', 'plugins')
    })
    workbuddy = new WorkBuddyAuth(settings.dataDir)
    registerIpc(settings, library, () => reviewReminder?.reset(), plugins, workbuddy)
    createWindow()
    reviewReminder = new ReviewReminder(settings, library, () => mainWindow)
    reviewReminder.start()
    writeMainLog(`应用启动，Electron ${process.versions.electron}`)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  }).catch((error) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error)
    writeMainLog(`启动失败: ${message}`)
    dialog.showErrorBox('知匣启动失败', `${message}\n\n请查看数据目录下的 zhixia-main.log。`)
    app.quit()
  })
}

app.on('before-quit', () => {
  reviewReminder?.stop()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => event.preventDefault())
})

process.on('unhandledRejection', (reason) => {
  writeMainLog(`未处理的异步错误: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`)
})

void isDev
