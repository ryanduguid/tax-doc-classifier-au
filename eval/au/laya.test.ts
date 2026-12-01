import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { AU_TYPES, type AskResult, type Backend } from '../../src/au/index.js'
import type { Case } from './corpus.js'

const { ask } = vi.hoisted(() => ({ ask: vi.fn<Backend['ask']>(() => Promise.reject(new Error('evaluation test model unavailable'))) }))
vi.mock('../../src/au/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/au/index.js')>(),
  layaBackend: () => ({ ask }),
}))

it('writes a separate evaluation without replacing previous evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tax-doc-laya-evaluation-'))
  const output = join(directory, 'comparison.json')
  const retained = new URL('./laya-results.json', import.meta.url)
  const before = await readFile(retained)
  const argv = process.argv
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ device: 'test', loaded: [] })))))
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  process.argv = [argv[0], 'eval/au/laya.ts', '--output', output]
  try {
    vi.resetModules()
    await import('./laya.js')
    const report = JSON.parse(await readFile(output, 'utf8'))
    expect(report.schema).toBe('au-laya-evaluation-2')
    expect(report.calls).toBeGreaterThan(0)
    expect(report.results['held-out'].modelOnly.failed.length).toBeGreaterThan(0)
    expect(await readFile(retained)).toEqual(before)
    await writeFile(output, 'previous evidence')
    vi.mocked(fetch).mockClear()
    ask.mockClear()
    vi.resetModules()
    await expect(import('./laya.js')).rejects.toThrow(/EEXIST|exist/i)
    expect(fetch).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
    expect(await readFile(output, 'utf8')).toBe('previous evidence')

    process.argv = [argv[0], 'eval/au/laya.ts', '--model=unsupported']
    vi.resetModules()
    await expect(import('./laya.js')).rejects.toThrow('--model must be one of')
    expect(fetch).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()

    for (const gate of ['0', '-1', '1.01', 'NaN', 'Infinity', '']) {
      process.argv = [argv[0], 'eval/au/laya.ts', `--gate=${gate}`]
      vi.resetModules()
      await expect(import('./laya.js')).rejects.toThrow(/gate/)
      expect(fetch).not.toHaveBeenCalled()
      expect(ask).not.toHaveBeenCalled()
    }
    for (const path of ['', join(directory, 'missing', 'report.json'), directory]) {
      process.argv = [argv[0], 'eval/au/laya.ts', '--output', path]
      vi.resetModules()
      await expect(import('./laya.js')).rejects.toThrow(/output|ENOENT/)
      expect(fetch).not.toHaveBeenCalled()
      expect(ask).not.toHaveBeenCalled()
    }

    const raced = join(directory, 'raced.json')
    process.argv = [argv[0], 'eval/au/laya.ts', '--output', raced]
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 503 }))
    vi.resetModules()
    await expect(import('./laya.js')).rejects.toThrow(/No Laya server/)
    expect(ask).not.toHaveBeenCalled()
    await expect(readFile(raced)).rejects.toThrow(/ENOENT/)

    for (const body of ['null', '[]']) {
      vi.mocked(fetch).mockResolvedValueOnce(new Response(body))
      vi.resetModules()
      await expect(import('./laya.js')).rejects.toThrow(/Invalid Laya health/)
      expect(ask).not.toHaveBeenCalled()
      await expect(readFile(raced)).rejects.toThrow(/ENOENT/)
    }
    vi.mocked(fetch).mockImplementationOnce(async () => {
      await writeFile(raced, 'concurrent evidence')
      return new Response('{}')
    })
    vi.resetModules()
    await expect(import('./laya.js')).rejects.toThrow(/EEXIST/)
    expect(await readFile(raced, 'utf8')).toBe('concurrent evidence')
    expect(await readFile(retained)).toEqual(before)
  } finally {
    process.argv = argv
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await rm(directory, { recursive: true, force: true })
  }
})

it('reports output filesystem errors before contacting the model', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tax-doc-laya-output-'))
  const parent = join(directory, 'file')
  const inaccessible = Object.assign(new Error('Cannot examine output'), { code: 'EACCES' })
  const lstat = vi.fn().mockRejectedValueOnce(inaccessible)
    .mockRejectedValueOnce(Object.assign(new Error('Output not found'), { code: 'ENOENT' }))
  const argv = process.argv
  ask.mockClear()
  vi.doMock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof import('node:fs/promises')>(), lstat }))
  vi.stubGlobal('fetch', vi.fn())
  process.argv = [argv[0], 'eval/au/laya.ts', '--output', join(parent, 'report.json')]
  try {
    await writeFile(parent, 'occupied')
    vi.resetModules()
    await expect(import('./laya.js')).rejects.toBe(inaccessible)

    vi.resetModules()
    await expect(import('./laya.js')).rejects.toThrow('--output parent must be a directory')
    expect(fetch).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
    expect(await readFile(parent, 'utf8')).toBe('occupied')
  } finally {
    process.argv = argv
    vi.doUnmock('node:fs/promises')
    vi.resetModules()
    vi.unstubAllGlobals()
    await rm(directory, { recursive: true, force: true })
  }
})

