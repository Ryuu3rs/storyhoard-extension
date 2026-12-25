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
        "xpinstall.signatures.required": false,
        "extensions.autoDisableScopes": 0,
        "extensions.update.enabled": false,
        "network.proxy.type": 1,
        "network.proxy.http": "127.0.0.1",
        "network.proxy.http_port": 9,
        "network.proxy.ssl": "127.0.0.1",
        "network.proxy.ssl_port": 9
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
            onInstallFailed: ({ error }) => resolve("failed: " + error)
        }))
        install.install()
        return await end`,
        file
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

try {
    const [older, newer] = [await packed(OLD_VERSION), await packed(manifest.version)]

    await withFirefox(settings, async driver => {
        await driver.manage().setTimeouts({ script: 20_000 })
        const first = await install(driver, older)
        if (first !== "installed") throw new Error(`the older version: ${first}`)
        await driver.get(APP_URL)
        await driverExtensionDb(driver, { put: { manga: LIBRARY } })
        // 0.35.3 leaves no version behind.
        await driver.executeAsyncScript(
            `const [done] = arguments
            browser.storage.local.remove(["ranVersion", "sampleCleanupV1"]).then(() => done(), error => done(String(error)))`
        )
        const second = await install(driver, newer)
        check(second === "put aside", "the update waits while StoryHoard runs", second)
        check((await runningVersion(driver)) === OLD_VERSION, "the older version goes on")
        check((await library(driver)).copies.length === 0, "nothing is copied before the update")
    })
    // The browser may still be writing its profile when the driver says that it has ended.
    await new Promise(resolve => setTimeout(resolve, 5_000))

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
} catch (error) {
    results.push(`FAIL script error: ${error.message}`)
} finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}

console.log(results.join("\n"))
if (results.some(result => result.startsWith("FAIL"))) process.exitCode = 1
