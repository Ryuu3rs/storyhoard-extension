import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { artifactsDirectory } from "../../src/paths.js"
import { copyChromiumBuild } from "./copy-build.js"
import { extensionDb } from "./extension-db.js"
import { addSiteFromPopup } from "./toolbar-popup.js"

// On a site the reader added, a pasted series page adds the title with nothing marked read. What the reader copies
// for support then tells about their titles and never names the site. The site is made up and served here.

const HOST = "read-demo.net"
const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

const html = (title, body) => ({
    status: 200,
    contentType: "text/html",
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>${title}</title>
<meta property="og:title" content="${title}" /></head><body><h1>${title}</h1>${body}</body></html>`
})
const SERIES = { "demo-series": ["Demo Series", 5], "quiet-orchard": ["Quiet Orchard", 12] }
const listOf = slug =>
    Array.from(
        { length: SERIES[slug][1] },
        (_, n) => `<li><a href="/manga/${slug}/chapter-${n + 1}">Chapter ${n + 1}</a></li>`
    ).join("")
const CHAPTER_HTML = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "detected-chapter.html"),
    "utf8"
)
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64"
)

function answer(pathname) {
    const [, series, chapter] = /^\/manga\/([\w-]+)(?:\/chapter-(\d+))?\/?$/.exec(pathname) ?? []
    if (series && SERIES[series]) {
        if (chapter) return { status: 200, contentType: "text/html", body: CHAPTER_HTML }
        return html(SERIES[series][0], `<ul>${listOf(series)}</ul>`)
    }
    if (pathname.startsWith("/img/")) return { status: 200, contentType: "image/png", body: PNG }
    if (pathname.startsWith("/genre/")) {
        const links = Object.keys(SERIES).map(slug => `<a href="/manga/${slug}">${SERIES[slug][0]}</a>`)
        return html("Action", links.join(""))
    }
    return { status: 404, contentType: "text/html", body: "gone" }
}

async function openWithSite() {
    const extension = mkdtempSync(path.join(tmpdir(), "amr-series-"))
    copyChromiumBuild(extension)
    const manifestPath = path.join(extension, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    manifest.host_permissions = [...(manifest.host_permissions ?? []), `https://${HOST}/*`, `https://www.${HOST}/*`]
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width: 1280, height: 900 },
        permissions: ["clipboard-read", "clipboard-write"],
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    })
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    // A page opened before the background listens would go unseen.
    await worker.evaluate(() => true)
    const extensionId = new URL(worker.url()).host
    await context.route(/^https?:\/\//, route => {
        const { hostname, pathname } = new URL(route.request().url())
        const isSite = hostname.replace(/^www\./, "") === HOST
        return route.fulfill(isSite ? answer(pathname) : { status: 404, body: "" })
    })
    const reader = await context.newPage()
    await reader.goto(`https://${HOST}/manga/demo-series/chapter-3`, { waitUntil: "load" })
    await expect(reader.locator("#__amr-chapter-prompt__")).toBeAttached({ timeout: 15_000 })
    await addSiteFromPopup(context, extensionId, reader)
    await reader.close()
    const app = await context.newPage()
    await app.goto(`chrome-extension://${extensionId}/app.html`, { waitUntil: "domcontentloaded" })
    const goTo = name =>
        app.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name, exact: true }).click()
    const close = async () => {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
    return { app, goTo, close }
}

const rowsOf = app => app.evaluate(extensionDb, { read: ["manga", "chapters", "progress"] })
const titleRow = ({ manga }, slug) => manga.find(({ mangaUrl = "" }) => mangaUrl.endsWith(`/manga/${slug}`))

test("a pasted series page adds the title unread, and the support info names no site", async () => {
    test.setTimeout(120_000)
    const { app, goTo, close } = await openWithSite()
    try {
        await goTo("Library")
        await app.getByRole("button", { name: "Library tools" }).click()
        await app.getByRole("menuitem", { name: "Add title by URL" }).click()
        const field = app.getByRole("textbox", { name: "Series or chapter URL" })
        const paste = async address => {
            await field.fill(address)
            await app.locator(".url-form").getByRole("button", { name: "Add" }).click()
        }

        await paste(`https://${HOST}/genre/action`)
        await expect(app.getByText(/doesn't recognise this link as a series page or a chapter/)).toBeVisible({
            timeout: 30_000
        })
        await paste(`https://${HOST}/manga/quiet-orchard`)
        await expect(app.getByText("Added “Quiet Orchard” to your library. No chapter is marked read.")).toBeVisible({
            timeout: 30_000
        })
        await app.screenshot({ path: path.join(SHOTS, "add-by-series-page.png") })
        const added = await rowsOf(app)
        const orchard = titleRow(added, "quiet-orchard")
        expect(added.manga).toHaveLength(2)
        expect(orchard).toMatchObject({ title: "Quiet Orchard", latestChapterNumber: 12 })
        expect(orchard.lastReadChapterNumber).toBeUndefined()
        expect(added.progress.filter(({ mangaId }) => mangaId === orchard.id)).toEqual([])
        expect(added.chapters.filter(({ mangaId }) => mangaId === orchard.id)).toHaveLength(12)

        await paste(`https://www.${HOST}/manga/quiet-orchard/`)
        await expect(app.getByText(/Already in your library as “Quiet Orchard”/)).toBeVisible({ timeout: 30_000 })
        expect((await rowsOf(app)).manga.map(({ id }) => id).sort()).toEqual(added.manga.map(({ id }) => id).sort())

        const card = app.getByRole("button", { name: "Find titles similar to Quiet Orchard" }).locator("..")
        await card.hover()
        await card.getByRole("button", { name: "Options" }).click()
        const one = app.getByRole("button", { name: "Copy support info" })
        await one.scrollIntoViewIfNeeded()
        await one.click()
        await expect(app.getByText(/This title's name is included/)).toBeVisible({ timeout: 15_000 })
        await app.screenshot({ path: path.join(SHOTS, "copy-support-info.png") })
        const info = await app.evaluate(() => navigator.clipboard.readText())
        expect(info).toContain("Quiet Orchard")
        expect(info).toMatch(/title added: Quiet Orchard \(.*by: pasted series page\)/)
        expect(info).not.toContain("Demo Series")
        expect(info).not.toMatch(/read-demo|https?:/)
        writeFileSync(path.join(SHOTS, "support-info.txt"), info)
        await app.keyboard.press("Escape")

        await goTo("Sources")
        await app.getByRole("button", { name: /^Fix updates/ }).click()
        await app.getByRole("button", { name: "Copy for support" }).press("Enter")
        await expect(app.getByRole("button", { name: "Save as file" })).toBeVisible({ timeout: 15_000 })
        // Someone on the keyboard stays on the button that was pressed.
        await expect(app.locator("[data-support-copy]")).toBeFocused()
        const save = app.getByRole("button", { name: "Save as file" })
        await save.hover()
        // A text link stays readable with the mouse on it.
        await expect(save).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
        await app.screenshot({ path: path.join(SHOTS, "copy-for-support.png") })
        const log = await app.evaluate(() => navigator.clipboard.readText())
        expect(log).toContain("StoryHoard")
        expect(log).not.toMatch(/read-demo|https?:/)
        writeFileSync(path.join(SHOTS, "support-log.txt"), log)
    } finally {
        await close()
    }
})
