import { basename } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { beforeEach, expect, it, vi } from 'vitest'

const { access, writeFile } = vi.hoisted(() => ({ access: vi.fn(), writeFile: vi.fn() }))
vi.mock('node:fs/promises', () => ({ access, writeFile, mkdir: vi.fn() }))
vi.mock('../src/state.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/state.js')>(),
  pdfPageCount: vi.fn(async () => 4),
  pdfPageLines: vi.fn(async (_file: string, page: number) => [
    [],
    ['Attention: This synthetic cover page does not describe the form on the following page.'],
    ['Fictional statement from Croft Manor', '1 First invented amount', '1 Duplicate label',
      '2 See instructions', '3 Second invented amount', '4 Third invented amount', '5 Fourth invented amount',
      '6 Fifth invented amount', '7 Sixth invented amount', '8 Seventh invented amount', '9 Eighth invented amount',
      '10 Overflow amount'],
    ['Later page with other fictional amounts and details that must not replace the title', '11 Later amount'],
  ][page - 1]),
}))

function workbook(rows: string, sharedStrings = '') {
  return zipSync({
    'xl/sharedStrings.xml': strToU8(`<sst>${sharedStrings}</sst>`),
    'xl/worksheets/sheet1.xml': strToU8(`<worksheet><sheetData>${rows}</sheetData></worksheet>`),
  })
}

beforeEach(() => {
  vi.resetModules()
  access.mockReset()
  writeFile.mockClear()
})

it('builds criteria and provenance from the workbook and cached or downloaded PDFs', async () => {
  const sheet = workbook('<row></row><row><c/></row><row><c></c></row>'
    + '<row><c t="s"><v>1</v></c></row><row><c t="s"><v>0</v></c></row>'
    + '<row><c t="s"><v>0</v></c></row><row><c><v>Form 1040</v></c></row>'
    + '<row><c><v>Form 8845</v></c></row><row><c><v>Form W-2</v></c></row>',
    '<si><t>Form 1040 Schedule A</t></si><si><t>Title &amp; notes</t></si>')
  access.mockImplementation(async (path: string) => {
    if (basename(path) !== 'form-1098.pdf') throw new Error('Cache miss')
  })
  const fetchPdf = vi.fn(async (url: string) => {
    if (url.endsWith('.xlsx')) return new Response(Buffer.from(sheet))
    if (['/f1040.pdf', '/f1040sa.pdf', '/f1098e.pdf', '/fw2.pdf'].some(name => url.endsWith(name))) {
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
  expect(Object.keys(criteria)).toEqual(['form-1040', 'form-1040-schedule-a', 'form-1098', 'form-1098-e', 'form-w-2'])
  expect(criteria['form-1040-schedule-a']).toMatchObject({
    parent: 'form-1040', pageCount: 4, title: expect.stringMatching(/^Fictional statement/),
  })
  expect(criteria['form-1098']).toMatchObject({
    title: expect.stringMatching(/^Mortgage Interest Statement/),
    boxes: ['1 First invented amount', '3 Second invented amount', '4 Third invented amount', '5 Fourth invented amount',
      '6 Fifth invented amount', '7 Sixth invented amount', '8 Seventh invented amount', '9 Eighth invented amount'],
    notFor: ['Form 1098-E'],
  })
  expect(manifest).toEqual([
    expect.objectContaining({ id: 'form-1040', source: 'mef', pages: 4, blankPages: [1] }),
    expect.objectContaining({ id: 'form-1040-schedule-a', source: 'mef', pages: 4, blankPages: [1] }),
    expect.objectContaining({ id: 'form-1098', source: 'info', pages: 4, blankPages: [1] }),
    expect.objectContaining({ id: 'form-1098-e', source: 'info', pages: 4, blankPages: [1] }),
    expect.objectContaining({ id: 'form-w-2', source: 'mef', pages: 4, blankPages: [1] }),
  ])
  expect(written.has('form-1098.pdf')).toBe(false)
  expect(written.has('form-1098-e.pdf')).toBe(true)
  expect(written.has('form-8845.pdf')).toBe(false)
  expect(fetchPdf).toHaveBeenCalledWith(expect.stringMatching(/\/f8845--2022\.pdf$/), expect.anything())
})

it('rejects a malformed workbook form ID before reading PDFs or writing criteria', async () => {
  const sheet = workbook('<row><c><v>Form Invalid</v></c></row>')
  const fetchPdf = vi.fn(async () => new Response(Buffer.from(sheet)))
  vi.stubGlobal('fetch', fetchPdf)
  try {
    await expect(import('../scripts/build-criteria.js')).rejects.toThrow('id violates grammar: form-invalid')
    expect(fetchPdf).toHaveBeenCalledTimes(1)
    expect(access).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each([undefined, 'form-1098-e'])('builds from cached PDFs with %s missing', async missing => {
  const sheet = workbook('<row><c><v>Form 1040</v></c></row>')
  access.mockImplementation(async path => {
    if (missing !== undefined && basename(path) === `${missing}.pdf`) throw new Error('Cache miss')
  })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('.xlsx')
    ? new Response(Buffer.from(sheet)) : new Response(null, { status: 404 })))
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  try {
    await import('../scripts/build-criteria.js')
    const content = writeFile.mock.calls.find(([path]) => basename(path) === 'criteria.json')?.[1]
    const criteria = JSON.parse(content)
    expect(Object.hasOwn(criteria, 'form-1098-e')).toBe(missing === undefined)
    expect(log.mock.calls.filter(([message]) => String(message).startsWith('not downloaded:')))
      .toEqual(missing ? [[`not downloaded: ${missing}`]] : [])
  } finally {
    log.mockRestore()
    vi.unstubAllGlobals()
  }
})
