import { expect } from "@playwright/test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "../chromium.js"
import { copyChromiumBuild } from "../copy-build.js"
import { extensionDb } from "../extension-db.js"

// The Library with a site that was turned on from titles that came by sync: it knows its series pages, but not what its
// chapter links look like. The site is a made-up host served through route interception, its access is written into a
// temp copy of the manifest.

export const HOST = "reader-demo.net"
export const SITE_ID = "reader-demo"
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64"
)
const FIXTURES = path.dirname(fileURLToPath(import.meta.url))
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

export async function openLibrary({ rows = {}, seriesPage = CHAPTER_HTML } = {}) {
    const extension = buildWithGrant()
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    })
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const extensionId = new URL(worker.url()).host
    await context.route(`https://${HOST}/**`, route => {
        const { pathname } = new URL(route.request().url())
        if (pathname.startsWith("/img/")) return route.fulfill({ status: 200, contentType: "image/png", body: PNG })
        const page = pathname.startsWith("/manga/") ? seriesPage : CHAPTER_HTML
        return route.fulfill({ status: 200, contentType: "text/html", body: page })
    })
    const app = await context.newPage()
    await app.goto(`chrome-extension://${extensionId}/app.html`, { waitUntil: "domcontentloaded" })
    await app.evaluate(() => chrome.runtime.sendMessage({ type: "source:list" }))
    const site = { id: SITE_ID, profile: STORED_SITE, importedAt: Date.now(), origin: "seed" }
    await app.evaluate(extensionDb, { put: { ...rows, archProfiles: [site] } })
    // Asking for every kept site registers the ones that came since the background started.
    await app.evaluate(() => chrome.runtime.sendMessage({ type: "source:host-origins", of: "stored" }))
    await app.reload({ waitUntil: "domcontentloaded" })
    const close = async () => {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
    return { context, app, close }
}

export async function pasteChapter(app, url) {
    await app
        .getByRole("navigation")
        .getByRole("button", { name: /^Library/ })
        .first()
        .click()
    await app.getByRole("button", { name: "Library tools" }).click()
    await app.getByText("Add title by URL").click()
    await app.locator(".lib-panel .url-form input").fill(url)
    await app.locator(".lib-panel .url-form").getByRole("button", { name: "Add" }).click()
    await expect(app.locator(".lib-panel p.notice")).toHaveText("Added to your library. This chapter is marked read.", {
        timeout: 20_000
    })
}
