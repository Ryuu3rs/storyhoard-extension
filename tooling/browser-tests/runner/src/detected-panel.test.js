import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { copyChromiumBuild } from "./copy-build.js"
import { chromiumExtension } from "../../src/paths.js"
import { extensionDb } from "./extension-db.js"
import { clickPanel, panelElements } from "./panel-dom.js"

// The neutral path: a site with no bundled adapter, recognised only from its own page once the user
// has granted that one origin. The fixture is served at a made-up host through route interception, so
// no live site is hit. Chromium has no way to accept the native permission bubble from a test, so the
// grant is written into a temp copy of the manifest; the no-grant case below uses the real build.

const HOST = "read-demo.net"
const CHAPTER_URL = `https://${HOST}/manga/demo-series/chapter-3`
const DETECTED_PANEL = '#__amr-chapter-prompt__[data-amr-mode="detected"]'
const ANY_PANEL = "#__amr-chapter-prompt__"
const NEXT = 'button[aria-label="Next chapter"]'
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64"
)
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures")
const CHAPTER_HTML = readFileSync(path.join(FIXTURES, "detected-chapter.html"), "utf8")
const UUID_HOST = "uuid-reader.example"
const UUID_CHAPTER_URL = `https://${UUID_HOST}/comic/demo-series/chapter/00000001-3474-11f0-8269-fa163e02432f`
const UUID_NEXT_PATH = "/comic/demo-series/chapter/00000002-3474-11f0-8269-fa163e02432f"
const UUID_CHAPTER_HTML = readFileSync(path.join(FIXTURES, "detected-uuid-chapter.html"), "utf8")
const NOT_A_READER_HTML = `<!doctype html><html><head><title>Chapter 3 summary</title></head><body><h1>Demo Series wiki</h1><p>Plot summary.</p></body></html>`

function buildWithGrant(host = HOST) {
    const directory = mkdtempSync(path.join(tmpdir(), "amr-detected-"))
    copyChromiumBuild(directory)
    const manifestPath = path.join(directory, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    manifest.host_permissions = [...(manifest.host_permissions ?? []), `https://${host}/*`]
    writeFileSync(manifestPath, JSON.stringify(manifest))
    return directory
}

async function launch(extension, html, host = HOST) {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    })
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    await worker.evaluate(() => true)
    await context.route(`https://${host}/**`, route =>
        new URL(route.request().url()).pathname.startsWith("/img/")
            ? route.fulfill({ status: 200, contentType: "image/png", body: PNG })
            : route.fulfill({ status: 200, contentType: "text/html", body: html })
    )
    return { context, extensionId: new URL(worker.url()).host }
}

async function detectedRows(context, extensionId, host = HOST) {
    const inspector = await context.newPage()
    await inspector.goto(`chrome-extension://${extensionId}/app.html`, { waitUntil: "domcontentloaded" })
    const { manga, chapters } = await inspector.evaluate(extensionDb, { read: ["manga", "chapters"] })
    await inspector.close()
    return manga
        .filter(row => String(row.id).startsWith(`detected:${host}:manga:`))
        .map(row => ({
            id: row.id,
            title: row.title,
            chapters: chapters.filter(chapter => chapter.mangaId === row.id).length,
            sortKeys: chapters.filter(chapter => chapter.mangaId === row.id).map(chapter => chapter.sortKey)
        }))
}

