import { execSync } from "node:child_process"
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { artifactsDirectory, repositoryRoot } from "../src/paths.js"
import { summarizeSamples } from "./stats.js"

// Chromium perf benchmarks 1-4 of EXT_PERF_AUDIT section 5, against the perf build. See README.md.
const runnerRequire = createRequire(path.join(repositoryRoot, "tooling", "browser-tests", "runner", "package.json"))
const { chromium } = runnerRequire("playwright")

const { values: options } = parseArgs({
    options: {
        runs: { type: "string", default: process.env.PERF_RUNS ?? "15" },
        titles: { type: "string", default: process.env.PERF_TITLES ?? "1000" },
        bench: { type: "string", default: "sw,app,refresh,hidden,keys,popup" },
        extension: {
            type: "string",
            default: path.join(repositoryRoot, "apps", "extension", ".output", "chrome-mv3-perf")
        },
        "wait-idle": { type: "boolean", default: false },
        headed: { type: "boolean", default: false }
    }
})

const RUNS = Number(options.runs)
const TITLE_COUNTS = options.titles.split(",").map(Number)
const BENCHES = new Set(options.bench.split(","))
const EXTENSION = path.resolve(options.extension)
const RESULTS = path.join(artifactsDirectory, "perf")
const HIDDEN_READS = 20
const HIDDEN_READ_GAP_MS = 400
const QUIET_MS = 1000
const SEARCH_TEXT = "fixture 12"
const HOSTS = ["a", "b", "c", "d", "e", "f", "g", "h"].map(letter => `reader-${letter}.example.invalid`)

// The fixture's ids, as src/perf/fixture.ts writes them.
const mangaId = index => `${HOSTS[index % HOSTS.length]}:perf-series-${String(index + 1).padStart(4, "0")}`

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function cpuBusyPercent(sampleMs = 1000) {
    const read = () =>
        os.cpus().reduce(
            (sum, cpu) => {
                const total = Object.values(cpu.times).reduce((a, b) => a + b, 0)
                return { idle: sum.idle + cpu.times.idle, total: sum.total + total }
            },
            { idle: 0, total: 0 }
        )
    const start = read()
    await sleep(sampleMs)
    const end = read()
    const total = end.total - start.total
    return total > 0 ? Math.round((1 - (end.idle - start.idle) / total) * 1000) / 10 : 0
}

async function idleCheck() {
    let busy = await cpuBusyPercent()
    for (let waited = 0; options["wait-idle"] && busy >= 10 && waited < 60; waited += 1) busy = await cpuBusyPercent()
    if (busy >= 10) console.warn(`  machine not idle: CPU ${busy}% busy before this sample`)
    return busy
}

async function launch(userDataDir) {
    return chromium.launchPersistentContext(userDataDir, {
        channel: "chromium",
        headless: !options.headed,
        args: [
            `--disable-extensions-except=${EXTENSION}`,
            `--load-extension=${EXTENSION}`,
            // Every outside host fails to resolve, so no sample talks to a real service or waits on one.
            "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost"
        ]
    })
}

async function extensionWorker(context) {
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker", { timeout: 30_000 })
    return worker
}

const snapshot = worker => worker.evaluate(() => globalThis.__amrPerf.snapshot())

const activityOf = snap =>
    snap.handlerTotal +
    Object.values(snap.counters.ipc).reduce((a, b) => a + b, 0) +
    Object.values(snap.counters.idbRows).reduce((a, b) => a + b, 0) +
    Math.round(Object.values(snap.counters.idbMs).reduce((a, b) => a + b, 0))

// Waits until the worker has handled no message, made no counted API call and done no IndexedDB work for
// QUIET_MS (at most `limitMs`).
async function settle(worker, limitMs = 20_000) {
    const deadline = Date.now() + limitMs
    let last = activityOf(await snapshot(worker))
    let quietSince = Date.now()
    while (Date.now() < deadline) {
        await sleep(200)
        const current = activityOf(await snapshot(worker))
        if (current !== last) {
            last = current
            quietSince = Date.now()
        } else if (Date.now() - quietSince >= QUIET_MS) return true
    }
    return false
}

const sumValues = record => Object.values(record).reduce((a, b) => a + b, 0)

