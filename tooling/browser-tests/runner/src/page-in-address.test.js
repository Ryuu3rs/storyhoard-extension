import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { chromiumExtension } from "../../src/paths.js"
import { extensionDb } from "./extension-db.js"
import { panelElements } from "./panel-dom.js"

// A reader that keeps the page in its address: /chapter/<id>/1, /chapter/<id>/2. The saved chapter has no
// page in its address, so the panel has to look it up without one, and a page turn is not a new chapter.
// The title is seeded, and the page is served through route interception, so the panel's own part is tested
// without depending on a live site.

const CHAPTER = "00000000-0000-4000-8000-000000000002"
const CHAPTER_ADDRESS = `https://mangadex.org/chapter/${CHAPTER}`
const MANGA_ID = "mangadex:manga:00000000-0000-4000-8000-00000000000a"
const PANEL = "#__amr-chapter-prompt__"

const SERIES_ADDRESS = "https://mangadex.org/title/00000000-0000-4000-8000-00000000000a"
const SEED = {
    manga: [
        {
            id: MANGA_ID,
            title: "Seeded Series",
            normalizedTitle: "seeded series",
            authors: [],
            status: "unknown",
            addedAt: 1,
            updatedAt: 1,
            sourceId: "mangadex",
            sourceUrl: CHAPTER_ADDRESS,
            mangaUrl: SERIES_ADDRESS
        }
    ],
    sourceLinks: [
        {
            mangaId: MANGA_ID,
            sourceId: "mangadex",
            url: SERIES_ADDRESS,
            title: "Seeded Series",
            addedAt: 1,
            updatedAt: 1
        }
    ],
    chapters: [
        [1, "00000000-0000-4000-8000-000000000001"],
        [2, CHAPTER],
        [3, "00000000-0000-4000-8000-000000000003"]
    ].map(([number, id]) => ({
        id: `mangadex:chapter:${id}`,
        mangaId: MANGA_ID,
        sourceId: "mangadex",
        title: `Chapter ${number}`,
        url: `https://mangadex.org/chapter/${id}`,
        sortKey: number
    }))
}

const readPanel = async page => {
    const [title] = await panelElements(page, ".title")
    if (!title) return null
    const [select] = await panelElements(page, "select.chapsel")
    return {
        title: title.text,
        options: select?.options ?? 0,
        selected: select?.selected,
        marked: await page.evaluate(
            selector => document.querySelector(selector)?.getAttribute("data-test-same-panel"),
            PANEL
        )
    }
}

test("the panel finds a chapter whose address carries the page, and survives a page turn", async () => {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    try {
        let [worker] = context.serviceWorkers()
        worker ??= await context.waitForEvent("serviceworker")
        const app = await context.newPage()
        await app.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, { waitUntil: "domcontentloaded" })
        await app.waitForTimeout(1500)
        await app.evaluate(extensionDb, { put: SEED })

        await context.route("https://mangadex.org/chapter/**", route =>
            route.fulfill({
                contentType: "text/html",
                body: "<!doctype html><html><head><title>Reader</title></head><body><div style='height:3000px'>page</div></body></html>"
            })
        )
        const page = await context.newPage()
        await page.goto(`${CHAPTER_ADDRESS}/1`)

        await expect
            .poll(() => readPanel(page), { timeout: 20_000 })
            .toMatchObject({
                title: "Seeded Series",
                options: 3,
                selected: "Chapter 2"
            })

        await page.evaluate(selector => {
            document.querySelector(selector).setAttribute("data-test-same-panel", "1")
            history.pushState({}, "", location.pathname.replace(/\/1$/, "/2"))
        }, PANEL)
        // Longer than the panel's own address poll, so a rebuild would have happened by now.
        await page.waitForTimeout(3000)

        expect(await readPanel(page)).toMatchObject({ title: "Seeded Series", marked: "1", options: 3 })
    } finally {
        await context.close()
    }
})
