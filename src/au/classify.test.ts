import { describe, expect, it, vi } from 'vitest'
import type { Backend, ChoiceAnswer } from '../backend.js'
import { AU_TYPES } from './catalogue.js'
import { classifyAuPage, classifyAuRules, type AuPage } from './classify.js'
import { validatePages, retryAuDocumentsWithPaddle } from './input.js'

const invoice: AuPage = { page: 1, text: 'Tax invoice\nGST 10\nTotal due 110', extraction: 'native' }
function answer(choice = 'tax-invoice', confidence = 0.98): ChoiceAnswer {
  const keys = [...AU_TYPES, 'unknown', 'ambiguous']
  return { choice, confidence, probabilities: Object.fromEntries(keys.map(k => [k, k === choice ? confidence : (1 - confidence) / (keys.length - 1)])) }
}
// The mock is a property, not a Backend method, so tests can read its calls.
function backend(a: unknown) {
  return { ask: vi.fn(() => Promise.resolve({ answers: { document: a as ChoiceAnswer }, inputTokens: 100 })) }
}
const authorised = (b: Backend) => ({ backend: b, allowModelProcessing: true })

describe('Australian review contract', () => {
  it('keeps native batches unchanged without starting a runtime', async () => {
    const pages = [invoice]
    const result = await retryAuDocumentsWithPaddle([{ file: 'native.pdf', pages }], { python: 'missing-python', models: 'missing-models' })
    expect(result[0]).toBe(pages)
  })
  it('bounds batch size and validates all page lists before starting OCR', async () => {
    const options = { python: 'missing-python', models: 'missing-models' }
    await expect(retryAuDocumentsWithPaddle([], options)).rejects.toThrow('1 and 50')
    await expect(retryAuDocumentsWithPaddle(Array.from({ length: 51 }, () => ({ file: 'scan.pdf', pages: [invoice] })), options)).rejects.toThrow('1 and 50')
    const pages: AuPage[] = Array.from({ length: 500 }, (_, i) => ({ ...invoice, page: i + 1, extraction: 'needs_ocr' }))
    await expect(retryAuDocumentsWithPaddle([{ file: 'a.pdf', pages }, { file: 'b.pdf', pages: pages.slice(0, 1) }], options)).rejects.toThrow('500 pages')
    await expect(retryAuDocumentsWithPaddle([{ file: 'a.pdf', pages: [invoice, invoice] }], options)).rejects.toThrow('unique')
  })
  it('uses reliable OCR evidence while retaining low-confidence warnings and blocking model calls', async () => {
    const b = backend(answer())
    const page: AuPage = { ...invoice, extraction: 'ocr', text: invoice.text + '\nFooter',
      warnings: ['paddle_low_confidence_lines'], ocrLineConfidence: [0.99, 0.99, 0.99, 0.2] }
    expect(await classifyAuPage(page, authorised(b))).toMatchObject({ documentType: 'tax-invoice',
      warnings: ['paddle_low_confidence_lines'], requiresReview: true, calls: 0 })
    expect(b.ask).not.toHaveBeenCalled()
    expect(classifyAuRules({ ...page, ocrLineConfidence: undefined }).documentType).toBe('unreadable')
    expect(classifyAuRules({ ...page, warnings: ['another_warning'] }).documentType).toBe('unreadable')
  })
  it('validates line confidence alignment and values', () => {
    for (const ocrLineConfidence of [[0.9], [0.9, NaN, 0.9], [0.9, -1, 0.9], [0.9, 2, 0.9]]) {
      expect(() => classifyAuRules({ ...invoice, extraction: 'ocr', ocrLineConfidence })).toThrow('Invalid page')
    }
  })
  it('skips resolved pages only in uncertain mode', async () => {
    const b = backend(answer())
    expect(await classifyAuPage(invoice, { backend: b, modelPolicy: 'uncertain' })).toMatchObject({ calls: 0, documentType: 'tax-invoice' })
    expect(b.ask).not.toHaveBeenCalled()
    await classifyAuPage(invoice, { ...authorised(b), modelPolicy: 'compare' })
    expect(b.ask).toHaveBeenCalledTimes(1)
  })
  it('keeps recognised requests and instructions away from the model in uncertain mode', async () => {
    const b = backend(answer())
    const page = { ...invoice, text: 'Please send a tax invoice\nGST and total due' }
    expect(await classifyAuPage(page, { ...authorised(b), modelPolicy: 'uncertain' }))
      .toMatchObject({ documentType: 'unknown', reason: 'context_only_or_instructions', calls: 0 })
    expect(b.ask).not.toHaveBeenCalled()
    await classifyAuPage(page, authorised(b))
    expect(b.ask).toHaveBeenCalledTimes(1)
  })
  it('requires authorisation and calls the model for unresolved pages in uncertain mode', async () => {
    const b = backend(answer('unknown'))
    const page = { ...invoice, text: 'Unlisted document' }
    await expect(classifyAuPage(page, { backend: b, modelPolicy: 'uncertain' })).rejects.toThrow('authorisation')
    expect(await classifyAuPage(page, { ...authorised(b), modelPolicy: 'uncertain' })).toMatchObject({ calls: 1, documentType: 'unknown' })
  })
  it('recognises sparse evidence without treating it as blank or assigning invented confidence', () => {
    expect(classifyAuRules(invoice)).toMatchObject({ documentType: 'tax-invoice', confidence: null, requiresReview: true })
  })
  it.each(['', '  \n'])('routes missing extraction for review', text => {
    expect(classifyAuRules({ ...invoice, text }).documentType).toBe('unreadable')
  })
  it.each(['needs_ocr', 'failed'] as const)('does not classify extraction marked %s', extraction => {
    expect(classifyAuRules({ ...invoice, extraction }).documentType).toBe('unreadable')
  })
  it('preserves OCR warnings and prevents a model call', async () => {
    const b = backend(answer())
    expect(await classifyAuPage({ ...invoice, extraction: 'ocr', warnings: ['low confidence'] }, authorised(b)))
      .toMatchObject({ documentType: 'unreadable', warnings: ['low confidence'], calls: 0 })
    expect(b.ask).not.toHaveBeenCalled()
  })
  it('returns ambiguous for a combined paid invoice and receipt', async () => {
    const combined = { ...invoice, text: invoice.text + '\nPayment receipt\nPaid by card' }
    const r = classifyAuRules(combined)
    expect(r.documentType).toBe('ambiguous')
    expect(r.candidates).toEqual(['tax-invoice', 'receipt'])
    expect(await classifyAuPage(combined, authorised(backend(answer('unknown'))))).toMatchObject({
      documentType: 'ambiguous', reason: 'conflicting_category_evidence', calls: 1,
    })
  })
  it('keeps the rules\' ambiguity when the model step fails', async () => {
    const combined = { ...invoice, text: invoice.text + '\nPayment receipt\nPaid by card' }
    const failing: Backend = { ask: () => Promise.reject(new Error('down')) }
    expect(await classifyAuPage(combined, authorised(failing))).toMatchObject({ documentType: 'ambiguous', reason: 'model_unavailable', candidates: ['tax-invoice', 'receipt'] })
    expect(await classifyAuPage(combined, authorised(backend({})))).toMatchObject({ documentType: 'ambiguous', reason: 'invalid_model_response' })
    expect(await classifyAuPage({ ...combined, text: combined.text + '\n' + 'x'.repeat(20_001) }, authorised(backend(answer()))))
      .toMatchObject({ documentType: 'ambiguous', reason: 'model_input_too_long', calls: 0 })
  })
  it('abstains when the provider cut the page to its context limit', async () => {
    const b: Backend = { ask: () => Promise.resolve({ answers: { document: answer() }, inputTokens: 1024, truncated: true }) }
    expect(await classifyAuPage(invoice, authorised(b))).toMatchObject({ documentType: 'unknown', reason: 'model_input_truncated', calls: 1, inputTokens: 1024 })
  })
  it.each(['Receipt\nNOT PAID\nTotal 110', 'Receipt\nNot yet paid\nPayment method: card', 'Receipt\nPayment not received\nTotal 110'])('does not treat negated payment as receipt evidence', text => {
    expect(classifyAuRules({ ...invoice, text }).documentType).toBe('unknown')
  })
  it.each(['Instructions for completing a tax invoice\nGST and total due', 'Please send a tax invoice\nGST and total due'])('does not classify instructions as the referenced document', text => {
    expect(classifyAuRules({ ...invoice, text }).documentType).toBe('unknown')
  })
  it('does not leak document contents into its manifest', () => {
    const r = classifyAuRules({ ...invoice, text: invoice.text + '\nSYNTHETIC_PERSON_MARKER' })
    expect(JSON.stringify(r)).not.toContain('SYNTHETIC_PERSON_MARKER')
    expect(r.textSha256).toMatch(/^[a-f0-9]{64}$/)
  })
  it('requires authorisation before model processing', async () => {
    const b = backend(answer())
    await expect(classifyAuPage(invoice, { backend: b })).rejects.toThrow('authorisation')
    expect(b.ask).not.toHaveBeenCalled()
  })
  it('preserves a high-confidence unknown answer', async () => {
    const r = await classifyAuPage(invoice, authorised(backend(answer('unknown'))))
    expect(r).toMatchObject({ documentType: 'unknown', confidence: 0.98, requiresReview: true })
  })
  it('keeps confident model suggestions subject to review', async () => {
    expect(await classifyAuPage(invoice, authorised(backend(answer()))))
      .toMatchObject({ documentType: 'tax-invoice', requiresReview: true, calls: 1, inputTokens: 100 })
  })
  it('abstains below the gate', async () => {
    expect(await classifyAuPage(invoice, authorised(backend(answer('tax-invoice', 0.7)))))
      .toMatchObject({ documentType: 'unknown', reason: 'below_model_gate' })
  })
  it('surfaces disagreement rather than overriding evidence', async () => {
    expect(await classifyAuPage(invoice, authorised(backend(answer('receipt')))))
      .toMatchObject({ documentType: 'ambiguous', reason: 'model_rule_disagreement' })
  })
  it.each([null, {}, { choice: 'invented', confidence: 1, probabilities: { invented: 1 } },
    { ...answer(), confidence: NaN }, { ...answer(), probabilities: { 'tax-invoice': 1 } },
    { ...answer(), confidence: 0.5 }, { ...answer(), probabilities: { ...answer().probabilities, receipt: -1 } }])('rejects malformed model responses', async a => {
    expect(await classifyAuPage(invoice, authorised(backend(a))))
      .toMatchObject({ documentType: 'unknown', reason: 'invalid_model_response' })
  })
  it('does not echo provider errors', async () => {
    const b: Backend = { ask: () => Promise.reject(new Error('SYNTHETIC_PRIVATE_MARKER')) }
    const r = await classifyAuPage(invoice, authorised(b))
    expect(r.reason).toBe('model_unavailable')
    expect(JSON.stringify(r)).not.toContain('SYNTHETIC_PRIVATE_MARKER')
  })
  it('does not silently truncate long model inputs', async () => {
    const b = backend(answer())
    expect((await classifyAuPage({ ...invoice, text: 'x'.repeat(20_001) }, authorised(b))).reason).toBe('model_input_too_long')
    expect(b.ask).not.toHaveBeenCalled()
  })
  it.each([0, -1, 1.1, NaN])('rejects invalid gates', async gate => {
    await expect(classifyAuPage(invoice, { gate })).rejects.toThrow('gate')
  })
  it('rejects an unsupported model policy', async () => {
    const b = backend(answer())
    await expect(classifyAuPage(invoice, { ...authorised(b), modelPolicy: 'invalid' as never })).rejects.toThrow('Invalid model policy')
    expect(b.ask).not.toHaveBeenCalled()
  })
  it('rejects ties even with a permissive experimental threshold', async () => {
    const a = answer('unknown', 0.5)
    for (const key of Object.keys(a.probabilities)) a.probabilities[key] = 0
    a.probabilities.unknown = 0.5
    a.probabilities['tax-invoice'] = 0.5
    expect((await classifyAuPage(invoice, { ...authorised(backend(a)), gate: 0.4 })).reason).toBe('tied_model_choices')
  })
  it('validates input ordering and structure before processing', () => {
    expect(() => validatePages([invoice, invoice])).toThrow('unique')
    expect(() => validatePages([{ ...invoice, page: 0 }])).toThrow('Invalid page')
    expect(() => validatePages([{ ...invoice, warnings: 'bad' }])).toThrow('Invalid page')
    expect(() => validatePages([])).toThrow('between')
    expect(validatePages([invoice, { ...invoice, page: 4 }]).map(p => p.page)).toEqual([1, 4])
  })
})