function deltaRecord(after, before) {
    const out = {}
    for (const [key, value] of Object.entries(after)) {
        const delta = value - (before[key] ?? 0)
        if (delta !== 0) out[key] = Math.round(delta * 10) / 10
    }
    return out
}

// What the worker did between two snapshots, leaving out the message types that triggered it.
function workerDelta(before, after, excludeTypes = []) {
    const handlers = after.handlers.filter(sample => sample.at > before.now && !excludeTypes.includes(sample.type))
    const byType = {}
    for (const sample of handlers) {
        byType[sample.type] ??= { count: 0, ms: 0, bytes: 0 }
        byType[sample.type].count += 1
        byType[sample.type].ms += sample.ms
        byType[sample.type].bytes += sample.bytes
    }
    const idbMs = deltaRecord(after.counters.idbMs, before.counters.idbMs)
    const idbRows = deltaRecord(after.counters.idbRows, before.counters.idbRows)
    return {
        messages: handlers.length,
        handlerMs: handlers.reduce((sum, sample) => sum + sample.ms, 0),
        responseBytes: handlers.reduce((sum, sample) => sum + sample.bytes, 0),
        idbMs: sumValues(idbMs),
        idbRowsWritten: sumValues(idbRows),
        storageLocalBytes: after.counters.storageLocalBytes - before.counters.storageLocalBytes,
        ipc: sumValues(after.counters.ipc) - sumValues(before.counters.ipc),
        detail: { byType, idbMs, idbRows }
    }
}

const markTime = (marks, name) => marks.find(mark => mark.name === name)?.startTime

async function waitForMark(page, name, timeout = 60_000) {
    await page.waitForFunction(mark => performance.getEntriesByName(mark).length > 0, name, { timeout })
    return page.evaluate(mark => performance.getEntriesByName(mark)[0].startTime, name)
}

async function seedTemplate(titles) {
    const dir = await mkdtemp(path.join(os.tmpdir(), `amr-perf-template-${titles}-`))
    const context = await launch(dir)
    try {
        const worker = await extensionWorker(context)
        const extensionId = new URL(worker.url()).host
        const page = await context.newPage()
        await page.goto(`chrome-extension://${extensionId}/perf.html`)
        await page.waitForSelector("#status[data-ready]")
        const counts = await page.evaluate(count => globalThis.__amrPerfSeed({ titles: count }), titles)
        await settle(worker, 60_000)
        const browserVersion = context.browser()?.version() ?? (await worker.evaluate(() => navigator.userAgent))
        return { dir, counts, browserVersion }
    } finally {
        await context.close()
    }
}

async function benchSw(worker) {
    const deadline = Date.now() + 30_000
    let snap = await snapshot(worker)
    while (markTime(snap.marks, "amr:gate-open") === undefined && Date.now() < deadline) {
        await sleep(50)
        snap = await snapshot(worker)
    }
    const evalEnd = markTime(snap.marks, "amr:sw-eval-end")
    const gateOpen = markTime(snap.marks, "amr:gate-open")
    return {
        evalMs: evalEnd,
        gateMs: gateOpen !== undefined && evalEnd !== undefined ? gateOpen - evalEnd : undefined,
        gateOpenMs: gateOpen,
        ipcToGate: snap.ipcAtGate ? sumValues(snap.ipcAtGate) : undefined
    }
}

async function benchAppOpen(context, worker, extensionId) {
    const before = await snapshot(worker)
    const app = await context.newPage()
    await app.goto(`chrome-extension://${extensionId}/app.html`)
    const paintedMs = await waitForMark(app, "amr:app-library-painted")
    await app.getByRole("searchbox", { name: "Search library" }).waitFor({ timeout: 10_000 })
    const longTaskMs = await app.evaluate(
        until =>
            globalThis.__amrPerfPage.state.longTasks.reduce(
                (sum, task) => sum + Math.max(0, Math.min(task.start + task.duration, until) - task.start),
                0
            ),
        paintedMs
    )
    await settle(worker)
    const work = workerDelta(before, await snapshot(worker))
    return { app, result: { paintedMs, longTaskMs, ...work } }
}

