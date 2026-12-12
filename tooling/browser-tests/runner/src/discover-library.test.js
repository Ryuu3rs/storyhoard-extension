import { expect, test } from "@playwright/test"
import { chromium } from "playwright"
import { chromiumExtension } from "../../src/paths.js"
import { putProtected } from "./protected-store.js"

// The app page's own behaviour, on a seeded library: the filter it opens on, the per-page control, opening
// a title from Activity, and the search popover's backdrop. Nothing here reaches a live site.

const SITE = "https://mangadex.org"
const row = (id, title, extra = {}) => ({
    id,
    title,
    normalizedTitle: title.toLowerCase(),
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1,
    sourceId: "mangadex",
    sourceUrl: `${SITE}/chapter/${id}`,
    mangaUrl: `${SITE}/title/${id}`,
    ...extra
})

const seed = ({ manga, history }) =>
    new Promise((resolve, reject) => {
        const open = indexedDB.open("all-mangas-reader")
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
            const db = open.result
            const tx = db.transaction(["manga", "historyEvents"], "readwrite")
            for (const m of manga) tx.objectStore("manga").put(m)
            for (const h of history) tx.objectStore("historyEvents").put(h)
            tx.oncomplete = () => {
                db.close()
                resolve()
            }
            tx.onerror = () => reject(tx.error)
        }
    })

async function openApp(manga, history = []) {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const appUrl = `chrome-extension://${new URL(worker.url()).host}/app.html`
    const page = await context.newPage()
    await page.goto(appUrl, { waitUntil: "domcontentloaded" })
    await page.waitForTimeout(1500)
    await page.evaluate(seed, { manga, history })
    await page.goto(appUrl, { waitUntil: "domcontentloaded" })
    return { context, page }
}

const activeFilter = page => page.getByRole("tab", { selected: true })
const openSection = (page, name) => page.locator("nav button", { hasText: name }).first().click()

test("the library opens on Updates when something is new, and offers All per page", async () => {
    const titles = Array.from({ length: 60 }, (_, i) => row(`m${i}`, `Quiet ${i}`))
    titles.push(row("fresh", "Fresh Title", { latestChapterNumber: 9, lastReadChapterNumber: 3 }))
    const { context, page } = await openApp(titles)
    try {
        await openSection(page, "Library")
        await expect(activeFilter(page)).toContainText("Updates")
        await expect(page.getByText("Fresh Title").first()).toBeVisible()

        await page.getByRole("tab", { name: /^All\b/ }).click()
        await page.getByRole("button", { name: /^Filter/ }).click()
        await page.getByRole("tab", { name: "Display" }).click()
        await page.getByLabel("Items per page").selectOption({ label: "All" })
        await page.keyboard.press("Escape")
        await expect(page.getByRole("button", { name: /Load more/ })).toHaveCount(0)
    } finally {
        await context.close()
    }
})

test("the library falls back when nothing is new, instead of opening empty", async () => {
    const { context, page } = await openApp([row("q", "Quiet Title")])
    try {
        await openSection(page, "Library")
        await expect(activeFilter(page)).toContainText("Ongoing")
        await expect(page.getByText("Quiet Title").first()).toBeVisible()
    } finally {
        await context.close()
    }
})

test("Activity opens a title on its site, even with no saved chapter row", async () => {
    const address = "https://history-title.invalid/title/t1"
    const history = [{ id: "h1", mangaId: "t1", type: "completed", occurredAt: Date.now() }]
    const { context, page } = await openApp([row("t1", "History Title", { mangaUrl: address })], history)
    try {
        await openSection(page, "Activity")
        await page.getByRole("button", { name: "History", exact: true }).click()
        await page.getByRole("button", { name: "History Title" }).click()
        const [worker] = context.serviceWorkers()
        await expect
            .poll(() => worker.evaluate(async () => (await chrome.tabs.query({})).map(t => t.pendingUrl || t.url)))
            .toContain(address)

        await page.getByRole("button", { name: "Show chapters" }).click()
        await expect(page.locator(".history-row.clickable")).toHaveCount(1)
    } finally {
        await context.close()
    }
})

