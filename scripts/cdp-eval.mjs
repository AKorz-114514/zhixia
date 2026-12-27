const encoded = process.env.CDP_EVAL_EXPR_B64
const expression = encoded ? Buffer.from(encoded, 'base64').toString('utf8') : process.argv[2]
if (!expression) throw new Error('usage: node scripts/cdp-eval.mjs <expression> (or CDP_EVAL_EXPR_B64)')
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
const result = await send('Runtime.evaluate', {
  expression,
  awaitPromise: process.argv.includes('--await'),
  returnByValue: true,
  userGesture: true
})
if (result.exceptionDetails) {
  console.error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
  process.exitCode = 1
} else {
  console.log(JSON.stringify(result.result.value, null, 2))
}
ws.close()
