import { basename } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { expect, it, vi } from 'vitest'

const { access, writeFile } = vi.hoisted(() => ({ access: vi.fn(), writeFile: vi.fn() }))
vi.mock('node:fs/promises', () => ({ access, writeFile, mkdir: vi.fn() }))
vi.mock('../src/state.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/state.js')>(),
  pdfPageCount: vi.fn(async () => 3),
  pdfPageLines: vi.fn(async (_file: string, page: number) => [
    [],
    ['Attention: This synthetic cover page does not describe the form on the following page.'],
    ['Fictional statement for fixture testing only', '1 First invented amount', '1 Duplicate label',
      '2 See instructions', '3 Second invented amount'],
  ][page - 1]),
}))

it('builds criteria and provenance from the workbook and cached or downloaded PDFs', async () => {
  const workbook = zipSync({
    'xl/sharedStrings.xml': strToU8('<sst><si><t>Form 1040 Schedule A</t></si><si><t>Title &amp; notes</t></si></sst>'),
    'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row></row><row><c/></row>'
      + '<row><c t="s"><v>1</v></c></row><row><c t="s"><v>0</v></c></row>'
      + '<row><c t="s"><v>0</v></c></row><row><c><v>Form 1040</v></c></row>'
      + '<row><c><v>Form 8845</v></c></row>'
      + '</sheetData></worksheet>'),
  })
  access.mockImplementation(async (path: string) => {
    if (basename(path) !== 'form-1098.pdf') throw new Error('Cache miss')
  })
  const fetchPdf = vi.fn(async (url: string) => {
    if (url.endsWith('.xlsx')) return new Response(Buffer.from(workbook))
    if (['/f1040.pdf', '/f1040sa.pdf', '/f1098e.pdf'].some(name => url.endsWith(name))) {
      return new Response('%PDF fixture')
    }
    if (url.endsWith('/f8845--2022.pdf')) return new Response('Not a PDF')
    return new Response(null, { status: 404 })
  })

  vi.stubGlobal('fetch', fetchPdf)
  try {
    await import('../scripts/build-criteria.js')
  } finally {
    vi.unstubAllGlobals()
  }

  const written = new Map(writeFile.mock.calls.map(([filename, content]) => [basename(filename), content]))
  const criteria = JSON.parse(written.get('criteria.json'))
  const manifest = JSON.parse(written.get('manifest.json'))
  expect(Object.keys(criteria)).toEqual(['form-1040', 'form-1040-schedule-a', 'form-1098', 'form-1098-e'])
  expect(criteria['form-1040-schedule-a']).toMatchObject({
    parent: 'form-1040', pageCount: 3, title: expect.stringMatching(/^Fictional statement/),
  })
  expect(criteria['form-1098']).toMatchObject({
    title: expect.stringMatching(/^Mortgage Interest Statement/),
    boxes: ['1 First invented amount', '3 Second invented amount'],
    notFor: ['Form 1098-E'],
  })
  expect(manifest).toEqual([
    expect.objectContaining({ id: 'form-1040', source: 'mef', pages: 3, blankPages: [1] }),
    expect.objectContaining({ id: 'form-1040-schedule-a', source: 'mef', pages: 3, blankPages: [1] }),
    expect.objectContaining({ id: 'form-1098', source: 'info', pages: 3, blankPages: [1] }),
    expect.objectContaining({ id: 'form-1098-e', source: 'info', pages: 3, blankPages: [1] }),
  ])
  expect(written.has('form-1098.pdf')).toBe(false)
  expect(written.has('form-1098-e.pdf')).toBe(true)
  expect(written.has('form-8845.pdf')).toBe(false)
  expect(fetchPdf).toHaveBeenCalledWith(expect.stringMatching(/\/f8845--2022\.pdf$/), expect.anything())
})