describe('Australian document headings', () => {
  it('recognises the ATO titles for super fund returns', () => {
    for (const title of ['Fund income tax return 2026', 'Self-managed superannuation fund annual return 2026']) {
      const page: AuPage = { page: 1, text: `${title}\nSection B: Income\nSection C: Deductions\nDeclaration`, extraction: 'native' }
      expect(classifyAuRules(page).documentType).toBe('tax-return')
    }
  })
  it('does not read a profit and loss statement as an employment income statement', () => {
    const page: AuPage = { page: 1, text: 'Income Statement\nRevenue 500000\nCost of sales 200000\nGross profit 300000', extraction: 'native' }
    expect(classifyAuRules(page).documentType).toBe('unknown')
  })

  it.each([
    ['Income Statement\nRevenue 500000\nSalary and wages 80000\nGross profit 300000', 'unknown'],
    ['Income Statement\nGross amount 500000\nOperating expenses 200000', 'unknown'],
    ['Income statement\nEmployer ABN\nSalary and wages 80000', 'income-statement'],
    ['Income statement\nEmployer\nABN: 00 000 000 000\nSalary and wages 80000', 'income-statement'],
    ['Income statement\nEmployer: Example Services\nSalary and wages 80000', 'income-statement'],
    ['Income statement\nEmployer\nExample Services\nABN: 00 000 000 000\nSalary and wages 80000', 'income-statement'],
    ['Income statement\nEmployer:\nExample Services\nSalary and wages 80000', 'income-statement'],
    ['Income statement\nDetails | Employer: Example Services\nSalary and wages 80000', 'income-statement'],
    ['Income statement\nEmployer:\nSalary and wages 80000', 'unknown'],
    ['Income statement\nEmployer:\nSalary and wages (AUD): 80000', 'unknown'],
    ['Income statement\nEmployer:\nSalary & wages: 80000', 'unknown'],
    ['Income statement\nEmployer: Salary Services\nSalary and wages 80000', 'income-statement'],
    ['Income statement\nSuperannuation - employer: 8000\nSalary and wages 80000', 'unknown'],
    ['Income statement\nSuperannuation - employer: AUD $8,000\nSalary and wages 80000', 'unknown'],
    ['Income statement\nSuperannuation - employer: AUD8000\nSalary and wages 80000', 'unknown'],
    ['Income statement\nSuperannuation - employer: 8000AUD\nSalary and wages 80000', 'unknown'],
    ['Income statement\nEmployer: AUD8000 Services\nSalary and wages 80000', 'income-statement'],
    ['Income statement\nEmployer: 123 Services\nSalary and wages 80000', 'income-statement'],
    ['Income statement\nEmployer:\n\nGross Amount Advisory\nGross amount 80000', 'income-statement'],
    ['Employment income statement\nSalary and wages 80000', 'income-statement'],
    ['Tax invoice\nGST 10.00\nAmount due 110.00', 'tax-invoice'],
    ['Tax invoice\nAmount payable 110.00\nGST 10.00', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due:\nAUD $110.00', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due 110.00 AUD', 'tax-invoice'],
    ['Tax invoice\nAmount due: $110.00 inc GST', 'tax-invoice'],
    ['Tax invoice\nGST applies\nAmount due (AUD): 110', 'tax-invoice'],
    ['Tax invoice\nGST applies\nAmount due: 26\nNovember 2026', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due: 01\n/07/2026', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due: 2026\n-11-26', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due: 26.11\n.2026', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due: 30\nNovember services', 'tax-invoice'],
    ['This is not a tax invoice\nGST applies\nAmount due 110', 'unknown'],
    ['Tax invoice\nThis document is not a tax invoice\nGST 10\nTotal 110', 'unknown'],
    ['Receipt\nPaid by card\nThis is not a tax invoice\nGST 10\nTotal 110', 'receipt'],
    ['Tax invoice\nA receipt is not a tax invoice\nGST 10\nTotal 110', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due\nAmount payable 110.00', 'tax-invoice'],
    ['Tax invoice\nGST applies\nAmount due on delivery', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30 days', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays', 'unknown'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours: 2', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours worked: 2', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours (from timesheet): 2', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours (from a [revised] timesheet): 2', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours (from timesheet 2', 'unknown'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours )from timesheet 2', 'unknown'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours 【from timesheet】: 2', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours worked (from timesheet): 2', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours worked (from timesheet) 2', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours payable [from (revised) timesheet] 2', 'tax-invoice'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays (invoice date: 1 July), due day (July) 31', 'unknown'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours (from „approved“ timesheet): 2', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours worked 2', 'tax-invoice'],
    ['Tax invoice\nGST 10.00\nAmount due 110\nHours payable 2', 'tax-invoice'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays from invoice date: 1 July', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays from invoice date (1 July), due day (July): 31', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays (from invoice date: 1 July), due day (July): 31', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays 【from invoice date]: 1', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays (invoice date: 1 July)', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays (invoice date: 1 July), due day (July): 31', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays [invoice date: 1 July): 31', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays starting 1 July 2026', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays July 31', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays (from invoice date: 1 July)', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\nbusiness\ndays', 'unknown'],
    ['Tax invoice\nGST 10.00\nAmount due:\n\nAUD $110.00', 'tax-invoice'],
    ['Tax invoice\nGST applies\nAmount due 1.5\nhours', 'unknown'],
    ['Tax invoice\nGST applies\nAmount due 30\ndays\nAmount payable 110.00', 'tax-invoice'],
    ['Tax invoice\nGST applies\nAmount due', 'unknown'],
    ['Tax invoice\nAmount due 110.00', 'unknown'],
    ['Quote\nGST 10.00\nAmount due 110.00', 'unknown'],
  ])('applies heading and supporting evidence to %s', (text, expected) => {
    expect(classifyAuRules({ page: 1, text, extraction: 'native' }).documentType).toBe(expected)
  })

  it('keeps competing employment and invoice evidence for human review', () => {
    const text = 'Employment income statement\nSalary and wages 80000\nTax invoice\nGST 10.00\nAmount due 110.00 AUD'
    expect(classifyAuRules({ page: 1, text, extraction: 'native' })).toMatchObject({
      documentType: 'ambiguous', candidates: ['income-statement', 'tax-invoice'], requiresReview: true,
    })
  })
})