function modelAnswer(choice: string, confidence: number, truncated = false): AskResult {
  const probabilities = Object.fromEntries([
    ...[...AU_TYPES, 'unknown', 'ambiguous'].map(label => [label, 0]),
    [choice, confidence],
    [choice === 'unknown' ? 'ambiguous' : 'unknown', 1 - confidence],
  ])
  return { answers: { document: { choice, confidence, probabilities } }, inputTokens: 1, truncated }
}

const reportCases = ['recovered', 'false-suggestion', 'below-gate', 'truncated', 'invalid', 'resolved'].map((id): Case => ({
  id, group: id, label: id === 'recovered' || id === 'resolved' ? 'tax-invoice' : 'unknown', extraction: 'native',
  text: id === 'resolved' ? 'Tax invoice\nGST 10\nTotal due 110' : `Synthetic content for ${id}.`,
}))
const modelMetrics = {
  pagesSent: 6, failed: [], invalid: ['invalid'], valid: 5, correct: 2, accuracy: 0.4, correctAtGate: 2, wrongAtGate: 2,
  meanConfidenceCorrect: 0.97, meanConfidenceWrong: 0.953, truncated: 1,
  errors: [
    { id: 'false-suggestion', truth: 'unknown', choice: 'tax-invoice', confidence: 0.97 },
    { id: 'below-gate', truth: 'unknown', choice: 'tax-invoice', confidence: 0.9 },
    { id: 'resolved', truth: 'tax-invoice', choice: 'unknown', confidence: 0.99 },
  ],
}

it('reports model accuracy and confidence separately from policy outcomes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tax-doc-laya-metrics-'))
  const output = join(directory, 'metrics.json')
  const writeReport = vi.fn(async (_file: URL, contents: string, options: { flag: string }) => writeFile(output, contents, options))
  const argv = process.argv
  vi.doMock('node:fs/promises', async importOriginal => ({
    ...await importOriginal<typeof import('node:fs/promises')>(), writeFile: writeReport,
  }))
  vi.doMock('./corpus.js', async importOriginal => ({
    ...await importOriginal<typeof import('./corpus.js')>(),
    loadCorpus: async () => ({ datasets: { development: reportCases, 'held-out': [], regression: [], hardening: [] }, hashes: {} }),
  }))
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  ask.mockClear()
  ask.mockResolvedValueOnce(modelAnswer('tax-invoice', 0.98))
    .mockResolvedValueOnce(modelAnswer('tax-invoice', 0.97))
    .mockResolvedValueOnce(modelAnswer('tax-invoice', 0.9))
    .mockResolvedValueOnce(modelAnswer('unknown', 0.96, true))
    .mockResolvedValueOnce(modelAnswer('tax-invoice', 0.4))
    .mockResolvedValueOnce(modelAnswer('unknown', 0.99))
  process.argv = [argv[0], 'eval/au/laya.ts']
  try {
    vi.resetModules()
    await import('./laya.js')
    expect(writeReport).toHaveBeenCalledExactlyOnceWith(new URL('./laya-results.json', import.meta.url), expect.any(String), { flag: 'w' })
    const report = JSON.parse(await readFile(output, 'utf8'))
    expect(report.server).toMatchObject({ device: null, loaded: null })
    expect(report.calls).toBe(reportCases.length)
    expect(ask.mock.calls.map(([state]) => state)).toEqual(reportCases.map(({ text }) => ({ page: 1, text })))
    const { modelOnly, compare, uncertain } = report.results.development
    expect(modelOnly).toEqual(modelMetrics)
    expect(compare.transitions).toEqual({ retained: 3, recovered: 1, degraded: 2, falseSuggestions: 1 })
    expect(uncertain.transitions).toEqual({ retained: 4, recovered: 1, degraded: 1, falseSuggestions: 1 })
    expect(compare.errors).toContainEqual({ id: 'resolved', truth: 'tax-invoice', prediction: 'unknown' })
    expect(uncertain.errors).toEqual([{ id: 'false-suggestion', truth: 'unknown', prediction: 'tax-invoice' }])
  } finally {
    process.argv = argv
    ask.mockReset()
    vi.doUnmock('node:fs/promises')
    vi.doUnmock('./corpus.js')
    vi.resetModules()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await rm(directory, { recursive: true, force: true })
  }
})