test("the search popover's backdrop stays clear on hover, and it closes", async () => {
    const { context, page } = await openApp([row("q", "Quiet Title")])
    try {
        const field = page.getByPlaceholder(/search/i).first()
        await field.fill("zzzz no such title")
        await field.press("Enter")
        const backdrop = page.locator(".search-backdrop")
        await expect(backdrop).toBeVisible()
        await backdrop.hover({ position: { x: 5, y: 5 } })
        await expect.poll(() => backdrop.evaluate(el => getComputedStyle(el).backgroundColor)).toBe("rgba(0, 0, 0, 0)")

        await page.keyboard.press("Escape")
        await expect(backdrop).toHaveCount(0)

        await field.fill("zzzz again")
        await field.press("Enter")
        await expect(backdrop).toBeVisible()
        await backdrop.click({ position: { x: 5, y: 5 } })
        await expect(backdrop).toHaveCount(0)
    } finally {
        await context.close()
    }
})

test("the account row says when sync is paused or failing", async () => {
    const { context, page } = await openApp([])
    try {
        const [worker] = context.serviceWorkers()
        const setProblem = syncProblem =>
            worker.evaluate(putProtected, {
                account: {
                    token: "test_token",
                    lastPushAt: 0,
                    lastSyncAt: 0,
                    invalid: false,
                    autoSync: false,
                    syncProblem
                }
            })
        await setProblem("suspended")
        await page.reload({ waitUntil: "domcontentloaded" })
        await openSection(page, "Settings")
        await page.getByRole("button", { name: "weeb.ltd account" }).first().click()
        await expect(page.getByText("account suspended, sync paused")).toBeVisible()

        await setProblem("failed")
        await page.reload({ waitUntil: "domcontentloaded" })
        await openSection(page, "Settings")
        await page.getByRole("button", { name: "weeb.ltd account" }).first().click()
        await expect(page.getByText("last sync failed")).toBeVisible()
    } finally {
        await context.close()
    }
})

test("Reset progress asks first, then clears the position and stamps the reset", async () => {
    const started = row("r", "Started Title", { lastReadChapterNumber: 5, lastReadAt: 1000, lastReadChapterId: "c5" })
    const { context, page } = await openApp([started])
    const stored = () =>
        page.evaluate(
            () =>
                new Promise((resolve, reject) => {
                    const open = indexedDB.open("all-mangas-reader")
                    open.onerror = () => reject(open.error)
                    open.onsuccess = () => {
                        const get = open.result.transaction("manga").objectStore("manga").get("r")
                        get.onsuccess = () => {
                            open.result.close()
                            resolve(get.result)
                        }
                    }
                })
        )
    try {
        await openSection(page, "Library")
        await page.getByRole("button", { name: "Options" }).first().click({ force: true })
        const reset = page.getByRole("button", { name: "Reset progress" })

        page.once("dialog", dialog => dialog.dismiss())
        await reset.click()
        expect((await stored()).lastReadChapterNumber).toBe(5)

        page.once("dialog", dialog => dialog.accept())
        await reset.click()
        await expect(reset).toHaveCount(0)
        const after = await stored()
        expect(after.lastReadChapterNumber).toBeUndefined()
        expect(after.lastReadAt).toBeUndefined()
        expect(after.progressResetAt).toBeGreaterThan(0)
    } finally {
        await context.close()
    }
})

test("the account's fixed title and cover show over a saved source cover", async () => {
    const fixed = "https://fixed-cover.invalid/cover.png"
    const pixel = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
        "base64"
    )
    const { context, page } = await openApp([
        row("c", "Source Title", {
            displayTitle: "Fixed Title",
            coverUrl: "https://source-cover.invalid/cover.png",
            displayCoverUrl: fixed
        })
    ])
    try {
        await context.route("https://fixed-cover.invalid/**", route =>
            route.fulfill({ contentType: "image/png", body: pixel })
        )
        await page.evaluate(
            () =>
                new Promise((resolve, reject) => {
                    const open = indexedDB.open("all-mangas-reader")
                    open.onerror = () => reject(open.error)
                    open.onsuccess = () => {
                        const tx = open.result.transaction("covers", "readwrite")
                        tx.objectStore("covers").put({
                            mangaId: "c",
                            blob: new Blob(["old"], { type: "image/png" }),
                            cachedAt: 1
                        })
                        tx.oncomplete = () => {
                            open.result.close()
                            resolve()
                        }
                    }
                })
        )
        await page.reload({ waitUntil: "domcontentloaded" })
        await openSection(page, "Library")
        await expect(page.getByText("Fixed Title").first()).toBeVisible()
        await expect(page.getByText("Source Title")).toHaveCount(0)
        await expect(page.locator(`img[src="${fixed}"]`).first()).toBeAttached()
    } finally {
        await context.close()
    }
})
