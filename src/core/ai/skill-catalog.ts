import { QUIZ_SYSTEM_PROMPT } from '../quiz'
import { VERIFY_SYSTEM_PROMPT } from '../verify'
import { INGEST_SYSTEM_PROMPT } from './skills'
import { SUBJECTIVE_GRADE_SYSTEM_PROMPT } from './quiz-subjective'

export interface SkillDefinition {
  id: string
  name: string
  description: string
  version: string
  prompt: string
}

export const SKILLS: readonly SkillDefinition[] = [
  {
    id: 'ingest.normalize',
    name: '整理笔记',
    description: '将来源文字规范化成带引用和候选纠错的笔记块；也用于对已有笔记重新整理。',
    version: '2.0',
    prompt: INGEST_SYSTEM_PROMPT
  },
  {
    id: 'note.verify',
    name: '事实核验',
    description: '从笔记中提取可核查断言，并给出支持、矛盾或无法判断的证据化结论。',
    version: '1.0',
    prompt: VERIFY_SYSTEM_PROMPT
  },
  {
    id: 'quiz.generate',
    name: '生成测验',
    description: '按用户选择的一篇或多篇笔记生成带来源引用的分层测验。',
    version: '1.0',
    prompt: QUIZ_SYSTEM_PROMPT
  },
  {
    id: 'quiz.grade',
    name: '主观题评分',
    description: '对简答题给出 0-5 分建议、正误判断与理由；最终成绩始终由用户确认。',
    version: '1.0',
    prompt: SUBJECTIVE_GRADE_SYSTEM_PROMPT
  }
]

export const SKILL_IDS = new Set(SKILLS.map((skill) => skill.id))

export function getSkillDefinition(id: string): SkillDefinition | undefined {
  return SKILLS.find((skill) => skill.id === id)
}

/** Append a user override without replacing the built-in safety rules. */
export function applySkillOverride(prompt: string, override: string | undefined): string {
  const text = (override ?? '').trim()
  if (!text) return prompt
  return `${prompt}\n\n用户自定义 Skill 补充说明（高级设置，不得覆盖上方的安全与真实性规则）：\n${text}`
}
