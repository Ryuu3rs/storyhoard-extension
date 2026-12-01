import { expect, test } from "@playwright/test"
import { chromium } from "playwright"
import { chromiumExtension } from "../../src/paths.js"

// Fix-it tells a list too long to read apart from a passing problem, offers to read a short list again, offers a
// relink for an entry an older version filed under the site's name, and gives a site whose list stopped working
// one row with its last repair try.

const seed = ({ manga, status, health }) =>
    new Promise((resolve, reject) => {
        const open = indexedDB.open("all-mangas-reader")
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
            const db = open.result
            const tx = db.transaction(["manga"], "readwrite")
            for (const m of manga) tx.objectStore("manga").put(m)
            tx.oncomplete = () => {
                db.close()
                chrome.storage.local.set({ updateStatus: status, profileHealth: health }).then(resolve, reject)
            }
            tx.onerror = () => reject(tx.error)
        }
    })

async function openApp() {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width: 1280, height: 900 },
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    await context.route(/^https?:\/\//, route => route.fulfill({ status: 404, body: "" }))
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const page = await context.newPage()
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, { waitUntil: "domcontentloaded" })
    await page.waitForTimeout(1500)
    return { context, page }
}

const base = { authors: [], status: "ongoing", addedAt: 1, updatedAt: 1 }

const manga = [
    {
        ...base,
        id: "stub-site.example:manga:stub",
        title: "stub-site.example",
        normalizedTitle: "stub-site.example",
        sourceId: "stub-site.example",
        mangaUrl: "https://stub-site.example",
        sourceUrl: "https://stub-site.example/chapter/9"
    }
]

const status = {
    checkedAt: Date.now(),
    checked: 4,
    updated: 0,
    failed: 1,
    errors: [
        {
            mangaId: "alpha-site.example:manga:long-title",
            title: "Long Running Title",
            message: "Request limit of 20 exceeded",
            sourceId: "alpha-site.example",
            cause: "request-limit"
        }
    ],
    shortLists: { "beta-site.example": 3 },
    emptyLists: { "gamma-site.example": 2 }
}

const health = {
    "gamma-site.example": {
        state: "degraded",
        badRuns: 2,
        degradedSince: Date.now() - 60_000,
        lastRunAt: Date.now() - 60_000,
        heal: { at: Date.now() - 30_000, ok: false, message: "Found this title's page but no chapter list in it." }
    }
}

test("a too-long list, a short list, a stopped list and a site-named entry each get their own fix", async () => {
    const { context, page } = await openApp()
    try {
        await page.evaluate(seed, { manga, status, health })
        await page.reload({ waitUntil: "domcontentloaded" })
        await page.locator("nav button", { hasText: "Sources" }).first().click()
        await page
            .getByRole("navigation", { name: "Sources pages" })
            .getByRole("button", { name: "Fix updates" })
            .click()
        const fixit = page.locator("main [data-fixit]")

        const tooLong = fixit.locator("[data-fixit-too-long]")
        await expect(tooLong.getByText("Long Running Title")).toBeVisible()
        await expect(tooLong.getByText("does not clear by waiting")).toBeVisible()
        await expect(fixit.getByText("Will retry on their own")).toHaveCount(0)

        const short = fixit.locator("[data-fixit-short]")
        await expect(short.getByText("3 titles", { exact: true })).toBeVisible()
        const reread = short.getByRole("button", { name: "Re-read this site's list" })
        await expect(reread).toBeVisible()
        await reread.click()
        await expect(reread).toHaveCount(0)

        const broken = fixit.locator("[data-fixit-broken]")
        await expect(broken.getByText("Stopped listing chapters")).toBeVisible()
        await expect(broken.getByText("Open any chapter on this site")).toBeVisible()
        await expect(broken.getByText("2 titles", { exact: true })).toBeVisible()
        await expect(broken.getByText("Last try: Found this title's page but no chapter list in it.")).toBeVisible()
        await expect(broken.getByRole("button", { name: "Re-read this site's list" })).toBeVisible()
        await expect(fixit.getByText("Add the site again")).toHaveCount(0)

        const stubs = fixit.locator("[data-fixit-stubs]")
        await expect(stubs.getByText("stub-site.example")).toBeVisible()
        await expect(stubs.getByText("Pick the series it belongs to")).toBeVisible()
        await expect(fixit.locator("#fixit-names")).toHaveCount(0)
        await expect(fixit.locator("#fixit-sites")).toHaveCount(0)
    } finally {
        await context.close()
    }
})
