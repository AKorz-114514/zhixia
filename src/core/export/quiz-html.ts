/**
 * Self-contained offline HTML export for a generated quiz.
 *
 * The exported document is a single HTML5 file with inline CSS and inline
 * JavaScript. It never loads external URLs, fonts, images or scripts. Grading
 * happens in the browser and mirrors `gradeQuiz` from `src/core/quiz.ts`:
 *   - single:   normalized exact option text
 *   - multiple: unordered set of option texts
 *   - judge:    true / false (including 正确/错误 style aliases)
 *   - fill:     any alternative separated by |, ； or ;
 *   - short:    manual review, never part of the automatic score
 *
 * Security: every quiz field rendered into markup is HTML-escaped and the
 * JSON embedded in the data block is serialized with `<`, `>`, `&`, U+2028
 * and U+2029 escaped. The inline script only creates text through
 * `textContent`/DOM APIs; it never uses `innerHTML` with quiz data.
 */
import type { Quiz, QuizQuestion } from '../quiz'

type QuizQuestionType = QuizQuestion['type']

const TYPE_LABELS: Record<QuizQuestionType, string> = {
  single: '单选题',
  multiple: '多选题',
  judge: '判断题',
  fill: '填空题',
  short: '简答题'
}

function escapeHtml(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value)
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Serialize a value for a `<script type="application/json">` data block.
 * Escaping `<` and `>` prevents `</script>` breakout; `&` and the JavaScript
 * line separators are escaped as well so the payload is safe in every parser.
 */
