import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { chromiumExtension } from "../../src/paths.js"
import { extensionDb } from "./extension-db.js"

// The Stats page of an empty library, of one title and of many, against numbers counted here from what is stored. The
// titles come in through an import, as a reader's would. Sites are made up and answer nothing.

const DAY = 86_400_000
const MANY = 260

// Title `at` was read up to its own number of chapters, one a day back from today, so title 0 on today only.
function envelope(count) {
    const now = Date.now()
    const data = { manga: [], sourceLinks: [], chapters: [], progress: [], historyEvents: [] }
    for (let at = 0; at < count; at++) {
        const id = `stats-${at % 7}:manga:title-${at}`
        const sourceId = `stats-${at % 7}`
        const home = `https://${sourceId}.example/manga/title-${at}`
        const read = (at % 4) + 1
        const latest = at % 3 === 0 ? read : read + 2
        const url = number => `${home}/chapter-${number}`
        const chapterId = number => `${sourceId}:chapter:title-${at}:${number}`
        data.manga.push({
            id,
            title: `A rather long title of a story, number ${at}`,
            normalizedTitle: `a rather long title of a story number ${at}`,
            authors: [],
            genres: [["Action", "Drama", "Slice of life in a very long genre name"][at % 3]],
            status: "ongoing",
            sourceId,
            sourceMangaId: `title-${at}`,
            sourceUrl: url(read),
            mangaUrl: home,
            latestChapterId: chapterId(latest),
            latestChapterNumber: latest,
            lastReadChapterId: chapterId(read),
            lastReadChapterNumber: read,
            lastReadChapterUrl: url(read),
            lastReadAt: now,
            addedAt: now - 30 * DAY,
            updatedAt: now,
            ...(at % 5 === 0 ? { rating: 4 } : {})
        })
        for (let number = 1; number <= latest; number++)
            data.chapters.push({
                id: chapterId(number),
                mangaId: id,
                sourceId,
                title: `Chapter ${number}`,
                url: url(number),
                sortKey: number
            })
        for (let number = 1; number <= read; number++) {
            const occurredAt = now - (read - number) * DAY
            data.progress.push({
                mangaId: id,
                chapterId: chapterId(number),
                completed: true,
                pageIndex: 0,
                updatedAt: occurredAt
            })
            data.historyEvents.push({ mangaId: id, chapterId: chapterId(number), type: "completed", occurredAt })
        }
    }
    return { format: "all-mangas-reader", version: 1, exportedAt: now, data }
}

const localDay = at => {
    const date = new Date(at)
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

function expected({ manga, progress, historyEvents }) {
    const read = historyEvents.filter(({ type }) => type === "completed")
    const days = new Set(read.map(({ occurredAt }) => localDay(occurredAt)))
    const completed = progress.filter(row => row.completed).length
    return {
        Completed: completed,
        Saved: manga.length,
        "Active days (all-time)": days.size,
        // Every title was read on each day up to today.
        "Day streak": days.size,
        "Longest streak": days.size,
        "This week": read.length,
        "Series done": manga.filter(row => row.lastReadChapterNumber >= row.latestChapterNumber).length,
        Sources: new Set(manga.map(({ sourceId }) => sourceId)).size,
        Rated: manga.filter(({ rating }) => rating !== undefined).length,
        "Time read": completed * 5 < 60 ? `${completed * 5}m` : `${Math.round((completed * 5) / 60)}h`
    }
}

for (const count of [0, 1, MANY])
    test(`the Stats page with ${count} titles counts what the library holds, wide and narrow`, async () => {
        const context = await chromium.launchPersistentContext("", {
            channel: "chromium",
            headless: true,
            viewport: { width: 1280, height: 900 },
            args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
        })
        const errors = []
        try {
            await context.route(/^https?:\/\//, route => route.fulfill({ status: 404, body: "" }))
            let [worker] = context.serviceWorkers()
            worker ??= await context.waitForEvent("serviceworker")
            const page = await context.newPage()
            page.on("pageerror", error => errors.push(error.message))
            await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, {
                waitUntil: "domcontentloaded"
            })
            await page.locator("nav button", { hasText: "Stats" }).first().click()
            const box = label =>
                page.locator("main .stat-box", { has: page.getByText(label, { exact: true }) }).locator("strong")
            await expect(box("Saved")).toHaveText("0")
            if (count > 0) {
                const answer = await page.evaluate(
                    given => chrome.runtime.sendMessage({ type: "data:import", envelope: given }),
                    envelope(count)
                )
                expect(answer).toMatchObject({ ok: true })
            }
            const stored = await page.evaluate(extensionDb, { read: ["manga", "progress", "historyEvents"] })
            expect(stored.manga).toHaveLength(count)
            const numbers = expected(stored)

            for (const width of [1280, 360]) {
                await page.setViewportSize({ width, height: 780 })
                // The numbers an open page already shows follow what was imported, without a reload.
                for (const [label, value] of Object.entries(numbers))
                    await expect(box(label).first(), `${label} at ${width}`).toHaveText(String(value))
                await expect(page.locator("main .hm-cell[title*='chapter']")).toHaveCount(
                    numbers["Active days (all-time)"]
                )
                const tooWide = await page.evaluate(
                    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
                )
                expect(tooWide, `the page scrolls sideways at ${width}`).toBeLessThanOrEqual(0)
            }
            await expect(page.locator("main [role='alert']")).toHaveCount(0)

            await page.reload({ waitUntil: "domcontentloaded" })
            await page.locator("nav button, nav a", { hasText: "Stats" }).first().click({ timeout: 10_000 })
            await expect(box("Saved")).toHaveText(String(count))
            expect(errors).toEqual([])
        } finally {
            await context.close()
        }
    })
