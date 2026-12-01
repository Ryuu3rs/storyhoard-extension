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
// The series page's chapter links (its "Show all" list when it names one) are the chapter list, so the
// reader's dropdown holds every chapter and an update check finds a new one.
// The site is a made-up host served through route interception, its profile shaped like the seed's, with the
// host grant written into a temp copy of the manifest as in turn-on-site.test.js.

const HOST = "id-chapter-demo.net"
const SITE_ID = "id-chapter-demo"
const SERIES_ID = "01HV3K9MXNP2Q4R6S8T0V2W4Y6"
const CHAPTER_IDS = ["1", "2", "3", "4"].map(n => `01HV3K9MXNP2Q4R6S8T0V2W4Z${n}`)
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

// The series page shows only the newest chapters and loads the rest from a "Show all" endpoint, as the
// real site does. Each link wraps the label in markup with a "Last Read" marker and a timestamp.
const chapterLink = (id, number) => `<a href="/chapters/${id}" class="row"><span class="grow">
<span>Chapter ${number}</span><span x-show="last_read_chapter === '${id}'"><svg viewBox="0 0 1 1"><path d="M0 0"/></svg>
<span>Last Read</span></span></span><time datetime="2026-11-0${number}">2026-11-0${number}</time></a>`

const chapterLinks = (count, from = 1) =>
    CHAPTER_IDS.slice(from - 1, count)
        .map((id, i) => chapterLink(id, from + i))
        .reverse()
        .join("\n")

const seriesHtml = count => `<!doctype html><html><head>
<meta property="og:title" content="Demo Series | Id Chapter Demo"><title>Demo Series | Id Chapter Demo</title></head>
<body><h1>Demo Series</h1><div id="chapter-list">
${chapterLinks(count, count)}
<button hx-get="https://${HOST}/series/${SERIES_ID}/full-chapter-list" hx-target="#chapter-list">Show All Chapters</button>
</div><aside><a href="https://${HOST}/chapters/01HV3K9MXNP2Q4R6S8T0V2W4ZZ">Other Series Chapter 99</a></aside></body></html>`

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
    const site = { count: 3 }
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
            if (pathname.endsWith("/full-chapter-list")) {
                return route.fulfill({ status: 200, contentType: "text/html", body: chapterLinks(site.count) })
            }
            if (pathname.startsWith("/series/")) {
                return route.fulfill({ status: 200, contentType: "text/html", body: seriesHtml(site.count) })
            }
            const number = CHAPTER_IDS.findIndex(id => pathname.includes(id)) + 1
            return route.fulfill({ status: 200, contentType: "text/html", body: chapterHtml(number || 1) })
        })
        const popup = await context.newPage()
        await popup.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: "domcontentloaded" })
        // Written after the worker started, so the site is still switched off when the first page opens.
        await writeSeedRow(popup)
        await run({ context, popup, site })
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
    await expect
        .poll(async () => (await panelElements(page, "option")).map(option => option.text), { timeout: 20_000 })
        .toEqual(expect.arrayContaining(["Ch.1", "Ch.2", "Ch.3"]))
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

test("an update check finds the series' new chapter from its full chapter list", async () => {
    test.setTimeout(180_000)
    await withSite(async ({ context, popup, site }) => {
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await turnSiteOn(page, popup)
        await expectChapterTracked(page, popup)
        const chapters = async () =>
            (await readStore(popup, "chapters"))
                .filter(row => row.mangaId === `${SITE_ID}:manga:${SERIES_ID}`)
                .map(row => row.sortKey)
                .sort((a, b) => a - b)
        await expect.poll(chapters, { timeout: 20_000 }).toEqual([1, 2, 3])

        // The site releases chapter 4. Source responses are reused for a minute, so the check waits that out.
        site.count = 4
        await popup.waitForTimeout(61_000)
        const send = message => popup.evaluate(m => chrome.runtime.sendMessage(m), message)
        const before = (await send({ type: "updates:get" })).data?.checkedAt ?? 0
        expect((await send({ type: "updates:check" })).ok).toBe(true)
        await expect
            .poll(async () => (await send({ type: "updates:get" })).data?.checkedAt ?? 0, { timeout: 30_000 })
            .toBeGreaterThan(before)
        await expect.poll(chapters, { timeout: 20_000 }).toEqual([1, 2, 3, 4])
        await expect
            .poll(async () => (await readStore(popup, "manga"))[0]?.latestChapterNumber, { timeout: 20_000 })
            .toBe(4)
    })
})
