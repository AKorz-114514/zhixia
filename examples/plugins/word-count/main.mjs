// Minimal public plugin example for Zhixia API version 1.
// The host sends one JSON object on stdin and expects one JSON object on stdout.
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  input += chunk
})
process.stdin.on('end', () => {
  try {
    const request = JSON.parse(input)
    const note = request?.context?.note
    if (!note || typeof note.text !== 'string') {
      process.stdout.write(JSON.stringify({ ok: false, error: '请先在知匣中打开一篇笔记' }))
      return
    }
    const text = note.text
    const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length
    const latinWords = (text.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []).length
    const nonWhitespace = Array.from(text).filter((char) => !/\s/u.test(char)).length
    const paragraphs = text.split(/\n\s*\n/).filter((part) => part.trim()).length
    const minutes = Math.max(1, Math.ceil(cjk / 400 + latinWords / 200))
    const summary = [
      `汉字：${cjk}`,
      `英文/数字词：${latinWords}`,
      `非空白字符：${nonWhitespace}`,
      `段落：${paragraphs}`,
      `预计阅读：约 ${minutes} 分钟`
    ].join('\n')
    process.stdout.write(JSON.stringify({
      ok: true,
      message: '字数统计完成，已可复制；也可选择追加快照。',
      output: summary,
      clipboard: summary,
      appendText: `**社区插件：字数统计**\n\n${summary.replace(/\n/g, '  \n')}`
    }))
  } catch (error) {
    process.stdout.write(JSON.stringify({
      ok: false,
      error: `插件无法处理请求：${error instanceof Error ? error.message : String(error)}`
    }))
  }
})
