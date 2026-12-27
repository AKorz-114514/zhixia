import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import { renderQuizHtml } from '../src/core/export/quiz-html'
import { gradeQuiz, type Quiz, type QuizQuestion } from '../src/core/quiz'

const BASE_QUESTIONS: QuizQuestion[] = [
  {
    id: 'q-single',
    type: 'single',
    stem: '函数 f(x)=x^2 的导数是什么？',
    options: ['2x', 'x', 'x^2', '2'],
    answer: '2x',
    explanation: '由幂函数求导公式可得。',
    sourceBlockIds: ['b1'],
    difficulty: 2
  },
  {
    id: 'q-multiple',
    type: 'multiple',
    stem: '下列哪些是幂函数的求导结果？',
    options: ['甲选项', '乙选项', '丙选项', '丁选项'],
    answer: '甲选项, 丙选项',
    explanation: '正确项为甲、丙。',
    sourceBlockIds: ['b1', 'b2'],
    difficulty: 3
  },
  {
    id: 'q-judge',
    type: 'judge',
    stem: '导数描述函数在某一点处的瞬时变化率。',
    answer: 'true',
    explanation: '这是导数的定义。',
    sourceBlockIds: ['b2'],
    difficulty: 1
  },
  {
    id: 'q-fill',
    type: 'fill',
    stem: '写出“光合作用”的英文或中文名称：',
    answer: 'photosynthesis | 光合作用',
    explanation: '两种写法均接受。',
    sourceBlockIds: ['b3'],
    difficulty: 2
  },
  {
    id: 'q-short',
    type: 'short',
    stem: '简述导数与切线斜率的关系。',
    answer: '导数等于切线的斜率',
    explanation: '按要点给分。',
    sourceBlockIds: ['b2', 'b3'],
    difficulty: 4
  }
]

function makeQuiz(overrides: Partial<Quiz> = {}): Quiz {
  return {
    id: 'quiz-1',
    noteId: 'note-1',
    noteTitle: '函数与导数',
    questions: BASE_QUESTIONS.map((question) => ({
      ...question,
      ...(question.options !== undefined ? { options: [...question.options] } : {}),
      sourceBlockIds: [...question.sourceBlockIds]
    })),
    createdAt: '2026-12-20T10:00:00.000Z',
    ...overrides
  }
}

function must<T>(value: T | null, label: string): T {
  if (value === null) throw new Error(`missing ${label}`)
  return value
}

function load(html: string): JSDOM {
  return new JSDOM(html, { runScripts: 'dangerously' })
}

