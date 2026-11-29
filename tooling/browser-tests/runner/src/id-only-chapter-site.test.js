import { expect, test } from "@playwright/test"
import { chromium } from "playwright"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { chromiumExtension } from "../../src/paths.js"
import { clickPanel, panelElements } from "./panel-dom.js"

// A site kept from the one-time migration seed, whose chapter addresses carry only the chapter's own id
// (/chapters/<id>) and whose stored profile has no chapter list. Once the user turns the site on, opening a
// chapter used to leave the panel on "Detecting..." for good and Mark read answered "Not in library": nothing
// could say which series the chapter belongs to. The chapter page links back to its series, and that link is
// now what files the chapter, and the series is kept under its own name, not the site's og:title suffix.
// The site is a made-up host served through route interception, its profile shaped like the seed's, with the
// host grant written into a temp copy of the manifest as in turn-on-site.test.js.

const HOST = "id-chapter-demo.net"
const SITE_ID = "id-chapter-demo"
const SERIES_ID = "01HV3K9MXNP2Q4R6S8T0V2W4Y6"
const CHAPTER_IDS = ["01HV3K9MXNP2Q4R6S8T0V2W4Z1", "01HV3K9MXNP2Q4R6S8T0V2W4Z2", "01HV3K9MXNP2Q4R6S8T0V2W4Z3"]
const SERIES_URL = `https://${HOST}/series/${SERIES_ID}/demo-series`
const CHAPTER_URL = `https://${HOST}/chapters/${CHAPTER_IDS[1]}`
const ID = "[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}"
const FOLLOWED = '#__amr-chapter-prompt__[data-amr-mode="followed"]'
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64"
)

const STORED_SITE = {
    profileFormat: 2,
    id: SITE_ID,
    name: "Id Chapter Demo",
    engine: "generic",
    numberingKind: "chapter",
    origin: `https://${HOST}`,
    domains: [HOST, `www.${HOST}`],
    languages: ["en"],
    capabilities: ["manga"],
    requestRateLimit: { requests: 3, intervalMs: 1000 },
    origins: [`https://${HOST}/*`, `https://www.${HOST}/*`],
    match: { manga: `^/series/(${ID})(?:/[^/]*)?/?$`, chapter: `^/chapters/${ID}(?:/.*)?$` },
    series: {
        urlTemplate: "/series/{slug}",
        titlePattern: '<meta[^>]+property="og:title"[^>]+content="(?<title>[^"]+)"',
        coverPattern: '<meta[^>]+property="og:image"[^>]+content="(?<cover>[^"]+)"'
    }
}

const SERIES_HTML = `<!doctype html><html><head>
<meta property="og:title" content="Demo Series | Id Chapter Demo"><title>Demo Series | Id Chapter Demo</title></head>
<body><h1>Demo Series</h1><div class="chapter-list">
${CHAPTER_IDS.map((id, i) => `<a href="https://${HOST}/chapters/${id}">Chapter ${i + 1}</a>`)
    .reverse()
    .join("\n")}
</div></body></html>`

const chapterHtml = number => `<!doctype html><html><head>
<meta property="og:title" content="Chapter ${number} - Demo Series | Id Chapter Demo">
<title>Chapter ${number} - Demo Series | Id Chapter Demo</title></head>
<body><nav><a href="${SERIES_URL}">Demo Series</a> &gt; Chapter ${number}</nav>
<div id="reader"><img src="/img/1.png" width="800" height="1200" alt="page 1"></div></body></html>`

