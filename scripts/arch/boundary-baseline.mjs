// Boundary baseline: the page-import lint rule (eslint.config.js) is a warning while old imports remain. This
// counts those warnings and fails when the count rises above the recorded baseline, so the count can only go
// down. When it drops, lower the baseline in boundary-baseline.json in the same change.
//
//   node scripts/arch/boundary-baseline.mjs

import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ESLint } from "eslint"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../..")
const baselineFile = path.join(here, "boundary-baseline.json")
const baselineName = path.relative(root, baselineFile).replaceAll("\\", "/")
const PAGES = ["app", "popup", "reader"].map(page => `apps/extension/entrypoints/${page}/**/*.{ts,svelte}`)
const RULE = "no-restricted-imports"

const { pageImports: baseline } = JSON.parse(readFileSync(baselineFile, "utf8"))
if (!Number.isInteger(baseline) || baseline < 0) {
    console.error(`boundary-baseline: ${baselineName} needs a whole "pageImports" count`)
    process.exit(1)
}

const eslint = new ESLint({ cwd: root })
const results = await eslint.lintFiles(PAGES)
const found = results
    .flatMap(result =>
        result.messages
            .filter(message => message.ruleId === RULE && message.severity === 1)
            .map(message => `${path.relative(root, result.filePath).replaceAll("\\", "/")}:${message.line}`)
    )
    .sort()

if (found.length > baseline) {
    console.error(`boundary-baseline: ${found.length} page imports cross the boundary, baseline is ${baseline}.`)
    for (const where of found) console.error(`  ${where}`)
    console.error("Talk to the background through a runtime message instead of importing it.")
    process.exit(1)
}
if (found.length < baseline) {
    console.log(
        `boundary-baseline: ${found.length} page imports cross the boundary, below the baseline of ${baseline}. ` +
            `Lower "pageImports" in ${baselineName} to ${found.length}.`
    )
} else {
    console.log(`boundary-baseline: ${found.length} page imports cross the boundary (baseline ${baseline}).`)
}
