import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PageResult, Scored, Summary } from '../src/index.js'

const files = vi.hoisted(() => ({ mkdir: vi.fn(), readFile: vi.fn(), readdir: vi.fn(), writeFile: vi.fn() }))
const pipeline = vi.hoisted(() => ({
  classifyPage: vi.fn(), jevBackend: vi.fn(), pdfPageCount: vi.fn(), pdfPageLines: vi.fn(),
}))
vi.mock('node:fs/promises', () => files)
vi.mock('../src/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/index.js')>(),
  ...pipeline,
}))

const root = fileURLToPath(new URL('.', import.meta.url))
const bench = join(root, 'fixture-bench')
const results = join(root, 'results')
const ask = vi.fn().mockRejectedValue(new Error('Unexpected model request'))

type Report = {
  corpus: string
  gate: number
  summary: Summary
  rows: (Scored & { label: string; page: number; pageCount: number })[]
}

function pageResult(form: string, formConfidence = 1): PageResult {
  const kind = form === 'blank' ? 'blank' : 'form_page'
  return {
    form, kind, formConfidence, kindConfidence: 1, stepConfidences: [formConfidence], gated: false,
    calls: 0, inputTokens: 0, probabilities: { form: { [form]: formConfidence }, kind: { [kind]: 1 } },
  }
}

async function runEvaluation(...args: string[]) {
  const argv = process.argv
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  process.argv = [process.execPath, 'eval/run.ts', ...args]
  try {
    await import('./run.js')
    return log.mock.calls.map(([message]) => String(message))
  } finally {
    process.argv = argv
    log.mockRestore()
  }
}

function reportWritten(corpus: string) {
  expect(files.mkdir).toHaveBeenCalledExactlyOnceWith(results, { recursive: true })
  expect(files.writeFile).toHaveBeenCalledTimes(1)
  const [path, raw] = files.writeFile.mock.calls[0]
  const filename = basename(path)
  expect(filename.startsWith(`${corpus}-`)).toBe(true)
  expect(filename.slice(corpus.length + 1)).toMatch(/^\d{4}-\d{2}-\d{2}-.+\.json$/)
  return JSON.parse(raw) as Report
}

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  files.readFile.mockImplementation(async path => {
    if (path === join(root, '..', 'data', 'criteria.json')) return '{}'
    throw new Error('Unexpected evaluation file')
  })
  ask.mockRejectedValue(new Error('Unexpected model request'))
  pipeline.jevBackend.mockReturnValue({ ask })
})
afterEach(() => { vi.unstubAllEnvs() })

it('scores manifest pages, skips a cover and writes a local evaluation report', async () => {
  const manifest = join(root, 'manifest.json')
  const form = 'form-w-2'
  const pdf = join(root, 'corpus', 'blank', form + '.pdf')
  files.readFile.mockImplementation(async path => {
    if (path === manifest) return JSON.stringify([{ id: form, pages: 102, blankPages: [2] }])
    if (path === join(root, '..', 'data', 'criteria.json')) return '{}'
    throw new Error('Unexpected evaluation file')
  })
  pipeline.pdfPageLines.mockImplementation(async (_file, page) => [({
    1: 'Attention: synthetic cover',
    2: 'blank fixture',
    3: 'low confidence fixture',
    4: 'wrong form fixture',
  } as Record<number, string>)[page] ?? 'correct form fixture'])
  pipeline.classifyPage.mockImplementation(async ([label]) => {
    if (label === 'blank fixture') return pageResult('blank')
    if (label === 'low confidence fixture') return pageResult(form, 0.8)
    if (label === 'wrong form fixture') return pageResult('form-w-2g')
    return pageResult(form)
  })

  const log = await runEvaluation()
  const report = reportWritten('blank')
  expect(pipeline.pdfPageLines).toHaveBeenCalledTimes(102)
  expect(pipeline.pdfPageLines).toHaveBeenCalledWith(pdf, 102)
  expect(pipeline.classifyPage).toHaveBeenCalledTimes(101)
  expect(pipeline.classifyPage.mock.calls.flatMap(([lines]) => lines)).not.toContain('Attention: synthetic cover')
  expect(report).toMatchObject({ corpus: 'blank', gate: 0.95, summary: { pages: 101, strict: 2, wrong: 1, calls: 0 } })
  expect(report.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ page: 2, truth: 'blank', strict: false }),
    expect.objectContaining({ page: 3, truth: form, strict: true, wrong: false }),
    expect.objectContaining({ page: 4, truth: form, strict: true, wrong: true }),
  ]))
  expect(log).toEqual(expect.arrayContaining([
    expect.stringMatching(/^\.\. 100\/102 /),
    expect.stringMatching(/WRONG$/),
  ]))
  expect(ask).not.toHaveBeenCalled()
})

it('loads recognised PDFs from benchmark input folders', async () => {
  const input = join(bench, 'case', 'input')
  const pdf = join(input, 'w2_2024_8.pdf')
  files.readdir.mockImplementation(async path => {
    if (path === bench) return [
      { name: 'README.md', isDirectory: () => false },
      { name: 'missing-input', isDirectory: () => true },
      { name: 'case', isDirectory: () => true },
    ]
    if (path === input) return ['README.md', 'w2_2024_8.pdf']
    throw Object.assign(new Error('Missing fixture directory'), { code: 'ENOENT' })
  })
  pipeline.pdfPageCount.mockResolvedValue(2)
  pipeline.pdfPageLines.mockResolvedValue(['fixture form'])
  pipeline.classifyPage.mockResolvedValue(pageResult('form-w-2'))

  await runEvaluation('--corpus=bench', '--dir=' + bench, '--concurrency=2', '--gate=0.99')
  const report = reportWritten('bench')
  expect(pipeline.pdfPageCount).toHaveBeenCalledExactlyOnceWith(pdf)
  expect(report).toMatchObject({ corpus: 'bench', gate: 0.99, summary: { pages: 2, strict: 0, wrong: 0 } })
  expect(report.rows.map(({ page, pageCount, label }) => [page, pageCount, label]).sort()).toEqual([
    [1, 2, 'case/w2_2024_8.pdf'], [2, 2, 'case/w2_2024_8.pdf'],
  ])
})

it('rejects an unknown benchmark filename before asking the model or writing a report', async () => {
  vi.stubEnv('BENCH_DIR', bench)
  files.readdir.mockResolvedValueOnce([{ name: 'case', isDirectory: () => true }])
    .mockResolvedValueOnce(['unknown-form.pdf'])
  await expect(runEvaluation('--corpus=bench')).rejects.toThrow('no id for bench file unknown-form.pdf')
  expect(files.readdir).toHaveBeenNthCalledWith(1, bench, { withFileTypes: true })
  expect(pipeline.pdfPageCount).not.toHaveBeenCalled()
  expect(pipeline.jevBackend).not.toHaveBeenCalled()
  expect(files.writeFile).not.toHaveBeenCalled()
})

it('fails before model use when no benchmark directory was supplied', async () => {
  vi.stubEnv('BENCH_DIR', undefined)
  files.readdir.mockRejectedValueOnce(Object.assign(new Error('Missing benchmark directory'), { code: 'ENOENT' }))
  await expect(runEvaluation('--corpus=bench')).rejects.toThrow('Missing benchmark directory')
  expect(files.readdir).toHaveBeenCalledExactlyOnceWith('', { withFileTypes: true })
  expect(pipeline.jevBackend).not.toHaveBeenCalled()
  expect(files.writeFile).not.toHaveBeenCalled()
})
