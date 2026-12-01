import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, expect, it, vi } from 'vitest'
import type { AuPage } from './classify.js'
import { readAuPages, retryAuDocumentsWithPaddle, retryAuPagesWithPaddle } from './input.js'

const { run } = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: run }),
}))

const native: AuPage = { page: 1, text: 'Bank statement\nOpening balance\nClosing balance', extraction: 'native' }
const scan: AuPage = { page: 2, text: '', extraction: 'needs_ocr' }
const options = { python: 'fixture-python', models: 'fixture-models' }
const warning = 'paddle_fallback_failed'
const processOptions = { timeout: 120_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }

beforeEach(() => {
  run.mockReset().mockRejectedValue(new Error('Unexpected process request'))
})

async function withFiles(action: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'tax-doc-input-'))
  try {
    await action(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function paddleResponse(response: unknown, stdin: { on: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> } | null = null) {
  run.mockReturnValueOnce(Object.assign(
    Promise.resolve({ stdout: JSON.stringify(response), stderr: '' }),
    { child: { stdin } },
  ))
}

it('reads text and BOM JSON and rejects unsupported or oversized input before extraction', async () => {
  await withFiles(async directory => {
    const text = join(directory, 'notes.MD')
    const json = join(directory, 'pages.JSON')
    const unsupported = join(directory, 'notes.csv')
    await writeFile(text, 'First fixture page\fSecond fixture page')
    await expect(readAuPages(text)).resolves.toEqual([
      { page: 1, text: 'First fixture page', extraction: 'native' },
      { page: 2, text: 'Second fixture page', extraction: 'native' },
    ])
    await writeFile(json, '\uFEFF' + JSON.stringify([native, scan]))
    await expect(readAuPages(json)).resolves.toEqual([native, scan])
    await writeFile(json, '{}')
    await expect(readAuPages(json)).rejects.toThrow('Supply between 1 and 500 pages.')
    await writeFile(unsupported, 'synthetic,only')
    await expect(readAuPages(unsupported)).rejects.toThrow('Supported inputs')
    const large = join(directory, 'large.pdf')
    await writeFile(large, '')
    await truncate(large, 50 * 1024 * 1024 + 1)
    await expect(readAuPages(large)).rejects.toThrow('Input exceeds the 50 MiB pilot limit.')
    expect(run).not.toHaveBeenCalled()
  })
})

it('uses the local PDF bridge and sanitises extraction failures', async () => {
  await withFiles(async directory => {
    const pdf = join(directory, 'fixture.PDF')
    const script = fileURLToPath(new URL('../../scripts/extract-au.py', import.meta.url))
    await writeFile(pdf, '%PDF synthetic fixture')
    run.mockResolvedValueOnce({ stdout: JSON.stringify([native, scan]), stderr: '' })
    await expect(readAuPages(pdf, { python: options.python, ocr: true })).resolves.toEqual([native, scan])
    expect(run).toHaveBeenLastCalledWith(options.python, ['-X', 'utf8', script, pdf, '--ocr'], processOptions)

    run.mockResolvedValueOnce({ stdout: 'unparseable Croft ledger output', stderr: '' })
    await expect(readAuPages(pdf)).rejects.toThrow(
      /^Local PDF extraction failed\. Check Python, pdf-inspector and the offline OCR runtime; no upload was attempted\.$/,
    )
    expect(run).toHaveBeenLastCalledWith('python', ['-X', 'utf8', script, pdf], processOptions)
  })
})

it('recovers only selected pages and preserves document and page order', async () => {
  const stdin = { on: vi.fn(), end: vi.fn() }
  const unclassified: AuPage = { page: 3, text: 'Contents unavailable', extraction: 'ocr' }
  const recognised: AuPage = { ...native, page: 4, extraction: 'ocr' }
  const failed: AuPage = { ...scan, page: 1, extraction: 'failed' }
  const recovered = { ...scan, text: 'Recovered body', extraction: 'ocr' }
  const recoveredThird = { ...unclassified, text: 'Recovered third page' }
  const recoveredOther = { ...failed, text: 'Recovered second file', extraction: 'ocr' }
  const unchanged = [native]
  paddleResponse([[recovered, recoveredThird], [recoveredOther]], stdin)

  await expect(retryAuDocumentsWithPaddle([
    { file: 'first.pdf', pages: [native, scan, unclassified, recognised] },
    { file: 'untouched.pdf', pages: unchanged },
    { file: 'other.PDF', pages: [failed] },
  ], options)).resolves.toEqual([[native, recovered, recoveredThird, recognised], unchanged, [recoveredOther]])
  const script = fileURLToPath(new URL('../../scripts/extract-paddle.py', import.meta.url))
  expect(run).toHaveBeenCalledExactlyOnceWith(options.python, ['-X', 'utf8', script, '--batch', resolve(options.models)], processOptions)
  expect(stdin.end).toHaveBeenCalledExactlyOnceWith(JSON.stringify([
    { file: resolve('first.pdf'), pages: [2, 3] },
    { file: resolve('other.PDF'), pages: [1] },
  ]))
  expect(stdin.on).toHaveBeenCalledExactlyOnceWith('error', expect.any(Function))
  const onError = stdin.on.mock.calls[0][1]
  expect(() => onError(new Error('Fixture stream closed'))).not.toThrow()
})

it.each([
  { pages: [{ ...scan, page: 3 }] },
  { pages: [] },
])('keeps the original page for only the document with an invalid recovery', async ({ pages }) => {
  const original = { ...scan, warnings: ['original_warning'] }
  const recovered = { ...scan, text: 'Recovered second file', extraction: 'ocr' }
  paddleResponse([pages, [recovered]])
  await expect(retryAuDocumentsWithPaddle([
    { file: 'first.pdf', pages: [native, original] },
    { file: 'second.pdf', pages: [scan] },
  ], options)).resolves.toEqual([[native, { ...original, warnings: ['original_warning', warning] }], [recovered]])
  expect(original.warnings).toEqual(['original_warning'])
})

it.each([{ response: [] }, { response: {} }])('marks affected documents when the batch response does not match', async ({ response }) => {
  paddleResponse(response)
  await expect(retryAuDocumentsWithPaddle([
    { file: 'first.pdf', pages: [native, scan] },
    { file: 'second.pdf', pages: [scan] },
    { file: 'untouched.pdf', pages: [native] },
  ], options)).resolves.toEqual([[native, { ...scan, warnings: [warning] }], [{ ...scan, warnings: [warning] }], [native]])
})

it('applies single-document recovery only to PDFs', async () => {
  await expect(retryAuPagesWithPaddle('fixture.txt', [native, scan], options)).rejects.toThrow('Paddle fallback accepts PDF input only.')
  expect(run).not.toHaveBeenCalled()
  const recovered = { ...scan, text: 'Recovered fixture page', extraction: 'ocr' }
  paddleResponse([[recovered]])
  await expect(retryAuPagesWithPaddle('fixture.pdf', [native, scan], options)).resolves.toEqual([native, recovered])
})
