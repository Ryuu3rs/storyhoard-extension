import { expect, test } from "@playwright/test"
import { chromium } from "playwright"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { artifactsDirectory, chromiumExtension } from "../../src/paths.js"

// Discover's title search: what was typed stays in the box while the site search also tries the title's other
// names, and the page says "not found" only for sources that were asked. Every answer is mocked.

const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

const TITLE = "Tower Song"
const OTHER_NAME = "Tab-eui Norae"
const HOST = "reader-demo.invalid"
const NAMES = {
    id: 7001,
    popularity: 10,
    title: { english: TITLE, romaji: OTHER_NAME, native: null },
    synonyms: ["Song of Towers"]
}

const catalogTitle = (title, altTitles = [OTHER_NAME]) => ({
    workId: null,
    anilistId: 7001,
    title,
    altTitles,
    cover: null,
    mediaType: "manhwa",
    status: "releasing",
    year: 2022,
    genres: ["Action"],
    isAdult: false,
    readers: 3
})

const series = (digit, title, altTitles = []) => ({
    id: `${digit.repeat(8)}-1111-4111-8111-111111111111`,
    type: "manga",
    attributes: {
        title: { en: title },
        altTitles: altTitles.map(name => ({ en: name })),
        status: "ongoing",
        contentRating: "safe",
        createdAt: "2020-01-01T00:00:00+00:00",
        updatedAt: "2020-01-01T00:00:00+00:00"
    },
    relationships: []
})

const OWN_SITE_ROW = {
    id: "reader-demo:manga:orchard",
    title: "Quiet Orchard",
    normalizedTitle: "quiet orchard",
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1,
    sourceId: "reader-demo",
    sourceUrl: `https://${HOST}/manga/orchard/chapter-1`,
    sourceMangaId: "orchard",
    mangaUrl: `https://${HOST}/manga/orchard`
}

const seed = ([manga, suggestions]) =>
    Promise.all([
        chrome.storage.local.set({ suggestions: { suggestions, updatedAt: Date.now() } }),
        new Promise((resolve, reject) => {
            const open = indexedDB.open("all-mangas-reader")
            open.onerror = () => reject(open.error)
            open.onsuccess = () => {
                const tx = open.result.transaction(["manga"], "readwrite")
                tx.objectStore("manga").put(manga)
                tx.oncomplete = () => resolve(open.result.close())
                tx.onerror = () => reject(tx.error)
            }
        })
    ])

async function openApp({
    onSites = {},
    names = null,
    slow = {},
    suggestions = [],
    android = false,
    width = 1280
} = {}) {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width, height: 900 },
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    if (android) {
        await context.addInitScript(() => {
            if (globalThis.chrome?.runtime?.getPlatformInfo)
                chrome.runtime.getPlatformInfo = () => Promise.resolve({ os: "android", arch: "arm", nacl_arch: "arm" })
        })
    }
    const asked = { catalog: [], sites: [] }
    await context.route(/^https?:\/\//, async route => {
        const url = new URL(route.request().url())
        const json = body =>
            route
                .fulfill({
                    status: 200,
                    contentType: "application/json",
                    headers: { "access-control-allow-origin": "*" },
                    body: JSON.stringify(body)
                })
                .catch(() => {})
        const wait = term => new Promise(resolve => setTimeout(resolve, slow[term] ?? 0))
        if (url.hostname === "weeb.ltd" && url.pathname === "/api/public/search") {
            const term = url.searchParams.get("q")
            asked.catalog.push(term)
            await wait(term)
            return json({ results: [catalogTitle(term)] })
        }
        if (url.hostname === "graphql.anilist.co") {
            const forNames = (route.request().postData() ?? "").includes("popularity title")
            return json({ data: forNames && names ? { Page: { media: [names] } } : null })
        }
        if (url.hostname === "api.mangadex.org" && url.pathname === "/manga") {
            const term = url.searchParams.get("title")
            asked.sites.push(term)
            await wait(term)
            return json({ result: "ok", data: onSites[term] ?? [] })
        }
        return route.fulfill({ status: 404, contentType: "application/json", body: "{}" }).catch(() => {})
    })
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const appUrl = `chrome-extension://${new URL(worker.url()).host}/app.html`
    const page = await context.newPage()
    await page.goto(appUrl, { waitUntil: "domcontentloaded" })
    await page.waitForTimeout(1500)
    await page.evaluate(seed, [OWN_SITE_ROW, suggestions])
    await page.goto(appUrl, { waitUntil: "domcontentloaded" })
    const menu = page.getByRole("button", { name: /open menu/i })
    if (await menu.isVisible()) await menu.click()
    await page
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("button", { name: "Discover", exact: true })
        .click()
    return { context, page, asked, box: page.locator(".home-search input") }
}

const resultsButton = page => page.locator(".search-all-sites")
const openTitlePage = async (page, name) => {
    await page.locator(".title-card", { hasText: name }).click()
    const dialog = page.getByRole("dialog", { name })
    await expect(dialog).toBeVisible()
    await expect(dialog.locator(".where-progress")).toHaveCount(0)
    return dialog
}