async function benchRefresh(app, worker, run) {
    await settle(worker)
    const before = await snapshot(worker)
    await app.evaluate(message => chrome.runtime.sendMessage(message), {
        type: "library:rate",
        mangaId: mangaId(run % 10),
        rating: (run % 5) + 1
    })
    await sleep(400)
    await settle(worker)
    const work = workerDelta(before, await snapshot(worker), ["library:rate"])
    return { libraryLists: work.detail.byType["library:list"]?.count ?? 0, ...work }
}

async function benchHidden(context, app, worker, extensionId) {
    const front = await context.newPage()
    try {
        await front.goto(`chrome-extension://${extensionId}/perf.html`)
        await front.waitForSelector("#status[data-ready]")
        await front.bringToFront()
        const visibility = await app.evaluate(() => document.visibilityState)
        if (visibility !== "hidden")
            return { skipped: `app tab reads visibilityState=${visibility} behind another tab` }
        await settle(worker)
        const before = await snapshot(worker)
        for (let read = 0; read < HIDDEN_READS; read += 1) {
            const id = mangaId(100 + read)
            await front.evaluate(message => globalThis.__amrPerfSend(message), {
                type: "reader:progress",
                mangaId: id,
                chapterId: `${id}/chapter-1`,
                pageIndex: 19,
                pageCount: 20,
                completed: true
            })
            await sleep(HIDDEN_READ_GAP_MS)
        }
        await sleep(600)
        await settle(worker)
        const hidden = await snapshot(worker)
        await app.bringToFront()
        await sleep(600)
        await settle(worker)
        const back = await snapshot(worker)
        const whileHidden = workerDelta(before, hidden, ["reader:progress"])
        const onReturn = workerDelta(hidden, back)
        return {
            refreshesWhileHidden: whileHidden.detail.byType["library:list"]?.count ?? 0,
            handlerMsWhileHidden: whileHidden.handlerMs,
            messagesWhileHidden: whileHidden.messages,
            refreshesOnReturn: onReturn.detail.byType["library:list"]?.count ?? 0
        }
    } finally {
        await front.close()
    }
}

async function benchKeys(app) {
    await app.bringToFront()
    const search = app.getByRole("searchbox", { name: "Search library" })
    await search.click()
    await app.evaluate(() => {
        const page = (globalThis.__amrKeys = { latencies: [], events: [] })
        addEventListener(
            "keydown",
            event => {
                const started = event.timeStamp
                requestAnimationFrame(() => setTimeout(() => page.latencies.push(performance.now() - started), 0))
            },
            { capture: true }
        )
        try {
            new PerformanceObserver(list => {
                for (const entry of list.getEntries()) {
                    if (entry.interactionId) page.events.push({ id: entry.interactionId, duration: entry.duration })
                }
            }).observe({ type: "event", durationThreshold: 16 })
        } catch {
            // No Event Timing API; the frame latency above still counts.
        }
    })
    for (const character of SEARCH_TEXT) {
        await app.keyboard.type(character)
        await sleep(150)
    }
    await sleep(300)
    const { latencies, events } = await app.evaluate(() => globalThis.__amrKeys)
    await search.fill("")
    const byInteraction = new Map()
    for (const event of events) byInteraction.set(event.id, Math.max(byInteraction.get(event.id) ?? 0, event.duration))
    const sorted = [...latencies].sort((a, b) => a - b)
    return {
        keystrokes: latencies.length,
        inputToFrameMedianMs: sorted[Math.floor((sorted.length - 1) / 2)],
        inputToFrameMaxMs: sorted.at(-1),
        eventTimingOver16: byInteraction.size,
        eventTimingMaxMs: byInteraction.size > 0 ? Math.max(...byInteraction.values()) : 0
    }
}

async function benchPopup(context, worker, extensionId) {
    await settle(worker)
    const before = await snapshot(worker)
    const popup = await context.newPage()
    try {
        await popup.goto(`chrome-extension://${extensionId}/popup.html`)
        const interactiveMs = await waitForMark(popup, "amr:popup-interactive")
        const result = await popup.evaluate(() => ({
            listRenderedMs: performance.getEntriesByName("amr:popup-list-rendered")[0]?.startTime,
            domNodes: document.getElementsByTagName("*").length,
            objectUrls: globalThis.__amrPerfPage.state.objectUrls,
            longTaskMs: globalThis.__amrPerfPage.state.longTasks.reduce((sum, task) => sum + task.duration, 0)
        }))
        const work = workerDelta(before, await snapshot(worker))
        return { interactiveMs, ...result, messages: work.messages, handlerMs: work.handlerMs }
    } finally {
        await popup.close()
    }
}

