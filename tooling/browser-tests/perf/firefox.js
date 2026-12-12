import { cp, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
    coldStart,
    idleCheck,
    installKeyProbe,
    KEY_PROBE_RESULT,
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

// Firefox perf benchmarks (background cold start, app open and refresh, keystrokes, popup) against the
// Firefox perf build, driven through Selenium and geckodriver as runner/src/firefox-session.js does. See
// README.md.
const { start: startGeckodriver } = runnerRequire("geckodriver")
const { Builder, By, until } = runnerRequire("selenium-webdriver")
const firefox = runnerRequire("selenium-webdriver/firefox.js")
const { firefox: playwrightFirefox } = runnerRequire("playwright")

const options = perfOptions({ benches: "sw,app,refresh,keys,popup", extensionDir: "firefox-mv3-perf" })
const BENCHES = options.benches
const EXTENSION_ID = "amr-next@ryuu3rs.dev"
const EXTENSION_UUID = "8d2b2cc7-86aa-4afd-b733-939aaf4bb217"
const ORIGIN = `moz-extension://${EXTENSION_UUID}`
// Its own port, so a perf run never collides with a smoke suite's geckodriver on the default 4444.
const GECKODRIVER_PORT = Number(process.env.PERF_GECKODRIVER_PORT ?? 4467)
const SEARCH_TEXT = "fixture 12"

const PREFERENCES = {
    "extensions.webextensions.uuids": JSON.stringify({ [EXTENSION_ID]: EXTENSION_UUID }),
    // The add-on is temporary, so Firefox uninstalls it at exit. These keep its IndexedDB and storage.local in
    // the profile, which is how the seeded template carries the library into every run.
    "extensions.webextensions.keepStorageOnUninstall": true,
    "extensions.webextensions.keepUuidOnUninstall": true,
    // The background page stays up for the whole sample, so its counters are never reset under the harness.
    "extensions.background.idle.timeout": 3_600_000,
    // Every outside request goes to a closed local port and fails at once, so no run reaches a real service.
    "network.proxy.type": 1,
    "network.proxy.http": "127.0.0.1",
    "network.proxy.http_port": 9,
    "network.proxy.ssl": "127.0.0.1",
    "network.proxy.ssl_port": 9,
    "network.proxy.no_proxies_on": "",
    "network.proxy.allow_hijacking_localhost": true
}

async function waitForGeckodriver(url) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
            if ((await fetch(`${url}/status`)).ok) return
        } catch {
            // The driver may still be starting.
        }
        await sleep(100)
    }
    throw new Error("Geckodriver did not become ready")
}

// A Firefox session on `profileDir`, used in place (not copied), with the perf build installed as a
// temporary add-on.
async function withFirefox(profileDir, body) {
    const firefoxOptions = new firefox.Options()
    firefoxOptions.addArguments("-headless", "-profile", profileDir)
    for (const [name, value] of Object.entries(PREFERENCES)) firefoxOptions.setPreference(name, value)
    firefoxOptions.setBinary(process.env.FIREFOX_BIN ?? playwrightFirefox.executablePath())
    const geckodriver = await startGeckodriver({ host: "127.0.0.1", port: GECKODRIVER_PORT })
    const url = `http://127.0.0.1:${GECKODRIVER_PORT}`
    let driver
    try {
        await waitForGeckodriver(url)
        driver = await new Builder().usingServer(url).forBrowser("firefox").setFirefoxOptions(firefoxOptions).build()
        await driver.manage().setTimeouts({ script: 180_000, pageLoad: 60_000 })
        await driver.installAddon(options.extension, true)
        return await body(driver)
    } finally {
        await driver?.quit()
        geckodriver.kill()
    }
}

// Runs an async page function in the current tab; `fn` gets `args` and returns a promise.
async function inPage(driver, fn, ...args) {
    const result = await driver.executeAsyncScript(
        `const done = arguments[arguments.length - 1]
        const args = Array.prototype.slice.call(arguments, 0, -1)
        Promise.resolve()
            .then(() => (${fn.toString()})(...args))
            .then(value => done({ value: value === undefined ? null : JSON.parse(JSON.stringify(value)) }))
            .catch(error => done({ error: String(error && error.stack ? error.stack : error) }))`,
        ...args
    )
    if (result.error) throw new Error(result.error)
    return result.value
}

// A tab on the perf page, kept open for the sample, reads the background page's counters.
function harness(driver, controlHandle) {
    const snapshot = async () => {
        const current = await driver.getWindowHandle()
        if (current !== controlHandle) await driver.switchTo().window(controlHandle)
        try {
            return await inPage(driver, async () => {
                const background = await browser.runtime.getBackgroundPage()
                return background.JSON.parse(background.JSON.stringify(background.__amrPerf.snapshot()))
            })
        } finally {
            if (current !== controlHandle) await driver.switchTo().window(current)
        }
    }
    return { snapshot, settle: limitMs => settleOn(snapshot, limitMs) }
}

async function openPerfPage(driver) {
    await driver.get(`${ORIGIN}/perf.html`)
    await driver.wait(until.elementLocated(By.css("#status[data-ready]")), 30_000)
    return driver.getWindowHandle()
}

async function waitForMark(driver, name, timeout = 60_000) {
    await driver.wait(
        () => driver.executeScript("return performance.getEntriesByName(arguments[0]).length > 0", name),
        timeout,
        `${name} never marked`
    )
    return driver.executeScript("return performance.getEntriesByName(arguments[0])[0].startTime", name)
}

