import { expect, test } from "@playwright/test"
import { chromium } from "playwright"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { chromiumExtension } from "../../src/paths.js"

// A library title on an added site the browser holds no access for (a missed prompt, or a library synced onto
// a new device) gets a banner on the Library page that asks for that site. When the access is held the banner
// is not there. A headless browser cannot answer the permission prompt, so the held state is a temp copy of
// the build whose manifest grants the site. The host is made up and every request is answered locally.

const HOST = "reader-demo.example"
const SITE_ID = HOST
const BANNER = "[data-library-site-access]"
const MESSAGE = "1 site in your library needs access to show the reading panel and check for new chapters."

const PROFILE = {
    profileFormat: 2,
    id: SITE_ID,
    name: "Reader Demo",
    engine: "generic",
    origin: `https://${HOST}`,
    domains: [HOST],
    languages: ["en"],
    capabilities: ["chapters", "manga"],
    numberingKind: "chapter",
    requestRateLimit: { requests: 3, intervalMs: 1000 },
    origins: [`https://${HOST}/*`],
    match: { manga: "^/manga/([a-z0-9-]+)/?$", chapter: "^/manga/([a-z0-9-]+)/chapter-(\\d+)/?$" },
    series: { urlTemplate: "/manga/{slug}/", titlePattern: "<h1>(?<title>[^<]+)</h1>" }
}

const TITLE = {
    id: `${SITE_ID}:manga:lantern`,
    title: "Lanternfall",
    normalizedTitle: "lanternfall",
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: Date.now(),
    sourceId: SITE_ID,
    sourceMangaId: "lantern",
    sourceUrl: `https://${HOST}/manga/lantern/chapter-3`,
    mangaUrl: `https://${HOST}/manga/lantern/`,
    latestChapterNumber: 3,
    lastReadChapterNumber: 2
}

const seed = ({ profile, manga }) =>
    new Promise((resolve, reject) => {
        const open = indexedDB.open("all-mangas-reader")
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
            const db = open.result
            const tx = db.transaction(["manga", "archProfiles"], "readwrite")
            tx.objectStore("archProfiles").put({ id: profile.id, profile, importedAt: Date.now(), origin: "user" })
            tx.objectStore("manga").put(manga)
            tx.oncomplete = () => {
                db.close()
                resolve()
            }
            tx.onerror = () => reject(tx.error)
        }
    })

function buildWithGrant() {
    const directory = mkdtempSync(path.join(tmpdir(), "amr-library-access-"))
    cpSync(chromiumExtension, directory, { recursive: true })
    const manifestPath = path.join(directory, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    manifest.host_permissions = [...(manifest.host_permissions ?? []), `https://${HOST}/*`]
    writeFileSync(manifestPath, JSON.stringify(manifest))
    return directory
}

async function openLibrary(extension) {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width: 1280, height: 900 },
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    })
    await context.route(/^https?:\/\//, route => route.fulfill({ status: 404, body: "" }))
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const appUrl = `chrome-extension://${new URL(worker.url()).host}/app.html`
    const page = await context.newPage()
    await page.goto(appUrl, { waitUntil: "domcontentloaded" })
    await page.waitForTimeout(1500)
    await page.evaluate(seed, { profile: PROFILE, manga: TITLE })
    await page.goto(appUrl, { waitUntil: "domcontentloaded" })
    await page
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("button", { name: "Library", exact: true })
        .click()
    await expect(page.getByText("Lanternfall").first()).toBeVisible({ timeout: 15_000 })
    return { context, page }
}

test("a library site without access gets one banner asking for it, and Not now puts it away", async () => {
    const { context, page } = await openLibrary(chromiumExtension)
    try {
        const banner = page.locator(BANNER)
        await expect(banner).toBeVisible({ timeout: 15_000 })
        await expect(banner).toContainText(MESSAGE)
        await expect(banner.getByRole("button", { name: "Allow access" })).toBeEnabled()
        expect(
            await page.evaluate(() => chrome.permissions.contains({ origins: ["https://reader-demo.example/*"] }))
        ).toBe(false)

        await banner.getByRole("button", { name: "Not now" }).click()
        await expect(banner).toHaveCount(0)
    } finally {
        await context.close()
    }
})

// Chromium's permissions API cannot clone a Svelte state proxy, so a reactive origins list made Allow access fail
// before any prompt showed. The stub clones its argument the same way and stands in for the prompt's answer.
test("Allow access asks for the site with a plain list of origins", async () => {
    const { context, page } = await openLibrary(chromiumExtension)
    try {
        const banner = page.locator(BANNER)
        await expect(banner).toBeVisible({ timeout: 15_000 })
        await page.evaluate(() => {
            globalThis.__requested = []
            chrome.permissions.request = async request => {
                globalThis.__requested.push(structuredClone(request))
                return false
            }
        })
        await banner.getByRole("button", { name: "Allow access" }).click()
        await expect(banner).toContainText("Access wasn't given, so nothing changed.")
        expect(await page.evaluate(() => globalThis.__requested)).toEqual([
            { origins: ["https://reader-demo.example/*"] }
        ])
    } finally {
        await context.close()
    }
})

test("no banner when the library's site already holds access", async () => {
    const extension = buildWithGrant()
    const { context, page } = await openLibrary(extension)
    try {
        expect(
            await page.evaluate(() => chrome.permissions.contains({ origins: ["https://reader-demo.example/*"] }))
        ).toBe(true)
        await page.waitForTimeout(1500)
        await expect(page.locator(BANNER)).toHaveCount(0)
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
})