test("the typed name and its titles stay while the site search tries the other names", async () => {
    const { context, page, asked, box } = await openApp({
        names: NAMES,
        onSites: { [OTHER_NAME]: [series("1", OTHER_NAME)] }
    })
    try {
        await box.fill(TITLE)
        await expect(resultsButton(page)).toContainText(/1$/, { timeout: 15_000 })
        await expect(box).toHaveValue(TITLE)
        await expect(page.locator(".title-card")).toHaveText(new RegExp(TITLE))
        expect(asked.catalog).toEqual([TITLE])
        expect(asked.sites).toEqual([TITLE, OTHER_NAME])
        await expect(resultsButton(page)).toContainText(`under “${OTHER_NAME}”`)

        await resultsButton(page).click()
        await expect(page.locator("[data-results-under-name]")).toHaveText(
            `Nothing came up under “${TITLE}”. These results are for its other name “${OTHER_NAME}”.`
        )
        await page.screenshot({ path: path.join(SHOTS, "discover-results-under-other-name.png") })

        await page.locator(".search-other-names").getByRole("button", { name: "Song of Towers" }).click()
        await expect(box).toHaveValue("Song of Towers")
        await expect(page.locator(".title-card")).toHaveText(/Song of Towers/)
        await expect(page.locator(".search-other-names").getByRole("button", { name: TITLE })).toBeVisible()
    } finally {
        await context.close()
    }
})

test("results under another name are still there after opening a title and going back", async () => {
    const { context, page, box } = await openApp({
        names: NAMES,
        onSites: { [OTHER_NAME]: [series("1", OTHER_NAME)] }
    })
    try {
        await box.fill(TITLE)
        await expect(resultsButton(page)).toContainText(`under “${OTHER_NAME}”`, { timeout: 15_000 })
        await openTitlePage(page, TITLE)
        await page.getByRole("button", { name: "← All titles" }).click()
        await expect(resultsButton(page)).toContainText(`under “${OTHER_NAME}”`, { timeout: 15_000 })
        await expect(box).toHaveValue(TITLE)
    } finally {
        await context.close()
    }
})

test("a slow answer for an old search does not replace a newer one", async () => {
    const { context, page, box } = await openApp({
        slow: { "Old Lantern": 2500 },
        onSites: { "Old Lantern": [series("1", "Old Lantern")], "New Harbor": [series("2", "New Harbor")] }
    })
    try {
        await box.fill("Old Lantern")
        await box.press("Enter")
        await page.waitForTimeout(300)
        await box.fill("New Harbor")
        await box.press("Enter")
        await expect(resultsButton(page)).toContainText(/1$/, { timeout: 15_000 })
        await page.waitForTimeout(3000)
        await expect(box).toHaveValue("New Harbor")
        await expect(page.locator(".title-card")).toHaveText(/New Harbor/)
        await resultsButton(page).click()
        await expect(page.locator(".result-title")).toHaveText(["New Harbor"])
    } finally {
        await context.close()
    }
})

test("Find on a suggestion tries the names it came with and says which one matched", async () => {
    const { context, page, asked, box } = await openApp({
        onSites: { [OTHER_NAME]: [series("1", OTHER_NAME)] },
        suggestions: [
            {
                anilistId: 7001,
                title: TITLE,
                searchTitles: [TITLE, "Song of Towers", OTHER_NAME],
                reasons: [],
                genres: [],
                score: 1,
                frequency: 1
            }
        ]
    })
    try {
        await page.locator(".podium-item .poster").click()
        await expect(resultsButton(page)).toContainText(`under “${OTHER_NAME}”`, { timeout: 15_000 })
        await expect(box).toHaveValue(TITLE)
        expect(asked.sites).toEqual([TITLE, "Song of Towers", OTHER_NAME])
        expect(asked.catalog).toEqual([TITLE])
    } finally {
        await context.close()
    }
})

test("a title page lists a source that files it under another spelling, and not its sequel", async () => {
    const { context, page, box } = await openApp({
        onSites: {
            [TITLE]: [
                series("1", "Tabeui Nolae", [TITLE]),
                series("2", "Tabeui Nolae: Geu Hu", [TITLE, `${TITLE}: Aftermath`]),
                series("3", `${TITLE} 2`, [TITLE])
            ]
        }
    })
    try {
        await box.fill(TITLE)
        const dialog = await openTitlePage(page, TITLE)
        await expect(dialog.getByRole("button", { name: "Track", exact: true })).toHaveCount(1)
        await dialog.getByRole("button", { name: "Track", exact: true }).click()
        await page.keyboard.press("Escape")
        await resultsButton(page).click()
        await expect(page.locator(".result-title")).toHaveCount(3)
    } finally {
        await context.close()
    }
})

for (const { name, android, width } of [
    { name: "desktop", android: false, width: 1280 },
    { name: "phone", android: true, width: 375 }
])
    test(`a title page says not found only for the source asked, and where to look next (${name})`, async () => {
        const { context, page, asked, box } = await openApp({ android, width })
        try {
            await box.fill(TITLE)
            const dialog = await openTitlePage(page, TITLE)
            await dialog.locator("[data-site-search-chips]").scrollIntoViewIfNeeded()
            await page.screenshot({ path: path.join(SHOTS, `discover-title-page-${name}.png`) })
            await expect(box).toHaveAttribute("placeholder", "Search for a title…")
            await expect(dialog.locator("[data-site-search-note]")).toHaveText(
                "Not found on the one source StoryHoard searched. StoryHoard can't search your own sites itself. " +
                    (android
                        ? "Copy the name above and paste it into your browser's search bar, or open a site below."
                        : "Use “Search your sites” above, or open a site below.")
            )
            await expect(dialog.getByRole("button", { name: "Search your sites ↗" })).toHaveCount(android ? 0 : 1)
            await expect(dialog.getByRole("button", { name: "Copy name" })).toHaveCount(android ? 1 : 0)
            await expect(dialog.getByRole("button", { name: `${HOST} ↗` })).toBeVisible()
            expect(asked.sites).toContain(TITLE)
            if (!android) await expect(dialog.locator(".where-nosite")).toContainText("yet. You can search the web")
        } finally {
            await context.close()
        }
    })
