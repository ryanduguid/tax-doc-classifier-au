import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const files = vi.hoisted(() => ({ access: vi.fn(), mkdir: vi.fn(), readFile: vi.fn(), writeFile: vi.fn() }))
vi.mock('node:fs/promises', () => files)

const fetchPdf = vi.fn<typeof fetch>()
const root = fileURLToPath(new URL('.', import.meta.url))
const blank = join(root, 'corpus', 'blank')
const fresh = { id: 'new-fixture', source: 'demo', url: 'https://example.invalid/new.pdf', pages: 1, blankPages: [] }
const existing = { ...fresh, id: 'kept-fixture', url: 'https://example.invalid/kept.pdf' }

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  vi.stubGlobal('fetch', fetchPdf)
  fetchPdf.mockRejectedValue(new Error('Unexpected network request'))
  files.access.mockRejectedValue(Object.assign(new Error('Missing fixture'), { code: 'ENOENT' }))
})
afterEach(() => { vi.unstubAllGlobals() })

it('fetches a missing PDF and leaves a present file intact', async () => {
  files.readFile.mockResolvedValue(JSON.stringify([existing, fresh]))
  files.access.mockImplementation(async path => {
    if (path !== join(blank, 'kept-fixture.pdf')) throw Object.assign(new Error('Missing fixture'), { code: 'ENOENT' })
  })
  const body = '%PDF synthetic fixture'
  const bytes = new TextEncoder().encode(body)
  fetchPdf.mockResolvedValueOnce(new Response(body))
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  try {
    await import('./download.js')
    expect(files.readFile).toHaveBeenCalledExactlyOnceWith(join(root, 'manifest.json'), 'utf8')
    expect(files.mkdir).toHaveBeenCalledExactlyOnceWith(blank, { recursive: true })
    expect(fetchPdf).toHaveBeenCalledExactlyOnceWith(fresh.url, { headers: { 'User-Agent': 'Mozilla/5.0 tax-doc-classifier-eval' } })
    expect(files.writeFile).toHaveBeenCalledExactlyOnceWith(join(blank, 'new-fixture.pdf'), bytes)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('1 downloaded, 1 already present, 2 forms'))
  } finally {
    log.mockRestore()
  }
})

it.each([
  { status: 503, body: '%PDF synthetic fixture', error: 'HTTP 503' },
  { status: 200, body: 'not a document', error: 'not a PDF' },
])('refuses $error without writing a file', async ({ status, body, error }) => {
  files.readFile.mockResolvedValue(JSON.stringify([fresh]))
  fetchPdf.mockResolvedValueOnce(new Response(body, { status }))
  await expect(import('./download.js')).rejects.toThrow(fresh.url + ': ' + error)
  expect(files.writeFile).not.toHaveBeenCalled()
})
