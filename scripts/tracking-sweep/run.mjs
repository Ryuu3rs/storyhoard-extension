// Tracking-accuracy sweep: runs every test the manifest (classes.json) names for the Discord bug classes and
// writes one result per commit, which the release gate reads. A listed test that is gone, renamed or not run
// counts against the class, so coverage cannot disappear silently.
//
//   node scripts/tracking-sweep/run.mjs [--build] [--lanes unit,chromium,firefox] [--ledger <issue-ledger.md>]
//                                       [--record <dir>]
//
// Browser lanes only run against builds this script made for the head commit (--build stamps each build with
// the commit), so a build left over from another commit can never pass. A run on a tree with uncommitted
// changes still runs, but its verdict is fail: the result would not belong to the commit it names.

import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../..")
const runnerDir = path.join(root, "tooling", "browser-tests", "runner")
const LANES = ["unit", "chromium", "firefox"]

function parseArgs(argv) {
    const args = { lanes: LANES, ledger: process.env.SWEEP_LEDGER, record: undefined, build: false }
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]
        if (a === "--lanes") args.lanes = argv[++i].split(",").map(s => s.trim())
        else if (a === "--ledger") args.ledger = argv[++i]
        else if (a === "--record") args.record = argv[++i]
        else if (a === "--build") args.build = true
        else throw new Error(`unknown argument ${a}`)
    }
    for (const lane of args.lanes) if (!LANES.includes(lane)) throw new Error(`unknown lane ${lane}`)
    return args
}

function run(command, cwd, env = {}, timeout = 20 * 60_000) {
    const started = Date.now()
    const result = spawnSync(command, {
        cwd,
        shell: true,
        encoding: "utf8",
        env: { ...process.env, ...env },
        timeout,
        maxBuffer: 256 * 1024 * 1024
    })
    return { code: result.status ?? 1, out: `${result.stdout ?? ""}${result.stderr ?? ""}`, ms: Date.now() - started }
}

const git = args => run(`git ${args}`, root).out.trim()

function workspaceOf(file) {
    let dir = path.dirname(path.join(root, file))
    while (dir.startsWith(root) && dir !== root) {
        if (existsSync(path.join(dir, "package.json"))) return dir
        dir = path.dirname(dir)
    }
    return root
}

function hostsIn(text) {
    return [...text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map(m => m[1].toLowerCase())
}

function neutralHost(host, manifest) {
    if (manifest.allowedHosts.includes(host)) return true
    return manifest.neutralHosts.some(suffix => host === suffix.replace(/^\./, "") || host.endsWith(suffix))
}

function statusFromVitest(assertions) {
    if (assertions.length === 0) return "not-found"
    if (assertions.some(a => a.status === "failed")) return "fail"
    if (assertions.every(a => a.status === "passed")) return "pass"
    return "skipped"
}

function runUnitLane(tests, log) {
    const byWorkspace = new Map()
    for (const t of tests) {
        const ws = workspaceOf(t.file)
        if (!byWorkspace.has(ws)) byWorkspace.set(ws, new Set())
        byWorkspace.get(ws).add(t.file)
    }
    const results = new Map()
    for (const [ws, files] of byWorkspace) {
        const outFile = path.join(tmpdir(), `tracking-sweep-vitest-${process.pid}-${results.size}.json`)
        const rel = [...files].map(f => path.relative(ws, path.join(root, f)).split(path.sep).join("/"))
        log(`unit: ${path.relative(root, ws) || "."} (${rel.length} files)`)
        const r = run(
            `npx vitest run ${rel.map(f => `"${f}"`).join(" ")} --reporter=json --outputFile="${outFile}"`,
            ws
        )
        const report = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) : { testResults: [] }
        rmSync(outFile, { force: true })
        for (const file of files) {
            const abs = path.join(root, file)
            const suite = report.testResults.find(s => path.resolve(s.name) === path.resolve(abs))
            results.set(file, { suite, code: r.code, ms: r.ms })
        }
    }
    for (const t of tests) {
        const { suite } = results.get(t.file)
        if (!suite) {
            t.status = "fail"
            t.detail = "the file did not run"
            continue
        }
        const hits = (suite.assertionResults ?? []).filter(a => (a.fullName ?? a.title).includes(t.grep))
        t.status = suite.assertionResults?.length ? statusFromVitest(hits) : "fail"
        if (!suite.assertionResults?.length) t.detail = "the file failed to load"
    }
}

function collectSpecs(suite, out = []) {
    for (const spec of suite.specs ?? [])
        out.push({ file: spec.file ?? suite.file, title: spec.title, tests: spec.tests })
    for (const child of suite.suites ?? []) collectSpecs(child, out)
    return out
}

