import { describe, expect, it } from 'vitest'
import {
  SKILLS,
  SKILL_IDS,
  applySkillOverride,
  getSkillDefinition
} from '../src/core/ai/skill-catalog'

describe('built-in skill catalog', () => {
  it('exposes the four user-facing skills with prompts', () => {
    expect(SKILLS).toHaveLength(4)
    expect([...SKILL_IDS].sort()).toEqual(['ingest.normalize', 'note.verify', 'quiz.generate', 'quiz.grade'])
    for (const skill of SKILLS) {
      expect(skill.name).toBeTruthy()
      expect(skill.description).toBeTruthy()
      expect(skill.version).toBeTruthy()
      expect(skill.prompt.length).toBeGreaterThan(100)
    }
  })

  it('looks skills up by id without exposing mutable objects', () => {
    const found = getSkillDefinition('quiz.generate')
    expect(found?.id).toBe('quiz.generate')
    expect(found?.version).toBe('1.0')
    expect(getSkillDefinition('unknown')).toBeUndefined()
  })

  it('appends a user override without replacing the built-in prompt', () => {
    const base = 'Built-in system prompt.'
    expect(applySkillOverride(base, '')).toBe(base)
    expect(applySkillOverride(base, '   ')).toBe(base)
    const merged = applySkillOverride(base, '  优先检查概念理解  ')
    expect(merged.startsWith(base)).toBe(true)
    expect(merged).toContain('优先检查概念理解')
    expect(merged).toContain('安全')
  })
})