function safeJsonForScript(value: unknown): string {
  const json = JSON.stringify(value) ?? 'null'
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function renderOptions(question: QuizQuestion, index: number): string {
  const name = `q${index}`
  const type = question.type === 'multiple' ? 'checkbox' : 'radio'
  const options = Array.isArray(question.options) ? question.options : []
  const items = options
    .map((option) => {
      const text = option === null || option === undefined ? '' : String(option)
      return (
        '<label class="qz-option">' +
        `<input type="${type}" name="${name}" value="${escapeHtml(text)}">` +
        `<span>${escapeHtml(text)}</span>` +
        '</label>'
      )
    })
    .join('')
  return `<div class="qz-options">${items}</div>`
}

function renderInput(question: QuizQuestion, index: number): string {
  const name = `q${index}`
  switch (question.type) {
    case 'single':
    case 'multiple':
      return renderOptions(question, index)
    case 'judge':
      return (
        '<div class="qz-options">' +
        `<label class="qz-option"><input type="radio" name="${name}" value="true"><span>正确</span></label>` +
        `<label class="qz-option"><input type="radio" name="${name}" value="false"><span>错误</span></label>` +
        '</div>'
      )
    case 'fill':
      return `<input class="qz-fill" type="text" name="${name}" autocomplete="off" placeholder="请在此填写答案">`
    case 'short':
      return `<textarea class="qz-short" name="${name}" rows="4" placeholder="请在此写下你的回答（本题由你对照参考答案自行核对）"></textarea>`
    default:
      return ''
  }
}

function renderQuestion(question: QuizQuestion, index: number): string {
  const type = question.type
  const typeLabel = TYPE_LABELS[type] ?? '题目'
  const stem = question.stem === null || question.stem === undefined ? '' : String(question.stem)
  const answer =
    question.answer === null || question.answer === undefined ? '' : String(question.answer)
  const explanation =
    question.explanation === null || question.explanation === undefined
      ? ''
      : String(question.explanation)
  const sourceIds = (Array.isArray(question.sourceBlockIds) ? question.sourceBlockIds : []).filter(
    (id): id is string => typeof id === 'string' && id.length > 0
  )
  const sources =
    sourceIds.length > 0
      ? sourceIds.map((id) => `<code class="qz-source-id">${escapeHtml(id)}</code>`).join(' ')
      : '<span class="qz-source-empty">（无）</span>'
  const sourceUrls = (Array.isArray(question.sourceUrls) ? question.sourceUrls : []).filter(
    (url): url is string => typeof url === 'string' && /^https?:\/\//i.test(url)
  )
  const sourceLinks =
    sourceUrls.length > 0
      ? `<p class="qz-line qz-source-line"><span class="qz-label">来源网页：</span>${sourceUrls
          .map((url) => `<a href="${escapeHtml(url)}" rel="noreferrer" target="_blank">${escapeHtml(url)}</a>`)
          .join(' ')}</p>`
      : ''

  const manualNote =
    type === 'short'
      ? '<p class="qz-manual-note">简答题不计入自动评分，提交后请对照参考答案自行核对。</p>'
      : ''

  const explanationHtml = explanation
    ? `<p class="qz-line qz-explanation"><span class="qz-label">解析：</span>${escapeHtml(explanation)}</p>`
    : ''

  return (
    `<section class="qz-card" data-question="${index}" data-type="${escapeHtml(type)}">` +
    '<div class="qz-head">' +
    `<span class="qz-index">第 ${index + 1} 题</span>` +
    `<span class="qz-type">${escapeHtml(typeLabel)}</span>` +
    '</div>' +
    `<p class="qz-stem">${escapeHtml(stem)}</p>` +
    renderInput(question, index) +
    manualNote +
    `<div class="qz-result" data-result="${index}" hidden>` +
    '<p class="qz-verdict" data-role="verdict"></p>' +
    `<p class="qz-line qz-reference"><span class="qz-label">参考答案：</span><span class="qz-ref-text">${escapeHtml(answer)}</span></p>` +
    explanationHtml +
    `<p class="qz-line qz-source-line"><span class="qz-label">来源块：</span>${sources}</p>` +
    sourceLinks +
    '</div>' +
    '</section>'
  )
}

const STYLES = String.raw`
:root { color-scheme: light; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  margin: 0;
  background: #f3f5f8;
  color: #1f2328;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif;
  line-height: 1.7;
  font-size: 16px;
}
.qz-page { max-width: 860px; margin: 0 auto; padding: 32px 20px 64px; }
.qz-header { margin-bottom: 22px; }
.qz-title { margin: 0 0 8px; font-size: 1.6rem; line-height: 1.35; word-break: break-word; }
.qz-meta { margin: 0; color: #6b7280; font-size: 0.9rem; word-break: break-word; }
.qz-summary {
  margin: 0 0 18px;
  padding: 14px 18px;
  border-radius: 12px;
  background: #e7f0ff;
  border: 1px solid #bcd4ff;
  color: #1e3a8a;
  font-weight: 700;
  white-space: pre-wrap;
  word-break: break-word;
}
.qz-card {
  background: #fff;
  border: 1px solid #e3e8ef;
  border-radius: 12px;
  padding: 20px 22px;
  margin: 0 0 18px;
  break-inside: avoid;
  page-break-inside: avoid;
}
.qz-head { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.qz-index { font-weight: 700; color: #2b6cb0; }
.qz-type {
  font-size: 0.78rem;
  padding: 1px 9px;
  border-radius: 999px;
  background: #eaf2ff;
  color: #2b6cb0;
  white-space: nowrap;
}
.qz-stem { margin: 0 0 12px; font-weight: 600; white-space: pre-wrap; word-break: break-word; }
.qz-options { display: grid; gap: 8px; }
.qz-option {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  border: 1px solid #e3e8ef;
  border-radius: 8px;
  cursor: pointer;
  white-space: pre-wrap;
  word-break: break-word;
}
.qz-option:hover { border-color: #93c5fd; background: #f8fbff; }
.qz-option input { margin-top: 5px; flex: none; }
.qz-fill, .qz-short {
  width: 100%;
  font: inherit;
  color: inherit;
  padding: 10px 12px;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  background: #fff;
}
.qz-short { min-height: 96px; resize: vertical; }
.qz-manual-note {
  margin: 10px 0 0;
  padding: 8px 12px;
  font-size: 0.88rem;
  color: #92400e;
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: 8px;
  white-space: pre-wrap;
  word-break: break-word;
}
.qz-result {
  margin-top: 14px;
  padding: 12px 14px;
  border: 1px solid #e3e8ef;
  border-radius: 8px;
  background: #f8fafc;
}
.qz-verdict { margin: 0 0 8px; font-weight: 700; white-space: pre-wrap; word-break: break-word; }
.qz-card.qz-correct { border-color: #86efac; }
.qz-card.qz-correct .qz-verdict { color: #15803d; }
.qz-card.qz-wrong { border-color: #fca5a5; }
.qz-card.qz-wrong .qz-verdict { color: #b91c1c; }
.qz-card.qz-manual .qz-verdict { color: #92400e; }
.qz-section {
  margin: 22px 0 10px;
  padding: 8px 12px;
  border-left: 4px solid #2b6cb0;
  background: #eef4ff;
  font-size: 1.05rem;
  line-height: 1.4;
  break-after: avoid;
  page-break-after: avoid;
}
.qz-line { margin: 4px 0; white-space: pre-wrap; word-break: break-word; }
.qz-source-line a { color: #2563eb; word-break: break-all; }
.qz-label { font-weight: 600; color: #475569; }
.qz-source-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.82rem;
  background: #eef2f7;
  border-radius: 5px;
  padding: 1px 7px;
  word-break: break-all;
}
.qz-source-empty { color: #6b7280; }
.qz-actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 22px; }
.qz-btn {
  font: inherit;
  font-weight: 600;
  padding: 10px 22px;
  border-radius: 9px;
  border: 1px solid #cbd5e1;
  background: #fff;
  color: #1f2328;
  cursor: pointer;
}
.qz-btn:hover { background: #f1f5f9; }
.qz-btn-primary { background: #2563eb; border-color: #2563eb; color: #fff; }
.qz-btn-primary:hover { background: #1d4ed8; }
@media print {
  body { background: #fff; font-size: 12pt; }
  .qz-page { max-width: none; padding: 0; }
  .qz-actions, .qz-btn, .qz-no-print { display: none !important; }
  .qz-card {
    border: 1px solid #999;
    border-radius: 0;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .qz-title, .qz-head { break-after: avoid; page-break-after: avoid; }
}
`

const APP_SCRIPT = String.raw`
(function () {
  'use strict';

  var dataNode = document.getElementById('quiz-data');
  if (!dataNode) return;
  var payload;
  try {
    payload = JSON.parse(dataNode.textContent || '{}');
  } catch (error) {
    return;
  }
  var questions = Array.isArray(payload.questions) ? payload.questions : [];

  var MULTI_SEPARATOR = /[,，、;；|｜\n]/;
  var FILL_SEPARATOR = /[|｜；;]/;
  var JUDGE_TRUE = ['true', 't', 'yes', 'y', '1', '正确', '对', '是', '√', '✓'];
  var JUDGE_FALSE = ['false', 'f', 'no', 'n', '0', '错误', '错', '否', '×', '✗', '✘', 'x'];

  function normalizeText(value) {
    return String(value).trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function parseJudgeValue(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value !== 'string' && typeof value !== 'number') return void 0;
    var normalized = normalizeText(String(value));
    if (JUDGE_TRUE.indexOf(normalized) >= 0) return true;
    if (JUDGE_FALSE.indexOf(normalized) >= 0) return false;
    return void 0;
  }

  function normalizeJudgeValue(value) {
    var parsed = parseJudgeValue(value);
    if (parsed !== void 0) return parsed ? 'true' : 'false';
    return normalizeText(value);
  }

  function splitMultipleAnswer(text) {
    return String(text).split(MULTI_SEPARATOR).map(function (part) {
      return part.trim();
    }).filter(Boolean);
  }

  function answerAsText(answer) {
    if (Array.isArray(answer)) return answer.length === 1 ? String(answer[0]) : answer.join(', ');
    return String(answer);
  }

  function answerParts(answer) {
    if (Array.isArray(answer)) {
      return answer.map(function (item) { return String(item); });
    }
    return splitMultipleAnswer(String(answer));
  }

  function gradeOne(question, userAnswer) {
    if (question.type === 'short') return { correct: null, needsManual: true };
    if (userAnswer === void 0) return { correct: false, needsManual: false };

    if (question.type === 'single') {
      var expected = normalizeText(question.answer);
      var actual = normalizeText(answerAsText(userAnswer));
      return { correct: expected.length > 0 && expected === actual, needsManual: false };
    }

    if (question.type === 'multiple') {
      var expectedSet = new Set();
      splitMultipleAnswer(question.answer).forEach(function (part) {
        var normalized = normalizeText(part);
        if (normalized) expectedSet.add(normalized);
      });
      var actualSet = new Set();
      answerParts(userAnswer).forEach(function (part) {
        var normalized = normalizeText(part);
        if (normalized) actualSet.add(normalized);
      });
      var sameSize = expectedSet.size === actualSet.size;
      var allPresent = true;
      expectedSet.forEach(function (part) {
        if (!actualSet.has(part)) allPresent = false;
      });
      return {
        correct: expectedSet.size > 0 && sameSize && allPresent,
        needsManual: false
      };
    }

    if (question.type === 'judge') {
      var expectedJudge = normalizeJudgeValue(question.answer);
      var actualJudge = normalizeJudgeValue(answerAsText(userAnswer));
      return {
        correct: expectedJudge.length > 0 && expectedJudge === actualJudge,
        needsManual: false
      };
    }

    if (question.type === 'fill') {
      var actualFill = normalizeText(answerAsText(userAnswer));
      var alternatives = String(question.answer).split(FILL_SEPARATOR).map(function (part) {
        return normalizeText(part);
      }).filter(Boolean);
      var accepted = alternatives.length > 0 ? alternatives : [normalizeText(question.answer)];
      return {
        correct: actualFill.length > 0 && accepted.indexOf(actualFill) >= 0,
        needsManual: false
      };
    }

    return { correct: null, needsManual: true };
  }

  function gradeAll(answers) {
    var details = [];
    for (var i = 0; i < questions.length; i++) details.push(gradeOne(questions[i], answers[i]));
    var autoGraded = 0;
    var correct = 0;
    for (var j = 0; j < details.length; j++) {
      if (!details[j].needsManual) {
        autoGraded += 1;
        if (details[j].correct === true) correct += 1;
      }
    }
    var score = autoGraded > 0 ? Math.round((correct / autoGraded) * 100) : 0;
    return {
      total: questions.length,
      autoGraded: autoGraded,
      correct: correct,
      score: score,
      details: details
    };
  }

  var form = document.getElementById('quiz-form');
  var summary = document.getElementById('quiz-summary');
  if (!form || !summary) return;

  function collectAnswers() {
    var answers = [];
    for (var i = 0; i < questions.length; i++) {
      var type = questions[i].type;
      var name = 'q' + i;
      var nodes = form.querySelectorAll('input[name="' + name + '"]');
      if (type === 'multiple') {
        var picked = [];
        for (var j = 0; j < nodes.length; j++) {
          if (nodes[j].checked) picked.push(nodes[j].value);
        }
        answers.push(picked);
      } else if (type === 'single' || type === 'judge') {
        var chosen = void 0;
        for (var k = 0; k < nodes.length; k++) {
          if (nodes[k].checked) {
            chosen = nodes[k].value;
            break;
          }
        }
        answers.push(chosen);
      } else if (type === 'fill' || type === 'short') {
        var field = form.querySelector(
          'textarea[name="' + name + '"], input[name="' + name + '"]'
        );
        answers.push(field && typeof field.value === 'string' ? field.value : '');
      } else {
        answers.push(void 0);
      }
    }
    return answers;
  }

  function markResult(index, detail) {
    var card = form.querySelector('[data-question="' + index + '"]');
    var result = form.querySelector('[data-result="' + index + '"]');
    var verdict = result ? result.querySelector('[data-role="verdict"]') : null;
    if (result) {
      if (verdict) {
        if (detail.needsManual) {
          verdict.textContent = '需人工核对：本题不计入自动评分，请对照参考答案自行核对。';
        } else if (detail.correct) {
          verdict.textContent = '回答正确';
        } else {
          verdict.textContent = '回答错误';
        }
      }
      result.hidden = false;
    }
    if (card) {
      card.classList.remove('qz-correct', 'qz-wrong', 'qz-manual');
      if (detail.needsManual) card.classList.add('qz-manual');
      else if (detail.correct) card.classList.add('qz-correct');
      else card.classList.add('qz-wrong');
    }
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var grade = gradeAll(collectAnswers());
    var manualCount = 0;
    for (var i = 0; i < questions.length; i++) {
      if (grade.details[i].needsManual) manualCount += 1;
      markResult(i, grade.details[i]);
    }
    var text =
      '总分：' + grade.score + ' 分（自动判分 ' + grade.autoGraded + ' 题，答对 ' +
      grade.correct + ' 题）';
    if (manualCount > 0) {
      text += '；另有 ' + manualCount + ' 道简答题需人工核对，不计入自动总分。';
    }
    summary.textContent = text;
    summary.hidden = false;
  });

  var resetButton = document.getElementById('quiz-reset');
  if (resetButton) {
    resetButton.addEventListener('click', function () {
      form.reset();
      summary.textContent = '';
      summary.hidden = true;
      var results = form.querySelectorAll('[data-result]');
      for (var i = 0; i < results.length; i++) {
        results[i].hidden = true;
        var verdict = results[i].querySelector('[data-role="verdict"]');
        if (verdict) verdict.textContent = '';
      }
      var cards = form.querySelectorAll('[data-question]');
      for (var j = 0; j < cards.length; j++) {
        cards[j].classList.remove('qz-correct', 'qz-wrong', 'qz-manual');
      }
    });
  }

  var printButton = document.getElementById('quiz-print');
  if (printButton) {
    printButton.addEventListener('click', function () {
      window.print();
    });
  }
})();
`

/**
 * Render a quiz as a complete, self-contained, offline HTML5 document.
 *
 * @param quiz     generated quiz; all rendered fields are HTML-escaped
 * @param options  optional title override and generated timestamp
 */
export function renderQuizHtml(
  quiz: Quiz,
  options?: { title?: string; generatedAt?: string }
): string {
  const questions = Array.isArray(quiz.questions) ? quiz.questions : []
  const noteTitle =
    quiz.noteTitle === null || quiz.noteTitle === undefined ? '' : String(quiz.noteTitle)
  const defaultTitle = `《${noteTitle}》自测卷`
  const title =
    options?.title !== undefined && options.title.trim() !== '' ? options.title : defaultTitle
  const generatedAt =
    options?.generatedAt !== undefined
      ? options.generatedAt
      : quiz.createdAt === null || quiz.createdAt === undefined
        ? ''
        : String(quiz.createdAt)

  const payload = {
    questions: questions.map((question) => ({
      type: question.type,
      answer: question.answer
    }))
  }

  let lastSection = ''
  const cards = questions
    .map((question, index) => {
      const section = typeof question.section === 'string' ? question.section.trim() : ''
      const heading =
        section.length > 0 && section !== lastSection
          ? `<h2 class="qz-section">${escapeHtml(section)}</h2>`
          : ''
      if (section) lastSection = section
      return heading + renderQuestion(question, index)
    })
    .join('')

  const summary = '<p class="qz-summary" id="quiz-summary" hidden></p>'
  const form =
    '<form id="quiz-form" novalidate>' +
    cards +
    '<div class="qz-actions">' +
    '<button class="qz-btn qz-btn-primary" type="submit" id="quiz-submit">提交答案</button>' +
    '<button class="qz-btn" type="button" id="quiz-reset">重新作答</button>' +
    '<button class="qz-btn" type="button" id="quiz-print">打印</button>' +
    '</div>' +
    '</form>'

  const csp =
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
    "base-uri 'none'; form-action 'none'"

  return (
    '<!DOCTYPE html>' +
    '<html lang="zh-CN">' +
    '<head>' +
    '<meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<title>${escapeHtml(title)}</title>` +
    `<style>${STYLES}</style>` +
    '</head>' +
    '<body>' +
    '<main class="qz-page">' +
    '<header class="qz-header">' +
    `<h1 class="qz-title">${escapeHtml(title)}</h1>` +
    `<p class="qz-meta">生成时间：<time datetime="${escapeHtml(generatedAt)}">${escapeHtml(generatedAt)}</time> · 共 ${questions.length} 题</p>` +
    '</header>' +
    summary +
    form +
    `<script type="application/json" id="quiz-data">${safeJsonForScript(payload)}</script>` +
    `<script>${APP_SCRIPT}</script>` +
    '</main>' +
    '</body>' +
    '</html>'
  )
}
