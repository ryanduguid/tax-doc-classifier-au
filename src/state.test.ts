import { beforeEach, expect, it, vi } from 'vitest'
import { buildState, isBlank, isCoverSheet, linesOf, pdfPageCount, pdfPageLines } from './state.js'

const { run } = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: run }),
}))

beforeEach(() => {
  run.mockReset()
})

it('preserves layout indentation and trims only trailing whitespace and empty lines', () => {
  expect(linesOf('  Header \r\n\t\r\n  Body  \n\n')).toEqual(['  Header', '  Body'])
  const lines = Array.from({ length: 21 }, (_, i) => `Line ${i + 1}`)
  expect(buildState(lines, 6)).toEqual({
    header: lines.slice(0, 12).join('\n'), body: 'Line 1', footer: lines.slice(-6).join('\n'),
  })
  expect(buildState(lines.slice(0, 14))).toEqual({
    header: lines.slice(0, 12).join('\n'), body: 'Line 13\nLine 14', footer: '',
  })
})

it('recognises blank and cover pages independently', () => {
  expect(isBlank(['Short'])).toBe(true)
  expect(isBlank(['This fictional description is deliberately long and intentionally left blank.'])).toBe(true)
  expect(isBlank(['Attention: Croft Manor archive holds a fictional catalogue with many items.'])).toBe(false)
  expect(isCoverSheet([])).toBe(false)
  expect(isCoverSheet(['  Attention: fixture'])).toBe(true)
  expect(isCoverSheet(['Heading', 'Attention: footer'])).toBe(false)
})

it('reads a PDF page count and rejects output without a count', async () => {
  run.mockResolvedValueOnce({ stdout: 'Title: Fixture\nPages:  12\n' })
    .mockResolvedValueOnce({ stdout: 'Title: Fixture\n' })
  await expect(pdfPageCount('fixture.pdf')).resolves.toBe(12)
  await expect(pdfPageCount('fixture.pdf')).rejects.toThrow('pdfinfo gave no page count for fixture.pdf')
  expect(run).toHaveBeenCalledWith('pdfinfo', ['fixture.pdf'])
})

it('passes the same page number as both extraction bounds and preserves layout', async () => {
  run.mockResolvedValue({ stdout: '  Fixture \n\n' })
  await expect(pdfPageLines('fixture.pdf', 3)).resolves.toEqual(['  Fixture'])
  expect(run).toHaveBeenCalledWith('pdftotext', ['-layout', '-f', '3', '-l', '3', 'fixture.pdf', '-'], {
    maxBuffer: 16 * 1024 * 1024,
  })
})
