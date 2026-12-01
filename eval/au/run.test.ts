import { expect, it, vi } from 'vitest'

const writeReport = vi.hoisted(() => vi.fn())
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  writeFile: writeReport,
}))

it('writes the four synthetic evaluation results and passes the real quality gates', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  try {
    await import('./run.js')

    expect(writeReport).toHaveBeenCalledTimes(1)
    const [destination, raw] = writeReport.mock.calls[0]
    expect(destination).toEqual(new URL('./results.json', import.meta.url))
    const report = JSON.parse(raw)
    expect(report).toMatchObject({
      schema: 'au-evaluation-1',
      corpus: 'synthetic-development-holdout',
      modelEvaluated: false,
      reviewRate: 1,
      automatedCoverage: 0,
      automaticErrorRate: null,
      measuredTimeSaved: null,
    })
    const counts = { development: 15, 'held-out': 42, regression: 35, hardening: 23 }
    const names = Object.keys(counts).sort()
    expect(Object.keys(report.results).sort()).toEqual(names)
    expect(Object.keys(report.hashes).sort()).toEqual(names)
    for (const [name, cases] of Object.entries(counts)) {
      expect(report.hashes[name]).toMatch(/^[a-f0-9]{64}$/)
      expect(report.results[name].rules).toMatchObject({ cases, correct: cases, errors: [] })
      expect(report.results[name].keywordBaseline).toMatchObject({ cases })
    }
    expect(log).toHaveBeenLastCalledWith(expect.stringMatching(/^Quality gates PASS:/))
  } finally {
    log.mockRestore()
  }
})
