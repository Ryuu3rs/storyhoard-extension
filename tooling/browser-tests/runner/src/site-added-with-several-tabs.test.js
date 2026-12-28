import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { copyChromiumBuild } from "./copy-build.js"
import { extensionDb } from "./extension-db.js"
import { addSiteFromPopup } from "./toolbar-popup.js"

// Several chapters of one site are open when it is added from the toolbar popup of one of them. Each tab gets the panel
// of an added site, nothing is recorded twice, and the site is there once. The site is made up and served through route
// interception; the grant is in a temp copy of the manifest.

const HOST = "tabs-demo.net"
const chapter = (series, number) => `https://${HOST}/manga/${series}/chapter-${number}`
const OPEN = [
    chapter("demo-series", 3),
    chapter("demo-series", 4),
    // The same chapter in a second tab.
    chapter("demo-series", 3),
    chapter("other-series", 1)
]
const FOLLOWED = '#__amr-chapter-prompt__[data-amr-mode="followed"]'
const ANY_PANEL = "#__amr-chapter-prompt__"
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64"
)
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures")
const CHAPTER_HTML = readFileSync(path.join(FIXTURES, "detected-chapter.html"), "utf8")

const pageAt = url => {
    const [, series, number] = /^\/manga\/([^/]+)\/chapter-(\d+)/.exec(new URL(url).pathname) ?? []
    if (!series) return "<!doctype html><title>Tabs demo</title><p>Nothing here</p>"
    const name = series === "demo-series" ? "Demo Series" : "Other Series"
    return CHAPTER_HTML.replaceAll("Demo Series", name)
        .replaceAll("demo-series", series)
        .replaceAll("Chapter 3</title>", `Chapter ${number}</title>`)
        .replaceAll("Chapter 3</h2>", `Chapter ${number}</h2>`)
}

function buildWithGrant() {
    const directory = mkdtempSync(path.join(tmpdir(), "amr-several-tabs-"))
    copyChromiumBuild(directory)
    const manifestPath = path.join(directory, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    manifest.host_permissions = [...(manifest.host_permissions ?? []), `https://${HOST}/*`, `https://www.${HOST}/*`]
    writeFileSync(manifestPath, JSON.stringify(manifest))
    return directory
}

const twice = values => values.filter((value, at) => values.indexOf(value) !== at)

for (const autoAdd of [true, false])
    test(`adding a site with four of its chapters open, auto-add ${autoAdd ? "on" : "off"}`, async () => {
        test.setTimeout(90_000)
        const extension = buildWithGrant()
        const context = await chromium.launchPersistentContext("", {
            channel: "chromium",
            headless: true,
            args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
        })
        const errors = []
        try {
            let [worker] = context.serviceWorkers()
            worker ??= await context.waitForEvent("serviceworker")
            const extensionId = new URL(worker.url()).host
            await context.route(/^https?:\/\//, route => {
                const url = new URL(route.request().url())
                if (url.hostname !== HOST) return route.fulfill({ status: 404, body: "" })
                return url.pathname.startsWith("/img/")
                    ? route.fulfill({ status: 200, contentType: "image/png", body: PNG })
                    : route.fulfill({ status: 200, contentType: "text/html", body: pageAt(url.href) })
            })
            const control = await context.newPage()
            await control.goto(`chrome-extension://${extensionId}/app.html`, { waitUntil: "domcontentloaded" })
            await control.evaluate(
                value => chrome.runtime.sendMessage({ type: "settings:update", settings: { autoAdd: value } }),
                autoAdd
            )
            const tabs = []
            for (const url of OPEN) {
                const page = await context.newPage()
                page.on("pageerror", error => errors.push(`${url}: ${error.message}`))
                await page.goto(url, { waitUntil: "load" })
                await expect(page.locator(ANY_PANEL)).toBeAttached({ timeout: 15_000 })
                tabs.push(page)
            }

            await addSiteFromPopup(context, extensionId, tabs[1])

            for (const page of tabs) {
                await expect(page.locator(FOLLOWED), page.url()).toBeAttached({ timeout: 20_000 })
                await expect(page.locator(ANY_PANEL), page.url()).toHaveCount(1)
            }
            // What the tabs still have to say gets in.
            await control.waitForTimeout(3000)
            const stored = await control.evaluate(extensionDb, {
                read: ["archProfiles", "manga", "chapters", "historyEvents", "sourceLinks"]
            })
            expect(stored.archProfiles).toHaveLength(1)
            const titles = stored.manga
                .filter(({ sourceUrl }) => sourceUrl.includes(HOST))
                .map(({ title, lastReadChapterNumber }) => [title, lastReadChapterNumber])
                .sort()
            expect(titles).toEqual(
                autoAdd
                    ? [
                          ["Demo Series", 4],
                          ["Other Series", 1]
                      ]
                    : []
            )
            expect(twice(stored.chapters.map(({ mangaId, sortKey }) => `${mangaId} ${sortKey}`))).toEqual([])
            const events = stored.historyEvents.map(({ type, chapterId }) => `${type} ${chapterId}`)
            expect(twice(events)).toEqual([])
            expect(events.filter(event => event.startsWith("completed"))).toHaveLength(autoAdd ? 3 : 0)
            expect(errors).toEqual([])
        } finally {
            await context.close()
            rmSync(extension, { recursive: true, force: true })
        }
    })
