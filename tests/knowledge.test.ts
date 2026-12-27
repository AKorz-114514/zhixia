import { describe, expect, it } from 'vitest'
import {
  knowledgePointDisplay,
  knowledgePointLines,
  mergeKnowledgePoints,
  parseKnowledgePoint
} from '../src/core/knowledge'
import type { KnowledgePointRef } from '../src/core/types'

describe('knowledge point parsing', () => {
  it('turns a breadcrumb into a leaf name and normalized path', () => {
    expect(parseKnowledgePoint(' 数学 / 函数 /  导数 ')).toEqual({
      name: '导数',
      path: '数学 / 函数 / 导数'
    })
  })

  it('accepts other common path separators', () => {
    expect(parseKnowledgePoint('数学>函数>单调性')).toEqual({
      name: '单调性',
      path: '数学 / 函数 / 单调性'
    })
    expect(parseKnowledgePoint('数学→函数→单调性')).toEqual({
      name: '单调性',
      path: '数学 / 函数 / 单调性'
    })
  })

  it('keeps a single-level point name without inventing a path', () => {
    expect(parseKnowledgePoint('三角函数')).toEqual({ name: '三角函数' })
  })

  it('ignores empty input', () => {
    expect(parseKnowledgePoint('   ')).toBeNull()
    expect(parseKnowledgePoint(' / ')).toBeNull()
  })
})

describe('knowledge point merging', () => {
  let counter = 0
  const makeId = () => `kp_new_${++counter}`

  it('merges duplicate leaf names into a multi-path point', () => {
    const next = mergeKnowledgePoints(
      [],
      '数学 / 函数 / 导数\n数学 / 单调性 / 导数\n三角函数',
      makeId
    )
    expect(next).toEqual([
      {
        id: 'kp_new_1',
        name: '导数',
        paths: ['数学 / 函数 / 导数', '数学 / 单调性 / 导数']
      },
      { id: 'kp_new_2', name: '三角函数' }
    ])
  })

  it('preserves ids and confidence for existing names', () => {
    const existing: KnowledgePointRef[] = [
      { id: 'kp_old', name: '导数', paths: ['数学 / 函数 / 导数'], confidence: 0.8 },
      { id: 'kp_drop', name: '旧知识点' }
    ]
    const next = mergeKnowledgePoints(existing, '数学 / 函数 / 导数\n数学 / 单调性 / 导数', makeId)
    expect(next).toEqual([
      {
        id: 'kp_old',
        name: '导数',
        confidence: 0.8,
        paths: ['数学 / 函数 / 导数', '数学 / 单调性 / 导数']
      }
    ])
  })

  it('drops paths when an existing point is rewritten as a name-only line', () => {
    const existing: KnowledgePointRef[] = [
      { id: 'kp_old', name: '导数', paths: ['数学 / 函数 / 导数'] }
    ]
    expect(mergeKnowledgePoints(existing, '导数', makeId)).toEqual([
      { id: 'kp_old', name: '导数' }
    ])
  })

  it('clears the list when the editor text is empty', () => {
    const existing: KnowledgePointRef[] = [{ id: 'kp_old', name: '导数' }]
    expect(mergeKnowledgePoints(existing, '  \n ', makeId)).toEqual([])
  })
})

describe('knowledge point display helpers', () => {
  const points: KnowledgePointRef[] = [
    { id: 'kp_1', name: '导数', paths: ['数学 / 函数 / 导数', '数学 / 单调性 / 导数'] },
    { id: 'kp_2', name: '三角函数' }
  ]

  it('shows every breadcrumb in the editor, with a name-only fallback', () => {
    expect(knowledgePointLines(points)).toEqual([
      '数学 / 函数 / 导数',
      '数学 / 单调性 / 导数',
      '三角函数'
    ])
  })

  it('shows every breadcrumb in the reader', () => {
    expect(knowledgePointDisplay(points)).toBe(
      '数学 / 函数 / 导数；数学 / 单调性 / 导数；三角函数'
    )
  })
})