const longTasksSupported = driver =>
    driver.executeScript("return PerformanceObserver.supportedEntryTypes.includes('longtask')")

async function seedTemplate(titles) {
    const dir = await mkdtemp(path.join(os.tmpdir(), `amr-perf-ff-template-${titles}-`))
    return withFirefox(dir, async driver => {
        const control = await openPerfPage(driver)
        const counts = await inPage(driver, count => globalThis.__amrPerfSeed({ titles: count }), titles)
        await harness(driver, control).settle(60_000)
        const browserVersion = (await driver.getCapabilities()).get("browserVersion")
        return { dir, counts, browserVersion }
    })
}

async function benchSw(perf) {
    const deadline = Date.now() + 30_000
    let snap = await perf.snapshot()
    while (markTime(snap.marks, "amr:gate-open") === undefined && Date.now() < deadline) {
        await sleep(50)
        snap = await perf.snapshot()
    }
    return coldStart(snap)
}

async function benchAppOpen(driver, perf) {
    const before = await perf.snapshot()
    await driver.switchTo().newWindow("tab")
    await driver.get(`${ORIGIN}/app.html`)
    const paintedMs = await waitForMark(driver, "amr:app-library-painted")
    await driver.wait(until.elementLocated(By.css("input.lib-search-input")), 10_000)
    const longTaskMs = (await longTasksSupported(driver))
        ? await driver.executeScript(
              `const until = arguments[0]
              return globalThis.__amrPerfPage.state.longTasks.reduce(
                  (sum, task) => sum + Math.max(0, Math.min(task.start + task.duration, until) - task.start), 0)`,
              paintedMs
          )
        : undefined
    await perf.settle()
    const work = workerDelta(before, await perf.snapshot())
    return { paintedMs, ...(longTaskMs === undefined ? {} : { longTaskMs }), ...work }
}

async function benchRefresh(driver, perf, run) {
    await perf.settle()
    const before = await perf.snapshot()
    await inPage(driver, message => browser.runtime.sendMessage(message), {
        type: "library:rate",
        mangaId: mangaId(run % 10),
        rating: (run % 5) + 1
    })
    await sleep(400)
    await perf.settle()
    const work = workerDelta(before, await perf.snapshot(), ["library:rate"])
    return { libraryLists: work.detail.byType["library:list"]?.count ?? 0, ...work }
}

async function benchKeys(driver) {
    const search = await driver.findElement(By.css("input.lib-search-input"))
    await search.click()
    await driver.executeScript(`(${installKeyProbe.toString()})()`)
    for (const character of SEARCH_TEXT) {
        await search.sendKeys(character)
        await sleep(150)
    }
    await sleep(300)
    const probe = await driver.executeScript(KEY_PROBE_RESULT)
    await search.clear()
    return summarizeKeys(probe)
}

async function benchPopup(driver, perf) {
    await perf.settle()
    const before = await perf.snapshot()
    await driver.switchTo().newWindow("tab")
    await driver.get(`${ORIGIN}/popup.html`)
    const interactiveMs = await waitForMark(driver, "amr:popup-interactive")
    const result = await driver.executeScript(`return {
        listRenderedMs: performance.getEntriesByName("amr:popup-list-rendered")[0]?.startTime,
        domNodes: document.getElementsByTagName("*").length,
        objectUrls: globalThis.__amrPerfPage.state.objectUrls
    }`)
    const work = workerDelta(before, await perf.snapshot())
    return { interactiveMs, ...result, messages: work.messages, handlerMs: work.handlerMs }
}

async function sample(templateDir, run, expectedTitles) {
    const cpuBusyPct = await idleCheck(options["wait-idle"])
    const dir = await mkdtemp(path.join(os.tmpdir(), "amr-perf-ff-run-"))
    await cp(templateDir, dir, { recursive: true })
    try {
        return await withFirefox(dir, async driver => {
            const result = { cpuBusyPct }
            const control = await openPerfPage(driver)
            const perf = harness(driver, control)
            const sw = await benchSw(perf)
            const titles = (await inPage(driver, () => globalThis.__amrPerfCounts())).manga
            if (titles !== expectedTitles) {
                throw new Error(`the profile copy holds ${titles} titles, not ${expectedTitles}: storage was not kept`)
            }
            if (BENCHES.has("sw")) result.sw = sw
            const step = async (name, measure) => {
                try {
                    result[name] = await measure()
                } catch (error) {
                    result[name] = { error: String(error?.message ?? error).split("\n")[0] }
                    console.warn(`  ${name} failed: ${result[name].error}`)
                }
            }
            if (["app", "refresh", "keys"].some(name => BENCHES.has(name))) {
                await perf.settle()
                await step("appOpen", () => benchAppOpen(driver, perf))
                if (BENCHES.has("refresh")) await step("refresh", () => benchRefresh(driver, perf, run))
                if (BENCHES.has("keys")) await step("keys", () => benchKeys(driver))
                if (!BENCHES.has("app")) delete result.appOpen
            }
            if (BENCHES.has("popup")) await step("popup", () => benchPopup(driver, perf))
            return result
        })
    } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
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
                samples.push(await sample(template.dir, run, template.counts.manga))
                console.log(`  run ${run + 1}/${options.runs} done in ${((Date.now() - started) / 1000).toFixed(1)} s`)
            }
        } finally {
            await rm(template.dir, { recursive: true, force: true }).catch(() => undefined)
        }
        await writeResults({
            browser: "firefox",
            browserVersion: template.browserVersion,
            options,
            titles,
            fixture: template.counts,
            samples
        })
    }
}

await main()
