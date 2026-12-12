import { cp, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
    coldStart,
    idleCheck,
    installKeyProbe,
    mangaId,
    markTime,
    perfOptions,
    runnerRequire,
    settle as settleOn,
    sleep,
    summarizeKeys,
    workerDelta,
    writeResults
} from "./common.js"

// Chromium perf benchmarks 1-4 of EXT_PERF_AUDIT section 5, against the perf build. See README.md.
const { chromium } = runnerRequire("playwright")

const options = perfOptions({
    benches: "sw,app,refresh,hidden,keys,popup",
    extensionDir: "chrome-mv3-perf",
    extra: { headed: { type: "boolean", default: false } }
})
const BENCHES = options.benches
const EXTENSION = options.extension
const HIDDEN_READS = 20
const HIDDEN_READ_GAP_MS = 400
const SEARCH_TEXT = "fixture 12"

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
const settle = (worker, limitMs) => settleOn(() => snapshot(worker), limitMs)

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
    return coldStart(snap)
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
    await app.evaluate(installKeyProbe)
    for (const character of SEARCH_TEXT) {
        await app.keyboard.type(character)
        await sleep(150)
    }
    await sleep(300)
    const probe = await app.evaluate(() => JSON.parse(document.documentElement.dataset.amrKeys))
    await search.fill("")
    return summarizeKeys(probe)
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
    const cpuBusyPct = await idleCheck(options["wait-idle"])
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

async function main() {
    for (const titles of options.titleCounts) {
        console.log(`Seeding the ${titles}-title fixture...`)
        const template = await seedTemplate(titles)
        console.log(`  ${JSON.stringify(template.counts)}`)
        const samples = []
        try {
            for (let run = 0; run < options.runs; run += 1) {
                const started = Date.now()
                samples.push(await sample(template.dir, run))
                console.log(`  run ${run + 1}/${options.runs} done in ${((Date.now() - started) / 1000).toFixed(1)} s`)
            }
        } finally {
            await rm(template.dir, { recursive: true, force: true }).catch(() => undefined)
        }
        await writeResults({
            browser: "chromium",
            browserVersion: template.browserVersion,
            options,
            titles,
            fixture: template.counts,
            samples
        })
    }
}

await main()
