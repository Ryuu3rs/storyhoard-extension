// The full check: format, lint, types, both builds with their size budget, and every test. Everything but the tests
// runs side by side. The tests run after that on their own, because some have time limits. All steps finish even when
// one fails, so one run shows every problem. On a CI runner, which has few processors, they run one by one and
// without caches.
// With --short: no builds, and only the tests that the branch's changes can reach. With --quick, the check before a
// push: no tests either. The full check of every pull request runs on GitHub.
// On a PC that has the `vtest` command, test files that already passed on exactly the same code are left out. With
// --all they run too: use that before a release. On a CI runner every test always runs.
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const onCi = Boolean(process.env.CI)
const quick = process.argv.includes("--quick")
const short = quick || process.argv.includes("--short")
const cache = name => (onCi ? "" : `--cache --cache-strategy content --cache-location node_modules/.cache/${name}`)
const steps = {
    format: `npx prettier --check . ${cache("prettier-check")}`,
    lint: `npx eslint . ${cache("eslint-check")}`,
    ...(short
        ? { types: "npm run typecheck" }
        : {
              "types and builds":
                  "npm run typecheck && npm run build && npm run build:firefox && npm run check:bundle-budget"
          })
}
// The packages that vitest tests. The two servers have a few quick tests of another kind, which GitHub runs.
const tested = ["apps/extension", "contracts", "normalize", "source-engine", "source-sdk", "sources", "test-fixtures"]
    .map(name => `--workspace ${name.includes("/") ? name : `packages/${name}`}`)
    .join(" ")
const vtestFile = process.platform === "win32" ? "vtest.cmd" : "vtest"
const hasVtest =
    !onCi && (process.env.PATH ?? "").split(path.delimiter).some(folder => fs.existsSync(path.join(folder, vtestFile)))

// Packages whose tests are not vitest's, read from the package files so that a new package is never left out.
function otherTests() {
    const read = folder => JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8"))
    return read(".")
        .workspaces.flatMap(entry =>
            entry.endsWith("/*")
                ? fs.readdirSync(entry.slice(0, -2)).map(name => `${entry.slice(0, -1)}${name}`)
                : [entry]
        )
        .filter(folder => fs.existsSync(path.join(folder, "package.json")))
        .filter(folder => !/\bvitest\b/.test(read(folder).scripts?.test ?? "vitest"))
        .map(folder => `--workspace ${folder}`)
        .join(" ")
}

function testCommand() {
    if (!hasVtest) {
        return short ? `npm exec ${tested} -- vitest run --changed origin/main --passWithNoTests` : "npm run test"
    }
    if (short) return "vtest --changed origin/main --passWithNoTests"
    return `vtest --passWithNoTests${process.argv.includes("--all") ? " --all" : ""} && npm run test ${otherTests()}`
}
const tests = [short ? "tests of what changed" : "tests", testCommand()]

function run(command) {
    return new Promise(resolve => {
        const started = performance.now()
        const child = spawn(command, { shell: true })
        let output = ""
        child.stdout.on("data", data => (output += data))
        child.stderr.on("data", data => (output += data))
        child.on("close", code => resolve({ code, output, seconds: Math.round((performance.now() - started) / 1000) }))
    })
}

const failed = []
async function step([name, command]) {
    const { code, output, seconds } = await run(command)
    const totals = output
        .split("\n")
        .filter(line => /^\W*(\[\d+m)*\s*Tests .*(passed|failed)|^vtest: left out/.test(line))
    console.log([`${code === 0 ? "ok    " : "FAILED"} ${name} (${seconds}s)`, ...totals].join("\n"))
    if (code !== 0) failed.push({ name, output })
}
if (onCi) for (const entry of Object.entries(steps)) await step(entry)
else await Promise.all(Object.entries(steps).map(step))
if (!quick) await step(tests)
for (const { name, output } of failed) console.log(`\n===== ${name} =====\n${output.trimEnd()}`)
if (failed.length > 0) console.log(`\ncheck failed: ${failed.map(step => step.name).join(", ")}`)
// Not process.exit(): on a CI runner that ends the process before a long log is written out.
process.exitCode = failed.length > 0 ? 1 : 0