function runChromiumLane(tests, log) {
    const files = [...new Set(tests.map(t => path.basename(t.file)))]
    const outFile = path.join(tmpdir(), `tracking-sweep-playwright-${process.pid}.json`)
    log(`chromium: ${files.length} spec files`)
    run(`npx playwright test ${files.join(" ")} --config playwright.config.js --reporter=json --retries=1`, runnerDir, {
        PLAYWRIGHT_JSON_OUTPUT_FILE: outFile
    })
    const report = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) : { suites: [] }
    rmSync(outFile, { force: true })
    const specs = report.suites.flatMap(s => collectSpecs(s))
    for (const t of tests) {
        const hits = specs.filter(
            s => path.basename(s.file ?? "") === path.basename(t.file) && s.title.includes(t.grep)
        )
        const states = hits.flatMap(s => s.tests.map(x => x.status))
        if (states.length === 0) t.status = "not-found"
        else if (states.includes("unexpected")) t.status = "fail"
        else if (states.includes("flaky")) t.status = "flaky"
        else if (states.every(s => s === "expected")) t.status = "pass"
        else t.status = "skipped"
    }
}

function runFirefoxLane(tests, log) {
    const byFile = new Map()
    for (const file of new Set(tests.map(t => t.file))) {
        const script = `./src/${path.basename(file)}`
        log(`firefox: ${script}`)
        let r = run(`node ${script}`, runnerDir)
        let retried = false
        if (r.code !== 0) {
            log(`firefox: ${script} failed, retrying once. Its output:\n${r.out.split("\n").slice(-12).join("\n")}`)
            r = run(`node ${script}`, runnerDir)
            retried = true
        }
        byFile.set(file, { r, retried })
    }
    // A Firefox script prints "PASS <label>" for each check it passed, so a test counts only when its own label
    // was printed by a run that exited cleanly, not merely because the label appears in the file.
    for (const t of tests) {
        const { r, retried } = byFile.get(t.file)
        const printed = r.out.split(/\r?\n/).some(line => line.trim().startsWith(`PASS ${t.grep}`))
        if (r.code !== 0) t.status = "fail"
        else if (!printed) t.status = "not-found"
        else t.status = retried ? "flaky" : "pass"
        if (t.status !== "pass") t.detail = "see the sweep console output"
    }
}

// Ledger lines carry a class tag like [N] or [D]. A tagged line is open while it says OPEN, KNOWN,
// UNREPRODUCED or UNVERIFIED and not CLOSED. Only line numbers leave this function: the ledger is private and
// may name sites, and the result is recorded in shared docs.
function openLedgerLines(ledgerPath, classIds) {
    const open = Object.fromEntries(classIds.map(id => [id, []]))
    if (!ledgerPath || !existsSync(ledgerPath)) return { read: false, open }
    const lines = readFileSync(ledgerPath, "utf8").split(/\r?\n/)
    lines.forEach((line, index) => {
        if (!/\b(OPEN|KNOWN|UNREPRODUCED|UNVERIFIED)\b/.test(line) || /\bCLOSED\b/.test(line)) return
        for (const m of line.matchAll(/\[([A-Z])\]/g)) if (open[m[1]]) open[m[1]].push(index + 1)
    })
    return { read: true, open }
}

