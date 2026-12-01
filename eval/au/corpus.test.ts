import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { FILES, loadCorpus } from './corpus.js'

const temporary: string[] = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function copyCorpusFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'au-corpus-'))
  temporary.push(directory)
  for (const file of FILES) {
    await copyFile(new URL(`./${file}.json`, import.meta.url), join(directory, `${file}.json`))
  }
  return directory
}

it('loads the original corpus with every current regression case', async () => {
  const { datasets } = await loadCorpus()
  expect(datasets.development).toHaveLength(15)
  expect(datasets['held-out']).toHaveLength(42)
  expect(datasets.regression.length).toBeGreaterThanOrEqual(35)
  expect(datasets.hardening.length).toBeGreaterThanOrEqual(23)
})

it.each(['development', 'held-out'])('rejects relabelled %s fixtures even when counts stay equal', async name => {
  const directory = await copyCorpusFixture()
  const path = join(directory, `${name}.json`)
  const rows = JSON.parse(await readFile(path, 'utf8'))
  rows[0].label = rows[0].label === 'unknown' ? 'tax-invoice' : 'unknown'
  await writeFile(path, JSON.stringify(rows, null, 2) + '\n')
  await expect(loadCorpus(pathToFileURL(directory + sep))).rejects.toThrow(`Original ${name} corpus changed`)
})

it.each([
  ['Duplicate fixture, layout group or text across corpus', [
    { id: 'coverage-case-a', group: 'coverage-shared-layout', label: 'unknown', text: 'Synthetic corpus case A.', extraction: 'native' },
    { id: 'coverage-case-b', group: 'coverage-shared-layout', label: 'unknown', text: 'Synthetic corpus case B.', extraction: 'native' },
  ]],
  ['Invalid truth label', [
    { id: 'coverage-case-c', group: 'coverage-new-layout', label: 'invented', text: 'Synthetic corpus case C.', extraction: 'native' },
  ]],
] as const)('rejects a malformed new corpus with %s', async (error, rows) => {
  const directory = await copyCorpusFixture()
  await writeFile(join(directory, 'hardening.json'), JSON.stringify(rows) + '\n')
  await expect(loadCorpus(pathToFileURL(directory + sep))).rejects.toThrow(error)
})
