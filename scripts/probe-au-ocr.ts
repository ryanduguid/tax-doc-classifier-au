import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { readAuPages, classifyAuRules } from '../src/au/index.js'

const python = process.argv[2] ?? 'python'
const inspectorVersion = execFileSync(python, ['-c', 'from importlib.metadata import version; print(version("pdf-inspector"))'],
  { encoding: 'utf8', timeout: 10000 }).trim()
const results = []
for (const file of ['scan.pdf', 'scan-skewed.pdf', 'scan-sideways.pdf']) {
  const start = performance.now()
  const pages = await readAuPages(fileURLToPath(new URL(`../eval/au/pdf/${file}`, import.meta.url)),
    { python, ocr: true })
  results.push({ file, elapsedMs: Math.round(performance.now() - start),
    pages: pages.map(p => ({ page: p.page, extraction: p.extraction, textCharacters: p.text.length,
      documentType: classifyAuRules(p).documentType, warnings: p.warnings ?? [] })) })
}
await writeFile(new URL('../eval/au/ocr-probe.json', import.meta.url), JSON.stringify({
  engine: `pdf-inspector ${inspectorVersion} / PP-OCRv6 Small / 200 dpi / review below 0.9`,
  platform: process.platform, syntheticOnly: true, headToHeadPaddleBenchmark: false, results,
}, null, 2) + '\n')
console.log(JSON.stringify(results, null, 2))