function main() {
    const args = parseArgs(process.argv.slice(2))
    const log = message => console.log(`[sweep] ${message}`)
    const manifest = JSON.parse(readFileSync(path.join(here, "classes.json"), "utf8"))
    const headSha = git("rev-parse HEAD")
    const dirty = git("status --porcelain").length > 0
    const version = JSON.parse(readFileSync(path.join(root, "apps", "extension", "package.json"), "utf8")).version

    const tests = manifest.classes.flatMap(c => c.tests.map(t => ({ ...t, classId: c.id, status: "not-run" })))
    const missingTests = []
    const hostProblems = []
    for (const t of tests) {
        const abs = path.join(root, t.file)
        const text = existsSync(abs) ? readFileSync(abs, "utf8") : undefined
        if (text === undefined || !text.includes(t.grep)) {
            t.status = "missing"
            t.detail = text === undefined ? "file not found" : "test title not found in the file"
            missingTests.push(t.id)
            continue
        }
        if (t.sweepFixture) {
            const bad = [...new Set(hostsIn(text).filter(h => !neutralHost(h, manifest)))]
            if (bad.length) hostProblems.push({ id: t.id, file: t.file, hosts: bad.length })
        }
    }

    const builds = {
        chromium: { dir: path.join(root, "apps", "extension", ".output", "chrome-mv3"), script: "build" },
        firefox: { dir: path.join(root, "apps", "extension", ".output", "firefox-mv3"), script: "build:firefox" }
    }
    const stampFor = lane => path.join(builds[lane].dir, ".sweep-head")
    const wanted = dirty ? `${headSha}-dirty` : headSha
    if (args.build) {
        for (const lane of ["chromium", "firefox"].filter(l => args.lanes.includes(l))) {
            log(`building ${lane}`)
            const r = run(`npm run ${builds[lane].script}`, root)
            if (r.code !== 0) {
                console.log(r.out.split("\n").slice(-20).join("\n"))
                throw new Error(`npm run ${builds[lane].script} failed`)
            }
            writeFileSync(stampFor(lane), wanted)
        }
    }
    const lanes = {}
    for (const lane of LANES) {
        const laneTests = tests.filter(t => t.kind === lane && t.status !== "missing")
        if (!args.lanes.includes(lane)) {
            lanes[lane] = "not run (lane not selected)"
            continue
        }
        if (lane !== "unit") {
            const stamp = existsSync(stampFor(lane)) ? readFileSync(stampFor(lane), "utf8").trim() : ""
            if (stamp !== wanted) {
                lanes[lane] = "not run (no build made by --build for the head commit)"
                for (const t of laneTests) t.detail = lanes[lane]
                continue
            }
        }
        if (laneTests.length === 0) {
            lanes[lane] = "no tests"
            continue
        }
        if (lane === "unit") runUnitLane(laneTests, log)
        if (lane === "chromium") runChromiumLane(laneTests, log)
        if (lane === "firefox") runFirefoxLane(laneTests, log)
        lanes[lane] = laneTests.every(t => t.status === "pass") ? "pass" : "fail"
    }
    lanes.firefoxAndroid = "not covered (no device)"

    const ledger = openLedgerLines(
        args.ledger,
        manifest.classes.map(c => c.id)
    )
    const classes = manifest.classes.map(c => {
        const mine = tests.filter(t => t.classId === c.id)
        const count = s => mine.filter(t => t.status === s).length
        const bad = mine.filter(t => ["fail", "flaky", "missing", "not-found", "skipped"].includes(t.status)).length
        const verdict = bad > 0 ? "fail" : count("not-run") > 0 ? "incomplete" : "pass"
        return {
            id: c.id,
            name: c.name,
            tests: mine.length,
            pass: count("pass"),
            fail: count("fail") + count("missing") + count("not-found"),
            flaky: count("flaky"),
            skipped: count("skipped"),
            notRun: count("not-run"),
            openLedger: ledger.read ? { count: ledger.open[c.id].length, lines: ledger.open[c.id] } : "ledger not read",
            gaps: c.gaps ?? [],
            verdict,
            results: mine.map(({ id, kind, file, grep, incident, status, detail }) => ({
                id,
                kind,
                file,
                grep,
                incident,
                status,
                ...(detail ? { detail } : {})
            }))
        }
    })

    const problems = []
    if (dirty) problems.push("uncommitted changes: the result would not belong to the head commit")
    if (hostProblems.length) problems.push("a sweep fixture uses a host that is not neutral")
    if (!ledger.read) problems.push("ledger not read (pass --ledger or set SWEEP_LEDGER)")
    const allLanes = LANES.every(l => lanes[l] === "pass" || lanes[l] === "no tests")
    if (!allLanes) problems.push("not every lane ran and passed")
    const verdict = problems.length === 0 && classes.every(c => c.verdict === "pass") ? "pass" : "fail"

    const result = {
        schema: 1,
        version,
        headSha,
        dirty,
        ranAt: new Date().toISOString(),
        lanes,
        hygiene: { hostsOk: hostProblems.length === 0, hostProblems, missingTests },
        problems,
        classes,
        verdict
    }

    const outDir = path.join(here, "out")
    mkdirSync(outDir, { recursive: true })
    const base = `sweep-${headSha.slice(0, 8)}`
    const jsonPath = path.join(outDir, `${base}.json`)
    const mdPath = path.join(outDir, `${base}.md`)
    writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`)
    writeFileSync(mdPath, markdown(result))
    if (args.record) {
        mkdirSync(args.record, { recursive: true })
        copyFileSync(jsonPath, path.join(args.record, `${base}.json`))
        copyFileSync(mdPath, path.join(args.record, `${base}.md`))
        log(`recorded in ${args.record}`)
    }
    console.log(markdown(result))
    log(`result: ${path.relative(root, jsonPath)}`)
    process.exit(verdict === "pass" ? 0 : 1)
}

function markdown(r) {
    const rows = r.classes.map(c => {
        const open = typeof c.openLedger === "string" ? "not read" : String(c.openLedger.count)
        return `| ${c.id} | ${c.name} | ${c.tests} | ${c.pass} | ${c.fail} | ${c.flaky} | ${c.notRun} | ${open} | ${c.gaps.length} | ${c.verdict} |`
    })
    const failing = r.classes
        .flatMap(c => c.results)
        .filter(t => t.status !== "pass")
        .map(
            t =>
                `- ${t.id} (${t.kind}) ${t.status}: ${t.file} "${t.grep}"${t.detail ? `, ${t.detail.split("\n")[0]}` : ""}`
        )
    return [
        `# Tracking sweep ${r.headSha.slice(0, 8)} (extension ${r.version}): ${r.verdict.toUpperCase()}`,
        "",
        `Ran ${r.ranAt}. Lanes: ${Object.entries(r.lanes)
            .map(([k, v]) => `${k} ${v}`)
            .join("; ")}.`,
        "",
        "| Class | Name | Tests | Pass | Fail | Flaky | Not run | Open ledger | Known gaps | Verdict |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ...rows,
        "",
        ...(r.problems.length ? ["Problems:", ...r.problems.map(p => `- ${p}`), ""] : []),
        ...(failing.length ? ["Not passing:", ...failing, ""] : [])
    ].join("\n")
}

main()
