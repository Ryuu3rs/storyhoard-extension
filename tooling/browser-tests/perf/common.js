import { execSync } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { artifactsDirectory, repositoryRoot } from "../src/paths.js"
import { summarizeSamples } from "./stats.js"

// Shared by the Chromium and Firefox perf drivers.

// The browser drivers come from the runner package, which keeps Playwright, Selenium and geckodriver.
export const runnerRequire = createRequire(
    path.join(repositoryRoot, "tooling", "browser-tests", "runner", "package.json")
)

export const RESULTS = path.join(artifactsDirectory, "perf")
const QUIET_MS = 1000
const HOSTS = ["a", "b", "c", "d", "e", "f", "g", "h"].map(letter => `reader-${letter}.example.invalid`)

export function perfOptions({ benches, extensionDir, extra = {} }) {
    const { values } = parseArgs({
        options: {
            runs: { type: "string", default: process.env.PERF_RUNS ?? "15" },
            titles: { type: "string", default: process.env.PERF_TITLES ?? "1000" },
            bench: { type: "string", default: benches },
            extension: {
                type: "string",
                default: path.join(repositoryRoot, "apps", "extension", ".output", extensionDir)
            },
            "wait-idle": { type: "boolean", default: false },
            ...extra
        }
    })
    return {
        ...values,
        runs: Number(values.runs),
        titleCounts: values.titles.split(",").map(Number),
        benches: new Set(values.bench.split(",")),
        extension: path.resolve(values.extension)
    }
}

// The fixture's ids, as apps/extension/src/dev/perf/fixture.ts writes them.
export const mangaId = index => `${HOSTS[index % HOSTS.length]}:perf-series-${String(index + 1).padStart(4, "0")}`

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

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

export async function idleCheck(waitIdle) {
    let busy = await cpuBusyPercent()
    for (let waited = 0; waitIdle && busy >= 10 && waited < 60; waited += 1) busy = await cpuBusyPercent()
    if (busy >= 10) console.warn(`  machine not idle: CPU ${busy}% busy before this sample`)
    return busy
}

export const sumValues = record => Object.values(record).reduce((a, b) => a + b, 0)

const activityOf = snap =>
    snap.handlerTotal +
    sumValues(snap.counters.ipc) +
    sumValues(snap.counters.idbRows) +
    Math.round(sumValues(snap.counters.idbMs))

// Waits until the worker has handled no message, made no counted API call and done no IndexedDB work for
// QUIET_MS (at most `limitMs`). `snapshot` reads globalThis.__amrPerf.snapshot() from the worker.
export async function settle(snapshot, limitMs = 20_000) {
    const deadline = Date.now() + limitMs
    let last = activityOf(await snapshot())
    let quietSince = Date.now()
    while (Date.now() < deadline) {
        await sleep(200)
        const current = activityOf(await snapshot())
        if (current !== last) {
            last = current
            quietSince = Date.now()
        } else if (Date.now() - quietSince >= QUIET_MS) return true
    }
    return false
}

function deltaRecord(after, before) {
    const out = {}
    for (const [key, value] of Object.entries(after)) {
        const delta = value - (before[key] ?? 0)
        if (delta !== 0) out[key] = Math.round(delta * 10) / 10
    }
    return out
}

// What the worker did between two snapshots, leaving out the message types that triggered it.
export function workerDelta(before, after, excludeTypes = []) {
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

export const markTime = (marks, name) => marks.find(mark => mark.name === name)?.startTime

// Service worker (or background page) cold start from its marks: eval ms, gate ms and API calls to the gate.
export function coldStart(snap) {
    const evalEnd = markTime(snap.marks, "amr:sw-eval-end")
    const gateOpen = markTime(snap.marks, "amr:gate-open")
    return {
        evalMs: evalEnd,
        gateMs: gateOpen !== undefined && evalEnd !== undefined ? gateOpen - evalEnd : undefined,
        gateOpenMs: gateOpen,
        ipcToGate: snap.ipcAtGate ? sumValues(snap.ipcAtGate) : undefined
    }
}

const round = value => (typeof value === "number" ? Math.round(value * 10) / 10 : "-")

function printSummary(label, summary) {
    console.log(`\n${label}`)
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

// Prints the summary and writes meta, summary and raw samples to the ignored artifacts folder.
export async function writeResults({ browser, browserVersion, options, titles, fixture, samples }) {
    const summary = summarizeSamples(samples)
    printSummary(`${browser}, ${titles} titles, N=${options.runs}`, summary)
    await mkdir(RESULTS, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    const file = path.join(RESULTS, `${browser}-${titles}-${stamp}.json`)
    const meta = {
        browser,
        browserVersion,
        commit: gitSha(),
        extension: path.relative(repositoryRoot, options.extension),
        titles,
        fixture,
        runs: options.runs,
        benches: [...options.benches],
        platform: `${os.platform()} ${os.release()}`,
        cpus: os.cpus().length,
        node: process.version,
        at: new Date().toISOString()
    }
    await writeFile(file, `${JSON.stringify({ meta, summary, samples }, null, 2)}\n`)
    console.log(`Results: ${path.relative(repositoryRoot, file)}`)
}

// Runs in the app page: records keydown to the frame after it, and Event Timing entries over 16 ms. Results go
// on a data attribute of the document, which Selenium's script sandbox and the page both see (an expando on the
// sandbox global is gone by the next script). Self-contained so both drivers can send it to the page.
export function installKeyProbe() {
    const probe = { latencies: [], events: [] }
    const publish = () => (document.documentElement.dataset.amrKeys = JSON.stringify(probe))
    publish()
    addEventListener(
        "keydown",
        event => {
            const started = event.timeStamp
            requestAnimationFrame(() =>
                setTimeout(() => {
                    probe.latencies.push(performance.now() - started)
                    publish()
                }, 0)
            )
        },
        { capture: true }
    )
    try {
        new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
                if (entry.interactionId) probe.events.push({ id: entry.interactionId, duration: entry.duration })
            }
            publish()
        }).observe({ type: "event", durationThreshold: 16 })
    } catch {
        // No Event Timing API; the frame latency above still counts.
    }
}

export const KEY_PROBE_RESULT = "return JSON.parse(document.documentElement.dataset.amrKeys)"

export function summarizeKeys({ latencies, events }) {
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
