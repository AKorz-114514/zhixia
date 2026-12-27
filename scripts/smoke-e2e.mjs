import fs from 'node:fs'

const base = 'http://127.0.0.1:9222'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function getPage() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const pages = await (await fetch(`${base}/json/list`)).json()
      const page = pages.find((item) => item.type === 'page')
      if (page) return page
    } catch {
      // retry while Electron starts
    }
    await wait(500)
  }
  throw new Error('CDP page target not found')
}

const page = await getPage()
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true })
  ws.addEventListener('error', reject, { once: true })
})
let nextId = 0
const pending = new Map()
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(JSON.stringify(msg.error)))
    else resolve(msg.result)
  }
})
function send(method, params = {}) {
  const id = ++nextId
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
  })
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
  }
  return result.result.value
}
async function screenshot(name) {
  const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true })
  const path = `D:\\dsh_workspace\\zhixia\\${name}`
  fs.writeFileSync(path, Buffer.from(shot.data, 'base64'))
  console.log('screenshot', path)
}

await send('Runtime.enable')
await send('Page.enable')
console.log('page', page.url)

// Import a real PDF through the same preload IPC the UI uses.
const imported = await evaluate(
  `window.zhixia.notes.importPaths(${JSON.stringify(['D:\\dsh_workspace\\zhixia\\fixtures\\proposal.pdf'])})`
)
console.log('import', JSON.stringify(imported))
if (!imported?.[0]?.ok) throw new Error('import failed')

const search = await evaluate(`window.zhixia.notes.search({query:'知匣',limit:10})`)
console.log('search', JSON.stringify({ total: search.total, hits: search.hits.map((h) => h.note.title) }))
if (search.total < 1) throw new Error('search returned no hits')

// Reload so the React view re-queries the freshly imported note, then open it.
await evaluate('location.reload()')
await wait(1500)
const cards = await evaluate(`document.querySelectorAll('.note-card').length`)
console.log('cards', cards)
if (cards < 1) throw new Error('no note card rendered')
await screenshot('ui-library-note.png')
await evaluate(`document.querySelector('.note-card').click()`)
await wait(1200)
const reader = await evaluate(`({ title: document.querySelector('.reader-title')?.textContent, blocks: document.querySelectorAll('.block').length, body: document.body.innerText.slice(0, 160) })`)
console.log('reader', JSON.stringify(reader))
await screenshot('ui-reader.png')
ws.close()
