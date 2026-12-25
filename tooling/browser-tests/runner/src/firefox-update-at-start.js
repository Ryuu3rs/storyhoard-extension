import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import firefox from "selenium-webdriver/firefox.js"
import { Zip } from "selenium-webdriver/io/zip.js"
import { firefoxExtension } from "../../src/paths.js"
import { driverExtensionDb } from "./extension-db.js"
import { extensionId, extensionUuid, withFirefox } from "./firefox-session.js"

// A real update that waits for the browser to start again, as every update of 0.35.3 does. Firefox then starts the new
// version without telling it of an update. It still has to copy the library once, before its clean-up removes the
// untouched sample. The host of the title is made up, and every request goes to a port nobody listens on.
//
// An update waits only for an add-on that was installed for good, and that one has to be signed. Playwright's Firefox
// heeds the preference that takes unsigned ones in Mozilla's own test mode alone: the first preference below together
// with this variable, with which Firefox ends itself at any connection that leaves this computer.
process.env.MOZ_DISABLE_NONLOCAL_CONNECTIONS = "1"

const APP_URL = `moz-extension://${extensionUuid}/app.html`
const OLD_VERSION = "0.0.1"
const work = mkdtempSync(path.join(tmpdir(), "storyhoard-update-"))
const profile = path.join(work, "profile")
const settings = {
    profile,
    install: false,
    systemAccess: true,
    failureShot: "firefox-update-at-start-failure.png",
    preferences: {
        "security.turn_off_all_security_so_that_viruses_can_take_over_this_computer": true,
        "xpinstall.signatures.required": false,
        "extensions.autoDisableScopes": 0,
        "extensions.update.enabled": false,
        "network.proxy.type": 1,
        "network.proxy.http": "127.0.0.1",
        "network.proxy.http_port": 9,
        "network.proxy.ssl": "127.0.0.1",
        "network.proxy.ssl_port": 9,
        "network.proxy.allow_bypass": false,
        "network.proxy.failover_direct": false
    }
}
const now = Date.now()
const manga = (id, title, extra = {}) => ({
    id,
    title,
    normalizedTitle: title.toLowerCase(),
    authors: [],
    status: "ongoing",
    sourceId: "reader-demo",
    sourceUrl: `https://reader-demo.example/series/${id}/chapter-1`,
    sourceMangaId: id,
    mangaUrl: `https://reader-demo.example/series/${id}`,
    addedAt: now - 86_400_000,
    updatedAt: now - 3_600_000,
    ...extra
})
const LIBRARY = [
    manga("own-title", "Own Title", { lastReadChapterNumber: 4 }),
    manga("seed-a-001", "Sample Untouched", { coverUrl: "/sample-covers/a.jpg" })
]