function pick(dom: JSDOM, name: string, value: string): void {
  const inputs = Array.from(
    dom.window.document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`)
  )
  const input = inputs.find((candidate) => candidate.value === value)
  if (!input) throw new Error(`choice ${name}=${value} not found`)
  input.checked = true
}

function submit(dom: JSDOM): HTMLElement {
  const doc = dom.window.document
  const form = must(doc.querySelector<HTMLFormElement>('#quiz-form'), 'quiz-form')
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
  return must(doc.getElementById('quiz-summary'), 'quiz-summary')
}

function verdictText(dom: JSDOM, index: number): string {
  const node = dom.window.document.querySelector(
    `[data-result="${index}"] [data-role="verdict"]`
  )
  return must(node, `verdict ${index}`).textContent ?? ''
}

describe('renderQuizHtml', () => {
  it('renders a complete offline document with title, timestamp, five question types and controls', () => {
    const html = renderQuizHtml(makeQuiz(), { generatedAt: '2026-12-20 22:00' })

    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).toContain('<html lang="zh-CN">')
    expect(html).toContain('<meta charset="utf-8">')
    expect(html).toContain('<title>《函数与导数》自测卷</title>')
    expect(html).toContain('《函数与导数》自测卷')

    for (const label of ['单选题', '多选题', '判断题', '填空题', '简答题']) {
      expect(html).toContain(label)
    }
    expect(html).toContain('生成时间：')
    expect(html).toContain('2026-12-20 22:00')
    expect(html).toContain('共 5 题')

    expect(html).toContain('id="quiz-submit"')
    expect(html).toContain('id="quiz-reset"')
    expect(html).toContain('重新作答')
    expect(html).toContain('id="quiz-print"')
    expect(html).toContain('打印')

    // Reasonable size and no leaked undefined text.
    expect(html.length).toBeGreaterThan(5_000)
    expect(html.length).toBeLessThan(100_000)
    expect(html).not.toContain('undefined')
  })

  it('supports a title override and falls back to quiz.createdAt for the generated time', () => {
    const html = renderQuizHtml(makeQuiz(), { title: '期末自测' })

    expect(html).toContain('<title>期末自测</title>')
    expect(html).toContain('<h1 class="qz-title">期末自测</h1>')
    expect(html).not.toContain('《函数与导数》自测卷')
    expect(html).toContain('2026-12-20T10:00:00.000Z')
  })

  it('HTML-escapes every quiz field and blocks script breakout', () => {
    const quiz = makeQuiz({
      noteTitle: '标题 <script>alert("title")</script> & "引号"',
      questions: [
        {
          id: 'q-<x>',
          type: 'single',
          stem: '题干 <script>alert("stem")</script> & \'单引号\'',
          options: [
            '<script>alert("opt")</script>',
            '选项 "B" & <b>粗体</b>',
            '</script><script>alert(1)</script>'
          ],
          answer: '</script><script>alert("ans")</script>',
          explanation: '解析 <script>alert("exp")</script> "引号" & more',
          sourceBlockIds: ['b1<script>alert(1)</script>', 'b2&"']
        }
      ]
    })
    const html = renderQuizHtml(quiz, { generatedAt: '2026-12-20' })

    expect(html).not.toContain('<script>alert')
    expect(html).not.toContain('</script><script>alert')
    expect(html).toContain('&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;')
    expect(html).toContain('&lt;script&gt;alert(&quot;stem&quot;)&lt;/script&gt;')
    expect(html).toContain('&lt;script&gt;alert(&quot;opt&quot;)&lt;/script&gt;')
    expect(html).toContain('&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&quot;引号&quot;')
    expect(html).toContain('&#39;单引号&#39;')
    expect(html).toContain('&amp;')
    // Both occurrences of the source id are escaped.
    expect(html).toContain('b1&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('b2&amp;&quot;')

    // Only the two framework script tags close the document's script elements.
    expect(html.match(/<\/script>/gi) ?? []).toHaveLength(2)

    // The escaping survives a real HTML parse: no element was injected.
    const dom = new JSDOM(html)
    expect(dom.window.document.querySelectorAll('script')).toHaveLength(2)
    expect(dom.window.document.querySelectorAll('img, b')).toHaveLength(0)
  })

  it('escapes <, >, &, U+2028 and U+2029 in the embedded JSON and round-trips', () => {
    const answer = '</script><script>alert(1)</script> & \u2028 \u2029'
    const quiz = makeQuiz({
      questions: [
        {
          id: 'q-json',
          type: 'fill',
          stem: '题干',
          answer,
          sourceBlockIds: ['b1']
        }
      ]
    })
    const html = renderQuizHtml(quiz)
    const dom = new JSDOM(html)
    const raw = must(dom.window.document.getElementById('quiz-data'), 'quiz-data').textContent ?? ''

    expect(raw).not.toContain('<')
    expect(raw).not.toContain('>')
    expect(raw).not.toContain('&')
    expect(raw).not.toContain('\u2028')
    expect(raw).not.toContain('\u2029')
    expect(raw).toContain('\\u003c/script\\u003e')
    expect(raw).toContain('\\u0026')
    expect(raw).toContain('\\u2028')
    expect(raw).toContain('\\u2029')

    const parsed: { questions: Array<{ type: string; answer: string }> } = JSON.parse(raw)
    expect(parsed.questions[0].answer).toBe(answer)
    expect(html.match(/<\/script>/gi) ?? []).toHaveLength(2)
  })

  it('declares a restrictive CSP and references no external resources', () => {
    const html = renderQuizHtml(makeQuiz())

    expect(html).toContain('http-equiv="Content-Security-Policy"')
    expect(html).toContain("default-src 'none'")
    expect(html).toContain("script-src 'unsafe-inline'")
    expect(html).toContain("style-src 'unsafe-inline'")
    expect(html).toContain("form-action 'none'")

    expect(html).not.toMatch(/https?:\/\//i)
    expect(html).not.toMatch(/<link\b/i)
    expect(html).not.toMatch(/<img\b/i)
    expect(html).not.toMatch(/\bsrc\s*=/i)
    expect(html).not.toMatch(/@import/i)
    expect(html).not.toMatch(/url\(/i)
  })

  it('matches gradeQuiz on a mixed answer sheet with wrong, correct and manual items', () => {
    const html = renderQuizHtml(makeQuiz())
    const dom = load(html)
    const doc = dom.window.document

    pick(dom, 'q0', 'x') // single: wrong
    pick(dom, 'q1', '丙选项')
    pick(dom, 'q1', '甲选项') // multiple: correct, unordered
    pick(dom, 'q2', 'false') // judge: wrong
    const fill = must(doc.querySelector<HTMLInputElement>('input[name="q3"]'), 'fill')
    fill.value = '  PHOTOSYNTHESIS  ' // fill: correct, trimmed and case-folded
    const short = must(doc.querySelector<HTMLTextAreaElement>('textarea[name="q4"]'), 'short')
    short.value = '我的回答'

    const expected = gradeQuiz(BASE_QUESTIONS, {
      'q-single': 'x',
      'q-multiple': ['丙选项', '甲选项'],
      'q-judge': 'false',
      'q-fill': '  PHOTOSYNTHESIS  ',
      'q-short': '我的回答'
    })
    expect(expected.autoGraded).toBe(4)
    expect(expected.correct).toBe(2)

    const summary = submit(dom)
    expect(summary.hidden).toBe(false)
    expect(summary.textContent).toBe(
      '总分：50 分（自动判分 4 题，答对 2 题）；另有 1 道简答题需人工核对，不计入自动总分。'
    )

    expect(verdictText(dom, 0)).toBe('回答错误')
    expect(verdictText(dom, 1)).toBe('回答正确')
    expect(verdictText(dom, 2)).toBe('回答错误')
    expect(verdictText(dom, 3)).toBe('回答正确')
    expect(verdictText(dom, 4)).toContain('需人工核对')

    // Correct/wrong card classes and the result content (reference, explanation, sources).
    expect(doc.querySelector('[data-question="0"]')?.classList.contains('qz-wrong')).toBe(true)
    expect(doc.querySelector('[data-question="1"]')?.classList.contains('qz-correct')).toBe(true)
    expect(doc.querySelector('[data-question="4"]')?.classList.contains('qz-manual')).toBe(true)

    const multipleResult = must(
      doc.querySelector<HTMLElement>('[data-result="1"]'),
      'multiple result'
    )
    expect(multipleResult.hidden).toBe(false)
    expect(multipleResult.querySelector('.qz-ref-text')?.textContent).toBe('甲选项, 丙选项')
    expect(multipleResult.textContent).toContain('正确项为甲、丙。')
    expect(multipleResult.textContent).toContain('b1')
    expect(multipleResult.textContent).toContain('b2')

    const shortResult = must(doc.querySelector<HTMLElement>('[data-result="4"]'), 'short result')
    expect(shortResult.textContent).toContain('导数等于切线的斜率')
    expect(shortResult.textContent).toContain('按要点给分。')
    expect(shortResult.textContent).toContain('b3')
  })

  it('resets answers and results, then scores a fully correct sheet at 100', () => {
    const dom = load(renderQuizHtml(makeQuiz()))
    const doc = dom.window.document
    const reset = must(doc.querySelector<HTMLButtonElement>('#quiz-reset'), 'quiz-reset')

    pick(dom, 'q0', 'x')
    pick(dom, 'q2', 'false')
    submit(dom)
    expect(must(doc.getElementById('quiz-summary'), 'summary').hidden).toBe(false)

    reset.click()

    const summary = must(doc.getElementById('quiz-summary'), 'summary')
    expect(summary.hidden).toBe(true)
    expect(summary.textContent).toBe('')
    expect(must(doc.querySelector<HTMLElement>('[data-result="0"]'), 'result 0').hidden).toBe(true)
    expect(doc.querySelector('[data-question="0"]')?.classList.contains('qz-wrong')).toBe(false)
    expect(doc.querySelector<HTMLInputElement>('input[name="q0"]:checked')).toBeNull()

    pick(dom, 'q0', '2x')
    pick(dom, 'q1', '甲选项')
    pick(dom, 'q1', '丙选项')
    pick(dom, 'q2', 'true')
    must(doc.querySelector<HTMLInputElement>('input[name="q3"]'), 'fill').value = ' 光合作用 '
    must(doc.querySelector<HTMLTextAreaElement>('textarea[name="q4"]'), 'short').value = '要点'

    const after = submit(dom)
    expect(after.textContent).toBe(
      '总分：100 分（自动判分 4 题，答对 4 题）；另有 1 道简答题需人工核对，不计入自动总分。'
    )
    expect(verdictText(dom, 4)).toContain('需人工核对')
  })

  it('grades multiple as an unordered set and requires an exact set match', () => {
    const quiz = makeQuiz({
      questions: [
        {
          id: 'q-m',
          type: 'multiple',
          stem: '多选',
          options: ['甲', '乙', '丙'],
          answer: '甲, 丙',
          sourceBlockIds: ['b1']
        }
      ]
    })

    for (const picked of [['甲', '丙'], ['丙', '甲']]) {
      const dom = load(renderQuizHtml(quiz))
      for (const value of picked) pick(dom, 'q0', value)
      expect(submit(dom).textContent).toContain('总分：100 分')
      expect(verdictText(dom, 0)).toBe('回答正确')
    }

    for (const picked of [['甲'], ['甲', '乙', '丙'], []]) {
      const dom = load(renderQuizHtml(quiz))
      for (const value of picked) pick(dom, 'q0', value)
      expect(submit(dom).textContent).toContain('总分：0 分')
      expect(verdictText(dom, 0)).toBe('回答错误')
    }
  })

  it('accepts every fill alternative separated by | or Chinese semicolons', () => {
    const quiz = makeQuiz({
      questions: [
        {
          id: 'q-f',
          type: 'fill',
          stem: '填空',
          answer: '光合作用 | photosynthesis；光反应',
          sourceBlockIds: ['b1']
        }
      ]
    })
    const accepted = ['光合作用', 'PHOTOSYNTHESIS', '光反应', '  光反应  ']
    for (const value of accepted) {
      const dom = load(renderQuizHtml(quiz))
      must(dom.window.document.querySelector<HTMLInputElement>('input[name="q0"]'), 'fill').value =
        value
      expect(submit(dom).textContent).toContain('总分：100 分')
      expect(verdictText(dom, 0)).toBe('回答正确')
    }

    for (const value of ['呼吸作用', '']) {
      const dom = load(renderQuizHtml(quiz))
      must(dom.window.document.querySelector<HTMLInputElement>('input[name="q0"]'), 'fill').value =
        value
      expect(submit(dom).textContent).toBe('总分：0 分（自动判分 1 题，答对 0 题）')
      expect(verdictText(dom, 0)).toBe('回答错误')
    }
  })

  it('marks missing auto-graded answers wrong and never includes short in the score', () => {
    const dom = load(renderQuizHtml(makeQuiz()))
    const summary = submit(dom)

    expect(summary.textContent).toBe(
      '总分：0 分（自动判分 4 题，答对 0 题）；另有 1 道简答题需人工核对，不计入自动总分。'
    )
    for (const index of [0, 1, 2, 3]) expect(verdictText(dom, index)).toBe('回答错误')
    expect(verdictText(dom, 4)).toContain('需人工核对')
  })

  it('reports a zero score and manual review when only short questions exist', () => {
    const quiz = makeQuiz({ questions: [BASE_QUESTIONS[4]] })
    const html = renderQuizHtml(quiz)
    expect(html).toContain('简答题不计入自动评分')

    const dom = load(html)
    const doc = dom.window.document
    must(doc.querySelector<HTMLTextAreaElement>('textarea[name="q0"]'), 'short').value =
      '我的回答'
    const summary = submit(dom)

    expect(summary.textContent).toBe(
      '总分：0 分（自动判分 0 题，答对 0 题）；另有 1 道简答题需人工核对，不计入自动总分。'
    )
    expect(verdictText(dom, 0)).toContain('需人工核对')
  })
})
