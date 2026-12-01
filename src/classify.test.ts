import { expect, it, vi } from 'vitest'
import type { Backend, ChoiceAnswer } from './backend.js'
import { classifyPage, criterionFor, familyOf, firstListCriteria, membersOf, type Criteria } from './classify.js'
import { score, summarize } from './score.js'

const criteria: Criteria = {
  'form-1040': { id: 'form-1040', label: 'Form 1040', title: '', pageCount: 2 },
  'form-5471': { id: 'form-5471', label: 'Form 5471', title: 'Information return', pageCount: 6 },
  'form-5471-schedule-j': {
    id: 'form-5471-schedule-j', label: 'Schedule J', title: 'Accumulated earnings', pageCount: 1,
    parent: 'form-5471', boxes: ['Opening balance'], notFor: ['Schedule H'],
  },
}
const sample = ['Croft Manor fixture. Reference description and numbered balance entries.']
const answer = (choice: string, probabilities: Record<string, number>): ChoiceAnswer => ({
  choice, probabilities, confidence: probabilities[choice],
})

it('groups rare schedules by family and preserves the leaf criteria', () => {
  const unsorted = Object.fromEntries(Object.entries(criteria).reverse())
  expect(familyOf('form-5471-schedule-j', criteria)).toBe('form-5471')
  expect(familyOf('form-1040', criteria)).toBe('form-1040')
  expect(membersOf('form-5471', unsorted)).toEqual(['form-5471', 'form-5471-schedule-j'])
  expect(Object.keys(firstListCriteria(unsorted))).toEqual(['form-1040', 'form-5471', 'not_in_this_list'])
  expect(criterionFor(criteria['form-5471-schedule-j'])).toEqual({
    what: 'Schedule J — Accumulated earnings', examples: ['Opening balance'], not_for: 'Not Schedule H',
  })
})

it('resolves a blank page without a backend call', async () => {
  const ask = vi.fn<Backend['ask']>()
  const result = await classifyPage(['Intentionally left blank'], { backend: { ask }, criteria })
  expect(result).toMatchObject({ form: 'blank', kind: 'blank', gated: true, calls: 0, inputTokens: 0 })
  expect(ask).not.toHaveBeenCalled()
})

it('uses supplied criteria for an ordinary page and scores a wrong form strictly', async () => {
  const firstList = { 'form-1040': { what: 'Fixture criterion' } }
  const ask = vi.fn<Backend['ask']>().mockResolvedValue({
    answers: { kind: answer('form_page', { form_page: 0.98 }), form: answer('form-1040', { 'form-1040': 0.92 }) },
    inputTokens: 80,
  })
  const result = await classifyPage(sample, { backend: { ask }, criteria, firstList, gate: 0.9 })
  expect(ask.mock.calls[0][1].form.criteria).toEqual(firstList)
  expect(result).toMatchObject({ form: 'form-1040', kind: 'form_page', gated: true, calls: 1, inputTokens: 80 })
  expect(score('form-1040', result)).toMatchObject({ wrong: false, strict: true })
  expect(score('form-1040', result, 0.9)).toMatchObject({ wrong: false, strict: false })
  expect(score('form-5471', result, 0.9)).toMatchObject({ wrong: true, strict: true })
})

it('uses the lower confidence across a family and schedule, and totals both calls', async () => {
  const ask = vi.fn<Backend['ask']>()
    .mockResolvedValueOnce({
      answers: {
        kind: answer('instructions', { instructions: 0.96 }),
        form: answer('form-5471', { 'form-5471': 0.97, 'form-1040': 0.02 }),
      },
      inputTokens: 110,
    })
    .mockResolvedValueOnce({
      answers: { sub: answer('not_in_this_list', { not_in_this_list: 0.6, 'form-5471-schedule-j': 0.4 }) },
      inputTokens: 30,
    })
  const result = await classifyPage(sample, { backend: { ask }, criteria })
  expect(ask.mock.calls[1][1].sub.criteria['form-5471-schedule-j'].examples).toEqual(['Opening balance'])
  expect(result).toMatchObject({
    form: 'form-5471-schedule-j', kind: 'instructions', formConfidence: 0.4, kindConfidence: 0.96,
    stepConfidences: [0.97, 0.4], gated: false, calls: 2, inputTokens: 140,
  })
  expect(summarize([])).toMatchObject({ pages: 0, strictRate: 0, calls: 0, estCostUsd: 0 })
  expect(summarize([score('form-5471-schedule-j', result)], 1)).toEqual({
    pages: 1, wrong: 0, strict: 1, strictRate: 1, calls: 2, inputTokens: 140, estCostUsd: 0.00014,
  })
})
