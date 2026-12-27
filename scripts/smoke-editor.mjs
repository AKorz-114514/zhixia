import fs from 'node:fs'

const base = 'http://127.0.0.1:9222'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const pages = await (await fetch(`${base}/json/list`)).json()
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
async function setValue(selector, value) {
  const expr = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    return el.value;
  })()`
  return evaluate(expr)
}

await send('Runtime.enable')
await send('Page.enable')
// Ensure a note reader is open.
const hasReader = await evaluate(`!!document.querySelector('.reader-page')`)
if (!hasReader) {
  await evaluate('location.reload()')
  await wait(1200)
  await evaluate(`document.querySelector('.note-card')?.click()`)
  await wait(1000)
}
const noteId = await evaluate(`document.querySelector('.trace-id')?.textContent?.replace('note_id: ', '')`)
const before = await evaluate(`window.zhixia.notes.get(${JSON.stringify(noteId)})`)
console.log('before', JSON.stringify({ noteId, title: before.pkg.manifest.title, revision: before.pkg.manifest.revision, blocks: before.pkg.blocks.length }))

// Open the editor.
await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('编辑'))?.click()`)
await wait(700)
const editorShown = await evaluate(`!!document.querySelector('.editor-shell')`)
console.log('editorShown', editorShown)
if (!editorShown) throw new Error('editor did not open')

// Edit title, then add a paragraph through the UI.
await setValue('.editor-shell .form-grid.two input', 'proposal 修订测试')
await evaluate(`document.querySelector('.editor-shell .btn.dashed')?.click()`)
await wait(400)
const added = await evaluate(`(() => {
  const areas = [...document.querySelectorAll('.editor-block textarea')];
  const el = areas[areas.length - 1];
  if (!el) return null;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, '这是端到端测试添加的段落。');
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return el.value;
})()`)
console.log('addedParagraph', added)
await screenshot('ui-editor.png')
await evaluate(`document.querySelector('.editor-banner .btn.primary')?.click()`)
await wait(1800)

const after = await evaluate(`window.zhixia.notes.get(${JSON.stringify(noteId)})`)
const text = after.pkg.blocks.map((block) => block.data.text ?? '').join('\n')
console.log('after', JSON.stringify({
  title: after.pkg.manifest.title,
  revision: after.pkg.manifest.revision,
  blocks: after.pkg.blocks.length,
  hasAddedParagraph: text.includes('这是端到端测试添加的段落。'),
  status: after.pkg.manifest.metadata.status
}))
if (after.pkg.manifest.title !== 'proposal 修订测试') throw new Error('title edit was not saved')
if (!text.includes('这是端到端测试添加的段落。')) throw new Error('added paragraph was not saved')
await wait(500)
await screenshot('ui-reader-after-edit.png')
ws.close()
