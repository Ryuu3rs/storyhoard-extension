import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { copyChromiumBuild } from "./copy-build.js"
import { extensionDb } from "./extension-db.js"

// A site turned on from titles that came by sync knows its series pages but not what its chapter links look like.
// The first chapter of a title that is not in the library yet can be pasted in the Library, or just opened. The site
// is a made-up host served through route interception, its access is written into a temp copy of the manifest.

const HOST = "reader-demo.net"
const SITE_ID = "reader-demo"
const PASTED = `https://${HOST}/chapter/other-tale/chapter-18.2`
const CHAPTER_URL = `https://${HOST}/chapter/demo-series_142/chapter-3`
const FOLLOWED = '#__amr-chapter-prompt__[data-amr-mode="followed"]'
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64"
)
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures")
const CHAPTER_HTML = readFileSync(path.join(FIXTURES, "detected-chapter.html"), "utf8").replace(
    "</body>",
    '<a href="/manga/demo-series_142">Demo Series</a></body>'
)

const STORED_SITE = {
    profileFormat: 2,
    id: SITE_ID,
    name: "Reader Demo",
    engine: "generic",
    numberingKind: "chapter",
    origin: `https://${HOST}`,
    domains: [HOST],
    languages: ["en"],
    capabilities: ["manga"],
    requestRateLimit: { requests: 3, intervalMs: 1000 },
    origins: [`https://${HOST}/*`],
    match: { manga: "^/manga/([^/]+)/?$" },
    series: {
        urlTemplate: "/manga/{slug}/",
        titlePattern: '<meta[^>]+property="og:title"[^>]+content="(?<title>[^"]+)"'
    }
}

function buildWithGrant() {
    const directory = mkdtempSync(path.join(tmpdir(), "amr-new-title-"))
    copyChromiumBuild(directory)
    const manifestPath = path.join(directory, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    manifest.host_permissions = [...(manifest.host_permissions ?? []), `https://${HOST}/*`, `https://www.${HOST}/*`]
    writeFileSync(manifestPath, JSON.stringify(manifest))
    return directory
}

async function openLibrary() {
    const extension = buildWithGrant()
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    })
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const extensionId = new URL(worker.url()).host
    await context.route(`https://${HOST}/**`, route =>
        new URL(route.request().url()).pathname.startsWith("/img/")
            ? route.fulfill({ status: 200, contentType: "image/png", body: PNG })
            : route.fulfill({ status: 200, contentType: "text/html", body: CHAPTER_HTML })
    )
    const app = await context.newPage()
    await app.goto(`chrome-extension://${extensionId}/app.html`, { waitUntil: "domcontentloaded" })
    await app.evaluate(() => chrome.runtime.sendMessage({ type: "source:list" }))
    const site = { id: SITE_ID, profile: STORED_SITE, importedAt: Date.now(), origin: "seed" }
    await app.evaluate(extensionDb, { put: { archProfiles: [site] } })
    // Asking for every kept site registers the ones that came since the background started.
    await app.evaluate(() => chrome.runtime.sendMessage({ type: "source:host-origins", of: "stored" }))
    await app.reload({ waitUntil: "domcontentloaded" })
    const close = async () => {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
    return { context, app, close }
}

const titlesOf = async app =>
    (await app.evaluate(() => chrome.runtime.sendMessage({ type: "library:list" }))).data.map(row => row.mangaUrl)

test("a pasted chapter link adds a new title on a site whose chapter links are not known yet", async () => {
    const { app, close } = await openLibrary()
    try {
        await app
            .getByRole("navigation")
            .getByRole("button", { name: /^Library/ })
            .first()
            .click()
        await app.getByRole("button", { name: "Library tools" }).click()
        await app.getByText("Add title by URL").click()
        await app.locator(".lib-panel .url-form input").fill(PASTED)
        await app.locator(".lib-panel .url-form").getByRole("button", { name: "Add" }).click()
        await expect(app.locator(".lib-panel p.notice")).toHaveText(
            "Added to your library. This chapter is marked read.",
            { timeout: 20_000 }
        )
        expect(await titlesOf(app)).toEqual([`https://${HOST}/manga/other-tale/`])
    } finally {
        await close()
    }
})

test("the open chapter of a new title gets the site's panel and is added", async () => {
    const { context, app, close } = await openLibrary()
    try {
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expect(page.locator(FOLLOWED)).toBeAttached({ timeout: 20_000 })
        await expect.poll(() => titlesOf(app), { timeout: 20_000 }).toEqual([`https://${HOST}/manga/demo-series_142/`])
    } finally {
        await close()
    }
})
