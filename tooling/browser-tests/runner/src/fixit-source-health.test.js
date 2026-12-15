import { expect, test } from "@playwright/test"
import { chromium } from "playwright"
import { chromiumExtension } from "../../src/paths.js"
import { extensionDb } from "./extension-db.js"

// Fix-it tells a list too long to read apart from a passing problem, offers to read a short list again, offers a
// relink for an entry an older version filed under the site's name, and gives a site whose list stopped working
// one row with its last repair try.

const seed = async (page, { manga, status, health }) => {
    await page.evaluate(extensionDb, { put: { manga } })
    await page.evaluate(values => chrome.storage.local.set(values), { updateStatus: status, profileHealth: health })
}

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

// The problems below are only kept for titles the library still has on those sites, and a title on a site the app
// does not know waits for it to be turned back on instead, so these are on the two it always has.
const onSite = (sourceId, id, title) => ({
    ...base,
    id: `${sourceId}:manga:${id}`,
    title,
    normalizedTitle: title.toLowerCase(),
    sourceId,
    sourceMangaId: id,
    mangaUrl: `https://${sourceId}/series/${id}`,
    sourceUrl: `https://${sourceId}/series/${id}/chapter-9`
})

const manga = [
    {
        ...base,
        id: "stub-site.example:manga:stub",
        title: "stub-site.example",
        normalizedTitle: "stub-site.example",
        sourceId: "stub-site.example",
        mangaUrl: "https://stub-site.example",
        sourceUrl: "https://stub-site.example/chapter/9"
    },
    onSite("webtoons", "long-title", "Long Running Title"),
    ...["one", "two", "three"].map(id => onSite("webtoons", id, `Short ${id}`)),
    ...["one", "two"].map(id => onSite("mangadex", id, `Stopped ${id}`))
]

const status = {
    checkedAt: Date.now(),
    checked: 4,
    updated: 0,
    failed: 1,
    errors: [
        {
            mangaId: "webtoons:manga:long-title",
            title: "Long Running Title",
            message: "Request limit of 20 exceeded",
            sourceId: "webtoons",
            cause: "request-limit"
        }
    ],
    shortLists: { webtoons: 3 },
    emptyLists: { mangadex: 2 }
}

const health = {
    mangadex: {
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
        await seed(page, { manga, status, health })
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
