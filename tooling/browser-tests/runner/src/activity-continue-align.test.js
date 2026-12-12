import { expect, test } from "@playwright/test"
import { chromium } from "playwright"
import { chromiumExtension } from "../../src/paths.js"

// The Continue shelf on Activity: a title whose last read chapter has no number had no "Ch N of M" line,
// so its button sat a line higher than its neighbours'. Every card now carries the line and its button sits
// at the foot of the card. Only titles the reader is behind on belong on the shelf. The host is made up.

const row = (id, title, extra) => ({
    id,
    title,
    normalizedTitle: title.toLowerCase(),
    authors: [],
    status: "ongoing",
    sourceId: "demo",
    sourceMangaId: id,
    sourceUrl: `https://reader.example/series/${id}`,
    mangaUrl: `https://reader.example/series/${id}`,
    addedAt: 1,
    updatedAt: 1,
    readingStatus: "reading",
    lastReadAt: Date.now(),
    ...extra
})

// Runs in the extension's worker before any app page is open. The rows go in once the extension has created its
// database; until then an open would create an empty one in its place, so that open is called off and tried again.
const seed = manga =>
    new Promise((resolve, reject) => {
        const deadline = Date.now() + 20_000
        const attempt = () => {
            const open = indexedDB.open("all-mangas-reader")
            open.onupgradeneeded = () => open.transaction.abort()
            open.onerror = () => {
                if (open.error?.name !== "AbortError") return reject(open.error)
                if (Date.now() > deadline) return reject(new Error("The extension never created its database"))
                setTimeout(attempt, 100)
            }
            open.onsuccess = () => {
                const db = open.result
                const tx = db.transaction(["manga"], "readwrite")
                for (const m of manga) tx.objectStore("manga").put(m)
                tx.oncomplete = () => {
                    db.close()
                    resolve()
                }
                tx.onerror = () => reject(tx.error)
            }
        }
        attempt()
    })

async function openApp(manga) {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width: 1280, height: 900 },
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    try {
        await context.route(/^https?:\/\//, route => route.fulfill({ status: 404, body: "" }))
        let [worker] = context.serviceWorkers()
        worker ??= await context.waitForEvent("serviceworker")
        await worker.evaluate(seed, manga)
        const page = await context.newPage()
        await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, { waitUntil: "domcontentloaded" })
        return { context, page }
    } catch (error) {
        await context.close()
        throw error
    }
}

test("every Continue card shows a progress line and lines its button up with the others", async () => {
    const { context, page } = await openApp([
        row("opened", "Unnumbered Read", {
            latestChapterNumber: 15,
            latestChapterId: "demo:chapter:opened:15",
            lastReadChapterId: "demo:chapter:opened:extra"
        }),
        row("caught", "Five Behind", { latestChapterNumber: 85, lastReadChapterNumber: 80 })
    ])
    try {
        await page.locator("nav button", { hasText: "Activity" }).first().click()

        const cards = page.locator(".continue-card")
        await expect(cards).toHaveCount(2)
        const opened = cards.filter({ hasText: "Unnumbered Read" })
        await expect(opened.locator(".continue-meta")).toHaveText(/Started · 15 ch/)
        const tops = await cards
            .locator(".continue-btn")
            .evaluateAll(buttons => buttons.map(b => Math.round(b.getBoundingClientRect().top)))
        expect(tops).toHaveLength(2)
        expect(tops[0]).toBe(tops[1])
    } finally {
        await context.close()
    }
})

test("a reading title the reader is caught up on stays off the Continue shelf", async () => {
    const { context, page } = await openApp([
        row("behind", "Still Behind", { latestChapterNumber: 12, lastReadChapterNumber: 9 }),
        row("current", "All Caught Up", { latestChapterNumber: 40, lastReadChapterNumber: 40 }),
        row("same-id", "Same Last Chapter", {
            latestChapterId: "demo:chapter:same-id:7",
            lastReadChapterId: "demo:chapter:same-id:7"
        })
    ])
    try {
        await page.locator("nav button", { hasText: "Activity" }).first().click()

        const shelf = page.locator("[data-continue-shelf]")
        await expect(shelf.locator(".continue-card")).toHaveCount(1)
        await expect(shelf.getByText("Still Behind")).toBeVisible()
        await expect(shelf.getByText("3 new")).toBeVisible()
        await expect(shelf.getByText("All Caught Up")).toHaveCount(0)
        await expect(shelf.getByText("Same Last Chapter")).toHaveCount(0)
        await expect(shelf.getByText("Up to date")).toHaveCount(0)
    } finally {
        await context.close()
    }
})