test("granted reader page with no adapter gets the detected panel on the first load", async () => {
    const extension = buildWithGrant()
    const { context } = await launch(extension, CHAPTER_HTML)
    try {
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expect(page.locator(DETECTED_PANEL)).toBeAttached({ timeout: 15_000 })
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
})

// What a user normally hits: the worker has gone idle and this navigation is what wakes it. The marker
// proves the page was served by a new worker, not the one the test started with.
test("a stopped worker woken by the navigation still gets the panel on the first load", async () => {
    const extension = buildWithGrant()
    const { context, extensionId } = await launch(extension, CHAPTER_HTML)
    try {
        const [worker] = context.serviceWorkers()
        await worker.evaluate(() => {
            globalThis.__amrMarker = true
        })
        const control = await context.newPage()
        await control.goto(`chrome-extension://${extensionId}/app.html`, { waitUntil: "domcontentloaded" })
        // The app page messages the worker while it loads, which would restart a worker stopped too early.
        await control.waitForTimeout(3000)
        const session = await context.newCDPSession(control)
        const statuses = []
        session.on("ServiceWorker.workerVersionUpdated", event => {
            statuses.push(...event.versions.map(version => version.runningStatus))
        })
        await session.send("ServiceWorker.enable")
        await session.send("ServiceWorker.stopAllWorkers")
        await expect.poll(() => statuses.at(-1), { timeout: 10_000 }).toBe("stopped")
        await control.close()

        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expect(page.locator(DETECTED_PANEL)).toBeAttached({ timeout: 15_000 })
        const live = context.serviceWorkers().at(-1)
        expect(await live.evaluate(() => globalThis.__amrMarker === true)).toBe(false)
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
})

test("detected panel records the series and its chapter in the library", async () => {
    const extension = buildWithGrant()
    const { context, extensionId } = await launch(extension, CHAPTER_HTML)
    try {
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expect(page.locator(DETECTED_PANEL)).toBeAttached({ timeout: 15_000 })
        await expect
            .poll(async () => (await detectedRows(context, extensionId))[0]?.id, { timeout: 15_000 })
            .toBe(`detected:${HOST}:manga:demo-series`)
        const [row] = await detectedRows(context, extensionId)
        expect(row.chapters).toBeGreaterThan(0)
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
})

// Only the last of the three links says that this is chapter 2.5.
test("a half chapter is listed once, as itself, when a picture and 'Latest' link to it before its name", async () => {
    const extension = buildWithGrant()
    const half = "/manga/demo-series/chapter-2-5-the-gate"
    const list = `<div class="chapter-list">
        <a href="${half}?ref=latest">Latest</a>
        <a href="${half}"><img src="/img/1.png" alt="" /></a>
        <a href="${half}">Chapter 2.5 - The Gate</a>
    </div>`
    const { context, extensionId } = await launch(extension, CHAPTER_HTML.replace(/<select[\s\S]*?<\/select>/, list))
    try {
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expect
            .poll(async () => (await detectedRows(context, extensionId))[0]?.sortKeys.toSorted(), { timeout: 15_000 })
            .toEqual([2.5, 3])
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
})

// The page lists chapters 1, 2, 3 and 9, so the list's next after 3 is 9. The page's own Next link says 4.
test("Next follows the page's own link when the stored list would skip chapters", async () => {
    const extension = buildWithGrant()
    const sparse = CHAPTER_HTML.replace(
        '<option value="/manga/demo-series/chapter-3" selected>Chapter 3</option>',
        `<option value="/manga/demo-series/chapter-3" selected>Chapter 3</option>
            <option value="/manga/demo-series/chapter-9">Chapter 9</option>`
    )
    const { context } = await launch(extension, sparse)
    try {
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expect(page.locator(DETECTED_PANEL)).toBeAttached({ timeout: 15_000 })
        await clickPanel(page, ".handle")
        await expect
            .poll(async () => (await panelElements(page, "select"))[0]?.options ?? 0, { timeout: 15_000 })
            .toBeGreaterThan(3)
        await clickPanel(page, NEXT)
        await expect.poll(() => new URL(page.url()).pathname).toBe("/manga/demo-series/chapter-4")
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
})

for (const [shape, here, nextHref] of [
    ["a short c-number with a page file", "/manga/demo-series/c003/", "/manga/demo-series/c004/1.html"],
    ["a flat read-form address", "/Read1_Demo_Series_3", "/Read1_Demo_Series_4"]
]) {
    test(`${shape} gets the panel, and Next follows the page's own link`, async () => {
        const extension = buildWithGrant()
        const html = CHAPTER_HTML.replace(/<select[\s\S]*?<\/select>/, "").replaceAll(
            'href="/manga/demo-series/chapter-4"',
            `href="${nextHref}"`
        )
        const { context } = await launch(extension, html)
        try {
            const page = await context.newPage()
            await page.goto(`https://${HOST}${here}`, { waitUntil: "load" })
            await expect(page.locator(DETECTED_PANEL)).toBeAttached({ timeout: 15_000 })
            await clickPanel(page, ".handle")
            await clickPanel(page, NEXT, { timeout: 15_000 })
            await expect.poll(() => new URL(page.url()).pathname).toBe(nextHref)
        } finally {
            await context.close()
            rmSync(extension, { recursive: true, force: true })
        }
    })
}

test("a next-page link inside the same chapter is not taken for the next chapter", async () => {
    const extension = buildWithGrant()
    const html = CHAPTER_HTML.replace(/<select[\s\S]*?<\/select>/, "").replaceAll(
        'href="/manga/demo-series/chapter-4"',
        'href="/manga/demo-series/c003/2.html"'
    )
    const { context } = await launch(extension, html)
    try {
        const page = await context.newPage()
        await page.goto(`https://${HOST}/manga/demo-series/c003/1.html`, { waitUntil: "load" })
        await expect(page.locator(DETECTED_PANEL)).toBeAttached({ timeout: 15_000 })
        await page.waitForTimeout(3000)
        expect((await panelElements(page, NEXT)).map(button => button.disabled)).toEqual([true])
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
})

// A site whose chapter address is "/comic/<series>/chapter/<uuid>" and whose labels are Chinese ("第01話"): the
// number comes only from the page title, and the page's own next link reads "下一話". Before the label parser
// read CJK labels, the visit was never recorded and the panel ended on "Couldn't read the chapter list".
test("a UUID chapter address with a Chinese label is recorded as chapter 1, and Next follows 下一話", async () => {
    const extension = buildWithGrant(UUID_HOST)
    const { context, extensionId } = await launch(extension, UUID_CHAPTER_HTML, UUID_HOST)
    try {
        const page = await context.newPage()
        await page.goto(UUID_CHAPTER_URL, { waitUntil: "load" })
        await expect(page.locator(DETECTED_PANEL)).toBeAttached({ timeout: 15_000 })
        await expect
            .poll(async () => (await detectedRows(context, extensionId, UUID_HOST))[0]?.sortKeys, { timeout: 15_000 })
            .toEqual([1])
        const [row] = await detectedRows(context, extensionId, UUID_HOST)
        expect(row.id).toBe(`detected:${UUID_HOST}:manga:demo-series`)
        await clickPanel(page, ".handle")
        expect((await panelElements(page, ".title")).map(title => title.text)).not.toContain(
            "Couldn't read the chapter list"
        )
        await clickPanel(page, NEXT, { timeout: 15_000 })
        await expect.poll(() => new URL(page.url()).pathname).toBe(UUID_NEXT_PATH)
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
})

test("no panel and no library row without the user's grant", async () => {
    const { context, extensionId } = await launch(chromiumExtension, CHAPTER_HTML)
    try {
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await page.waitForTimeout(4000)
        await expect(page.locator(ANY_PANEL)).toHaveCount(0)
        expect(await detectedRows(context, extensionId)).toEqual([])
    } finally {
        await context.close()
    }
})

test("granted page whose address looks like a chapter but is not a reader gets no panel", async () => {
    const extension = buildWithGrant()
    const { context, extensionId } = await launch(extension, NOT_A_READER_HTML)
    try {
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await page.waitForTimeout(4000)
        await expect(page.locator(ANY_PANEL)).toHaveCount(0)
        expect(await detectedRows(context, extensionId)).toEqual([])
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
})