async function sample(templateDir, run) {
    const cpuBusyPct = await idleCheck()
    const dir = await mkdtemp(path.join(os.tmpdir(), "amr-perf-run-"))
    await cp(templateDir, dir, { recursive: true })
    const context = await launch(dir)
    const result = { cpuBusyPct }
    try {
        const worker = await extensionWorker(context)
        const extensionId = new URL(worker.url()).host
        const sw = await benchSw(worker)
        if (BENCHES.has("sw")) result.sw = sw
        const needsApp = ["app", "refresh", "hidden", "keys"].some(name => BENCHES.has(name))
        if (needsApp) {
            await settle(worker)
            const { app, result: appOpen } = await benchAppOpen(context, worker, extensionId)
            if (BENCHES.has("app")) result.appOpen = appOpen
            if (BENCHES.has("refresh")) result.refresh = await benchRefresh(app, worker, run)
            if (BENCHES.has("hidden")) result.hidden = await benchHidden(context, app, worker, extensionId)
            if (BENCHES.has("keys")) result.keys = await benchKeys(app)
            await app.close()
        }
        if (BENCHES.has("popup")) result.popup = await benchPopup(context, worker, extensionId)
    } finally {
        await context.close()
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
    return result
}

const round = value => (typeof value === "number" ? Math.round(value * 10) / 10 : "-")

function printSummary(titles, summary) {
    console.log(`\nChromium, ${titles} titles, N=${RUNS}`)
    const rows = Object.entries(summary).filter(([key]) => !key.includes(".detail.") && key !== "cpuBusyPct")
    const width = Math.max(...rows.map(([key]) => key.length))
    console.log(
        `${"metric".padEnd(width)}  ${"median".padStart(10)}  ${"p90".padStart(10)}  ${"p25-p75".padStart(17)}  n`
    )
    for (const [key, stats] of rows) {
        const iqr = `${round(stats.p25)}-${round(stats.p75)}`
        console.log(
            `${key.padEnd(width)}  ${String(round(stats.median)).padStart(10)}  ${String(round(stats.p90)).padStart(10)}  ${iqr.padStart(17)}  ${stats.n}`
        )
    }
}

function gitSha() {
    try {
        return execSync("git rev-parse --short HEAD", { cwd: repositoryRoot, encoding: "utf8" }).trim()
    } catch {
        return "unknown"
    }
}

async function main() {
    await mkdir(RESULTS, { recursive: true })
    for (const titles of TITLE_COUNTS) {
        console.log(`Seeding the ${titles}-title fixture...`)
        const template = await seedTemplate(titles)
        console.log(`  ${JSON.stringify(template.counts)}`)
        const samples = []
        try {
            for (let run = 0; run < RUNS; run += 1) {
                const started = Date.now()
                samples.push(await sample(template.dir, run))
                console.log(`  run ${run + 1}/${RUNS} done in ${((Date.now() - started) / 1000).toFixed(1)} s`)
            }
        } finally {
            await rm(template.dir, { recursive: true, force: true }).catch(() => undefined)
        }
        const summary = summarizeSamples(samples)
        printSummary(titles, summary)
        const stamp = new Date().toISOString().replace(/[:.]/g, "-")
        const file = path.join(RESULTS, `chromium-${titles}-${stamp}.json`)
        const meta = {
            browser: "chromium",
            browserVersion: template.browserVersion,
            commit: gitSha(),
            extension: path.relative(repositoryRoot, EXTENSION),
            titles,
            fixture: template.counts,
            runs: RUNS,
            benches: [...BENCHES],
            platform: `${os.platform()} ${os.release()}`,
            cpus: os.cpus().length,
            node: process.version,
            at: new Date().toISOString()
        }
        await writeFile(file, `${JSON.stringify({ meta, summary, samples }, null, 2)}\n`)
        console.log(`Results: ${path.relative(repositoryRoot, file)}`)
    }
}

await main()
