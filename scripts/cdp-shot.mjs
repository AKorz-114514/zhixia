import fs from 'node:fs'
const name = process.argv[2] || 'ui-shot.png'
const port = process.env.CDP_PORT || '9222'
const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
const page = pages.find((item) => item.type === 'page')
if (!page) throw new Error('CDP page target not found')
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
await send('Page.enable')
const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true })
const path = `D:\\dsh_workspace\\zhixia\\${name}`
fs.writeFileSync(path, Buffer.from(shot.data, 'base64'))
console.log(path)
ws.close()