const results = []
const check = (ok, label, detail = "") =>
    results.push(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`)

const built = path.resolve(process.env.FIREFOX_EXTENSION_PATH ?? firefoxExtension)
const manifest = JSON.parse(readFileSync(path.join(built, "manifest.json"), "utf8"))

async function packed(version) {
    const folder = path.join(work, version)
    cpSync(built, folder, { recursive: true, filter: () => true })
    writeFileSync(path.join(folder, "manifest.json"), JSON.stringify({ ...manifest, version }))
    const zip = new Zip()
    await zip.addDir(folder)
    const file = path.join(work, `${version}.xpi`)
    writeFileSync(file, await zip.toBuffer("DEFLATE"))
    return file
}

async function inBrowser(driver, script, ...args) {
    await driver.setContext(firefox.Context.CHROME)
    try {
        return await driver.executeAsyncScript(
            `const done = arguments[arguments.length - 1]
            const [value] = arguments
            const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs")
            ;(async () => { ${script} })().then(done, error => done("failed: " + error))`,
            ...args
        )
    } finally {
        await driver.setContext(firefox.Context.CONTENT)
    }
}
// Not the driver's own way: that installs for this session only, and an update of such a copy is never put aside.
const install = (driver, file) =>
    inBrowser(
        driver,
        `const { FileUtils } = ChromeUtils.importESModule("resource://gre/modules/FileUtils.sys.mjs")
        const install = await AddonManager.getInstallForFile(new FileUtils.File(value))
        const end = new Promise(resolve => install.addListener({
            onInstallPostponed: () => resolve("put aside"),
            onInstallEnded: () => resolve("installed"),
            onDownloadFailed: ({ error }) => resolve("refused: " + error),
            onInstallFailed: ({ error }) => resolve("failed: " + error)
        }))
        install.install()
        return await end`,
        file
    )
const takesOnlySigned = driver =>
    inBrowser(
        driver,
        `return ChromeUtils.importESModule("resource://gre/modules/addons/AddonSettings.sys.mjs").AddonSettings.REQUIRE_SIGNING`
    )
const runningVersion = driver =>
    inBrowser(driver, `return (await AddonManager.getAddonByID(value))?.version ?? "none"`, extensionId)

const stored = (driver, key) =>
    driver.executeAsyncScript(
        `const [key, done] = arguments
        browser.storage.local.get(key).then(all => done(all[key] ?? null), error => done(String(error)))`,
        key
    )
const library = async driver => {
    const { manga, backups } = await driverExtensionDb(driver, { read: ["manga", "backups"] })
    return { ids: manga.map(({ id }) => id), copies: backups.filter(({ reason }) => reason === "pre-update") }
}

// Resolves with false where this Firefox cannot be tested.
async function updateIsPutAside() {
    const [older, newer] = [await packed(OLD_VERSION), await packed(manifest.version)]
    let testable = true
    await withFirefox(settings, async driver => {
        await driver.manage().setTimeouts({ script: 20_000 })
        if (await takesOnlySigned(driver)) {
            testable = false
            return
        }
        const first = await install(driver, older)
        if (first !== "installed") throw new Error(`the older version: ${first}`)
        await driver.get(APP_URL)
        await driverExtensionDb(driver, { put: { manga: LIBRARY } })
        const second = await install(driver, newer)
        check(second === "put aside", "the update waits while StoryHoard runs", second)
        check((await runningVersion(driver)) === OLD_VERSION, "the older version goes on")
        check((await library(driver)).copies.length === 0, "nothing is copied before the update")
        // 0.35.3 leaves no version behind.
        await driver.executeAsyncScript(
            `const [done] = arguments
            browser.storage.local.remove(["ranVersion", "sampleCleanupV1"]).then(() => done(), error => done(String(error)))`
        )
    })
    // The browser may still be writing its profile when the driver says that it has ended.
    await new Promise(resolve => setTimeout(resolve, 5_000))
    return testable
}

async function updateGoesInAtTheStart() {
    await withFirefox(settings, async driver => {
        await driver.manage().setTimeouts({ script: 20_000 })
        const version = await runningVersion(driver)
        check(version === manifest.version, "the update went in with the browser start", version)
        await driver.get(APP_URL)
        await driver.wait(async () => (await stored(driver, "ranVersion"))?.done, 20_000).catch(() => {})
        const ran = await stored(driver, "ranVersion")
        check(ran?.version === manifest.version && ran.done === true, "every step has ended", JSON.stringify(ran))
        const { ids, copies } = await library(driver)
        check(copies.length === 1, "one copy before the update", String(copies.length))
        const held = copies[0]?.envelope.data.manga.map(({ id }) => id).sort()
        check(JSON.stringify(held) === JSON.stringify(LIBRARY.map(({ id }) => id).sort()), "it holds both titles")
        check(JSON.stringify(ids) === JSON.stringify(["own-title"]), "the untouched sample is gone", ids.join())
    })
}

try {
    if (await updateIsPutAside()) await updateGoesInAtTheStart()
    else {
        const why = "SKIP the update at a browser start: this Firefox installs only signed add-ons"
        console.log(process.env.GITHUB_ACTIONS ? `::warning title=Browser test skipped::${why}` : why)
    }
} catch (error) {
    results.push(`FAIL script error: ${error.message}`)
} finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}

console.log(results.join("\n"))
if (results.some(result => result.startsWith("FAIL"))) process.exitCode = 1
