import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readAuPages, retryAuPagesWithPaddle } from './input.js'

vi.mock('./input.js', async importOriginal => {
  const input = await importOriginal<typeof import('./input.js')>()
  return { ...input, readAuPages: vi.fn(input.readAuPages), retryAuPagesWithPaddle: vi.fn(input.retryAuPagesWithPaddle) }
})

const bankStatement = 'Bank statement\nOpening balance\nClosing balance\nCroft ledger fixture\n'

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  fetchMock.mockReset().mockRejectedValue(new Error('Network request in a CLI fixture'))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.unstubAllGlobals() })

async function runCli(...args: string[]) {
  const argv = process.argv
  const previousExitCode = process.exitCode
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  process.argv = [process.execPath, 'tax-doc-au', ...args]
  process.exitCode = undefined
  try {
    vi.resetModules()
    await import('./cli.js')
    await vi.waitFor(() => expect(stdout.mock.calls.length + stderr.mock.calls.length).toBe(1))
    return { code: process.exitCode ?? 0, output: stdout.mock.lastCall?.[0], error: stderr.mock.lastCall?.[0] }
  } finally {
    process.argv = argv
    process.exitCode = previousExitCode
    stdout.mockRestore()
    stderr.mockRestore()
  }
}

it('describes classification and review without requiring an input', async () => {
  const result = await runCli('--help')
  expect(result.code).toBe(0)
  expect(result.error).toBeUndefined()
  expect(result.output).toContain('tax-doc-au <file.pdf|file.txt|pages.json>')
  expect(result.output).toContain('tax-doc-au review <manifest.json> [decisions.json]')
})

it.each([
  { args: [], error: 'Supply exactly one input file. Use --help for usage.' },
  { args: ['one.txt', 'two.txt'], error: 'Supply exactly one input file. Use --help for usage.' },
  { args: ['review'], error: 'Usage: tax-doc-au review <manifest.json> [decisions.json]' },
  { args: ['sample.pdf', '--paddle-python', 'fixture-python'], error: 'Supply both --paddle-python and --paddle-models.' },
  { args: ['sample.txt', '--laya-model', 'english'], error: '--laya-url and --laya-model require --laya.' },
  { args: ['sample.txt', '--laya', '--laya-model', 'invalid'], error: '--laya-model must be one of typed-decisions, multilingual, english.' },
  { args: ['sample.txt', '--laya', '--laya-url', 'https://example.invalid'], error: 'The Laya server must run on this machine: use a loopback URL.' },
])('rejects invalid CLI arguments $args', async ({ args, error }) => {
  expect(await runCli(...args)).toEqual({ code: 1, output: undefined, error })
  expect(fetchMock).not.toHaveBeenCalled()
})

it('classifies a synthetic document and binds decisions to the exact manifest', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tax-doc-au-cli-'))
  const input = join(directory, 'statement.txt')
  const manifest = join(directory, 'manifest.json')
  const decisions = join(directory, 'decisions.json')
  try {
    const missing = await runCli(input)
    expect(missing).toMatchObject({ code: 1, output: undefined })
    expect(missing.error).toMatch(/^Classification failed\./)
    expect(missing.error).not.toContain(input)

    await writeFile(input, bankStatement)
    const classification = await runCli(input)
    expect(classification).toMatchObject({ code: 0, error: undefined })
    expect(JSON.parse(classification.output)).toMatchObject({
      schemaVersion: 'au-review-1', mode: 'local-rules', requiresReview: true,
      summary: { pages: 1, review: 1, automaticallyFiled: 0 },
      results: [{ page: 1, documentType: 'bank-statement', method: 'rules' }],
    })
    expect(classification.output).not.toContain('Croft ledger fixture')
    expect(await readFile(input, 'utf8')).toBe(bankStatement)
    expect(fetchMock).not.toHaveBeenCalled()

    const raw = '\uFEFF' + classification.output
    await writeFile(manifest, raw)
    const draft = await runCli('review', manifest)
    expect(draft).toMatchObject({ code: 0, error: undefined })
    const template = JSON.parse(draft.output)
    const manifestSha256 = createHash('sha256').update(raw).digest('hex')
    expect(template).toMatchObject({ manifestSha256, decisions: [{ page: 1, suggested: 'bank-statement', decision: null }] })
    template.decisions[0].decision = 'bank-statement'
    await writeFile(decisions, JSON.stringify(template))
    const review = await runCli('review', manifest, decisions)
    expect(review).toMatchObject({ code: 0, error: undefined })
    expect(JSON.parse(review.output)).toMatchObject({ manifestSha256, pages: 1, reviewed: 1, accepted: 1 })

    await writeFile(manifest, raw + '\n')
    expect(await runCli('review', manifest, decisions)).toEqual({
      code: 1, output: undefined, error: 'These decisions belong to a different manifest.',
    })
    await writeFile(manifest, '{"Croft ledger fixture":')
    expect(await runCli('review', manifest)).toEqual({ code: 1, output: undefined, error: 'The file is not valid JSON.' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('routes Paddle recovery through the configured local extractor', async () => {
  const pages = [{ page: 1, text: '', extraction: 'needs_ocr' }] as const
  const recovered = [{ page: 1, text: bankStatement, extraction: 'native' }] as const
  vi.mocked(readAuPages).mockResolvedValueOnce([...pages])
  vi.mocked(retryAuPagesWithPaddle).mockResolvedValueOnce([...recovered])
  try {
    const result = await runCli('sample.pdf', '--paddle-python', 'fixture-python', '--paddle-models', 'fixture-models')
    expect(result).toMatchObject({ code: 0, error: undefined })
    expect(retryAuPagesWithPaddle).toHaveBeenCalledWith('sample.pdf', pages, { python: 'fixture-python', models: 'fixture-models' })
    expect(JSON.parse(result.output).results).toMatchObject([{ documentType: 'bank-statement' }])
  } finally {
    vi.mocked(readAuPages).mockReset()
    vi.mocked(retryAuPagesWithPaddle).mockReset()
  }
})

it('requires a healthy local model and keeps an unambiguous rule result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tax-doc-au-cli-'))
  const input = join(directory, 'statement.txt')
  try {
    await writeFile(input, bankStatement)
    fetchMock.mockRejectedValueOnce(new Error('fixture unavailable'))
    expect(await runCli(input, '--laya')).toEqual({
      code: 1, output: undefined, error: 'No Laya server answered at http://127.0.0.1:8000/health.',
    })

    fetchMock.mockResolvedValueOnce(new Response('{}'))
    const result = await runCli(input, '--laya')
    expect(result).toMatchObject({ code: 0, error: undefined })
    expect(JSON.parse(result.output)).toMatchObject({
      mode: 'local-rules+laya', results: [{ documentType: 'bank-statement', method: 'rules', calls: 0 }],
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenLastCalledWith('http://127.0.0.1:8000/health', { redirect: 'error', signal: expect.any(AbortSignal) })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
