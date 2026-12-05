import { fileURLToPath } from 'node:url'
import { beforeEach, expect, it, vi } from 'vitest'
import type { AuPage } from '../../src/au/index.js'

const mocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  writeFile: vi.fn(),
  readAuPages: vi.fn(),
  classifyAuRules: vi.fn(),
  retryAuPagesWithPaddle: vi.fn(),
  retryAuDocumentsWithPaddle: vi.fn(),
}))
vi.mock('node:child_process', () => ({ execFileSync: mocks.execFileSync }))
vi.mock('node:fs/promises', () => ({ writeFile: mocks.writeFile }))
vi.mock('../../src/au/index.js', () => ({
  readAuPages: mocks.readAuPages,
  classifyAuRules: mocks.classifyAuRules,
  retryAuPagesWithPaddle: mocks.retryAuPagesWithPaddle,
  retryAuDocumentsWithPaddle: mocks.retryAuDocumentsWithPaddle,
}))

const scan: AuPage = { page: 1, text: 'Unclassified scan', extraction: 'ocr', warnings: ['fixture_review'] }
const recovered: AuPage = { page: 1, text: 'Tax invoice', extraction: 'ocr' }

beforeEach(() => {
  vi.resetModules()
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.readAuPages.mockRejectedValue(new Error('Unexpected document input'))
  mocks.classifyAuRules.mockImplementation((page: AuPage) => ({
    documentType: page.text === recovered.text ? 'tax-invoice' : 'unknown',
  }))
})

async function invoke(entry: () => Promise<unknown>, args: string[]) {
  const argv = process.argv
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  process.argv = [...argv.slice(0, 2), ...args]
  try {
    await entry()
  } finally {
    process.argv = argv
    log.mockRestore()
  }
}

function writtenReport(destination: URL) {
  expect(mocks.writeFile).toHaveBeenCalledTimes(1)
  const [path, raw] = mocks.writeFile.mock.calls[0]
  expect(path).toEqual(destination)
  return JSON.parse(raw)
}

it.each([
  { args: [], python: 'python' },
  { args: ['fixture-python'], python: 'fixture-python' },
])('records all synthetic OCR probes with $python', async ({ args, python }) => {
  mocks.execFileSync.mockReturnValue('9.8.7\n')
  mocks.readAuPages.mockResolvedValueOnce([scan]).mockResolvedValueOnce([recovered]).mockResolvedValueOnce([scan])
  await invoke(() => import('../../scripts/probe-au-ocr.js'), args)

  const filenames = ['scan.pdf', 'scan-skewed.pdf', 'scan-sideways.pdf']
  expect(mocks.readAuPages.mock.calls).toEqual(filenames.map(file => [
    fileURLToPath(new URL(`./pdf/${file}`, import.meta.url)), { python, ocr: true },
  ]))
  const report = writtenReport(new URL('./ocr-probe.json', import.meta.url))
  expect(mocks.execFileSync).toHaveBeenCalledWith(python, ['-c', expect.stringContaining('version("pdf-inspector")')], expect.any(Object))
  expect(report.engine).toContain('pdf-inspector 9.8.7 /')
  expect(report).toMatchObject({ platform: process.platform, syntheticOnly: true, headToHeadPaddleBenchmark: false })
  expect(report.results).toEqual([scan, recovered, scan].map((page, index) => ({
    file: filenames[index],
    elapsedMs: expect.any(Number),
    pages: [{
      page: page.page, extraction: 'ocr', textCharacters: page.text.length,
      documentType: page === recovered ? 'tax-invoice' : 'unknown', warnings: page.warnings ?? [],
    }],
  })))
})

it.each([
  { args: [] },
  { args: ['fixture-pdf'] },
  { args: ['fixture-pdf', 'fixture-paddle'] },
])('rejects incomplete benchmark arguments before reading the document', async ({ args }) => {
  await expect(invoke(() => import('../../scripts/benchmark-au-paddle.js'), args)).rejects.toThrow(
    'Supply pdf-inspector Python, Paddle Python and local models.',
  )
  expect(mocks.readAuPages).not.toHaveBeenCalled()
  expect(mocks.writeFile).not.toHaveBeenCalled()
})

it('alternates separate and batch OCR on the same synthetic input', async () => {
  const order: string[] = []
  const separatePage = { ...recovered, text: 'Separately recovered invoice' }
  const batchPages: AuPage[] = [
    { ...recovered, text: 'First batch-recovered invoice' },
    { ...recovered, text: 'Second batch-recovered invoice' },
  ]
  mocks.readAuPages.mockResolvedValueOnce([scan])
  mocks.classifyAuRules.mockImplementation((page: AuPage) => ({
    documentType: page === separatePage || batchPages.includes(page) ? 'tax-invoice' : 'unknown',
  }))
  mocks.retryAuPagesWithPaddle.mockImplementation(async () => {
    order.push('separate')
    return [separatePage]
  })
  mocks.retryAuDocumentsWithPaddle.mockImplementation(async () => {
    order.push('batch')
    return batchPages.map(page => [page])
  })
  await invoke(() => import('../../scripts/benchmark-au-paddle.js'), ['fixture-pdf', 'fixture-paddle', 'fixture-models'])

  const file = fileURLToPath(new URL('./pdf/scan-sideways.pdf', import.meta.url))
  const options = { python: 'fixture-paddle', models: 'fixture-models' }
  expect(mocks.readAuPages).toHaveBeenCalledExactlyOnceWith(file, { python: 'fixture-pdf', ocr: true })
  expect(order).toEqual(['separate', 'separate', 'batch', 'batch', 'separate', 'separate'])
  expect(mocks.retryAuPagesWithPaddle.mock.calls).toEqual(Array.from({ length: 4 }, () => [file, [scan], options]))
  const batch = [{ file, pages: [scan] }, { file, pages: [scan] }]
  expect(mocks.retryAuDocumentsWithPaddle.mock.calls).toEqual([[batch, options], [batch, options]])
  expect(mocks.classifyAuRules.mock.calls.map(([page]) => page)).toEqual([
    scan, separatePage, separatePage, ...batchPages, ...batchPages, separatePage, separatePage,
  ])
  expect(writtenReport(new URL('./paddle-batch-benchmark.json', import.meta.url))).toMatchObject({
    schema: 'au-paddle-batch-benchmark-1',
    fixture: 'scan-sideways.pdf',
    documentsPerBatch: 2,
    realIssuerThroughputMeasured: false,
    samples: ['separate-first', 'batch-first'].map(order => ({
      order, separateMs: expect.any(Number), batchMs: expect.any(Number),
    })),
  })
})