function buildWithGrant() {
    const directory = mkdtempSync(path.join(tmpdir(), "amr-id-chapter-"))
    cpSync(chromiumExtension, directory, { recursive: true })
    const manifestPath = path.join(directory, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    manifest.host_permissions = [...(manifest.host_permissions ?? []), `https://${HOST}/*`, `https://www.${HOST}/*`]
    writeFileSync(manifestPath, JSON.stringify(manifest))
    return directory
}

async function readStore(page, store) {
    return page.evaluate(async store => {
        const db = await new Promise((resolve, reject) => {
            const open = indexedDB.open("all-mangas-reader")
            open.onsuccess = () => resolve(open.result)
            open.onerror = () => reject(open.error)
        })
        const rows = await new Promise((resolve, reject) => {
            const request = db.transaction(store).objectStore(store).getAll()
            request.onsuccess = () => resolve(request.result)
            request.onerror = () => reject(request.error)
        })
        db.close()
        return rows
    }, store)
}

async function writeSeedRow(page) {
    await page.evaluate(
        async row => {
            const db = await new Promise((resolve, reject) => {
                const open = indexedDB.open("all-mangas-reader")
                open.onsuccess = () => resolve(open.result)
                open.onerror = () => reject(open.error)
            })
            await new Promise((resolve, reject) => {
                const tx = db.transaction("archProfiles", "readwrite")
                tx.objectStore("archProfiles").put(row)
                tx.oncomplete = resolve
                tx.onerror = () => reject(tx.error)
            })
            db.close()
        },
        { id: SITE_ID, profile: STORED_SITE, importedAt: Date.now(), origin: "seed" }
    )
}

async function withSite(run) {
    const extension = buildWithGrant()
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    })
    try {
        let [worker] = context.serviceWorkers()
        worker ??= await context.waitForEvent("serviceworker")
        await worker.evaluate(() => true)
        const extensionId = new URL(worker.url()).host
        await context.route(`https://${HOST}/**`, route => {
            const pathname = new URL(route.request().url()).pathname
            if (pathname.startsWith("/img/")) return route.fulfill({ status: 200, contentType: "image/png", body: PNG })
            if (pathname.startsWith("/series/")) {
                return route.fulfill({ status: 200, contentType: "text/html", body: SERIES_HTML })
            }
            const number = CHAPTER_IDS.findIndex(id => pathname.includes(id)) + 1
            return route.fulfill({ status: 200, contentType: "text/html", body: chapterHtml(number || 1) })
        })
        const popup = await context.newPage()
        await popup.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: "domcontentloaded" })
        // Written after the worker started, so the site is still switched off when the first page opens.
        await writeSeedRow(popup)
        await run({ context, popup })
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
}

async function turnSiteOn(page, popup) {
    await page.bringToFront()
    await popup.reload({ waitUntil: "domcontentloaded" })
    const turnOn = popup.getByRole("button", { name: "Turn this site on" })
    await expect(turnOn).toBeVisible({ timeout: 15_000 })
    await turnOn.click()
    await expect(popup.getByText(/^Site turned on\./)).toBeVisible({ timeout: 20_000 })
}

async function expectChapterTracked(page, popup) {
    await expect(page.locator(FOLLOWED)).toBeAttached({ timeout: 20_000 })
    await expect.poll(async () => (await panelElements(page, ".handle"))[0]?.text, { timeout: 20_000 }).toBe("Ch.2")
    await expect
        .poll(async () => (await readStore(popup, "manga")).map(row => row.title), { timeout: 20_000 })
        .toEqual(["Demo Series"])
    const [manga] = await readStore(popup, "manga")
    expect(manga.id).toBe(`${SITE_ID}:manga:${SERIES_ID}`)
    expect(manga.mangaUrl).toBe(SERIES_URL)
    expect(manga.lastReadChapterNumber).toBe(2)

    await clickPanel(page, ".handle")
    await clickPanel(page, "button", { text: "Mark read" })
    await expect
        .poll(async () => (await panelElements(page, "button")).map(button => button.text), { timeout: 15_000 })
        .toContain("Marked ✓")
}

test("a chapter of a turned-on site whose chapter address names no series is tracked under its series", async () => {
    test.setTimeout(90_000)
    await withSite(async ({ context, popup }) => {
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expect(page.locator(FOLLOWED)).toHaveCount(0)
        await turnSiteOn(page, popup)
        await expectChapterTracked(page, popup)
    })
})

test("turning the site on from its series page, then opening a chapter, tracks the chapter", async () => {
    test.setTimeout(90_000)
    await withSite(async ({ context, popup }) => {
        const page = await context.newPage()
        await page.goto(SERIES_URL, { waitUntil: "load" })
        await turnSiteOn(page, popup)
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expectChapterTracked(page, popup)
    })
})

test("a site still switched off puts no panel on its chapter and keeps nothing", async () => {
    test.setTimeout(60_000)
    await withSite(async ({ context, popup }) => {
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await page.waitForTimeout(5000)
        await expect(page.locator("#__amr-chapter-prompt__")).toHaveCount(0)
        expect(await readStore(popup, "manga")).toEqual([])
    })
})
