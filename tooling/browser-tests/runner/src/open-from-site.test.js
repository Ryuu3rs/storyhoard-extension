import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { chromiumExtension } from "../../src/paths.js"
import { extensionDb } from "./extension-db.js"

// "Open in StoryHoard" on weeb.ltd: the title's own page opens in the app at once, while the source search is
// still waiting on the network. A title already in the library opens under the id it has there, and one that
// only shares a short name with a library title lands on a search for it. Every request is answered here or
// refused: no name resolves, so nothing reaches a real site.

const SITE_PAGE = `<!doctype html><title>Title</title><button>Open in StoryHoard</button><script>
const { anilistId, title } = Object.fromEntries(new URLSearchParams(location.search))
document.querySelector("button").addEventListener("click", () =>
    window.dispatchEvent(new CustomEvent("storyhoard:open", { detail: { anilistId: Number(anilistId), title } }))
)
</script>`

const row = (id, title, extra) => ({
    id,
    title,
    normalizedTitle: title.toLowerCase(),
    authors: [],
    status: "ongoing",
    sourceId: "older-site",
    sourceUrl: "https://older-site.example/series/one/chapter-1",
    mangaUrl: "https://older-site.example/series/one",
    addedAt: 1,
    updatedAt: 1,
    ...extra
})

// Writes rows behind the pages' backs, as a background write another page has not heard of yet.
const putRows = (page, rows) => page.evaluate(extensionDb, { put: { manga: rows } })

async function launch(library = []) {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width: 1280, height: 800 },
        args: [
            `--disable-extensions-except=${chromiumExtension}`,
            `--load-extension=${chromiumExtension}`,
            "--host-resolver-rules=MAP * ~NOTFOUND"
        ]
    })
    const held = []
    let release
    const released = new Promise(resolve => (release = resolve))
    await context.route(/^https?:\/\//, async route => {
        const request = route.request()
        const url = new URL(request.url())
        if (url.origin === "https://weeb.ltd" && url.pathname === "/open-test") {
            return route.fulfill({ status: 200, contentType: "text/html", body: SITE_PAGE })
        }
        // The names a source search starts from are looked up first, so holding that lookup holds the search.
        if (`${url.search}${request.postData() ?? ""}`.includes("555")) {
            held.push(url.host)
            await released
        }
        return route.fulfill({ status: 404, contentType: "application/json", body: "{}" }).catch(() => {})
    })
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const appUrl = `chrome-extension://${new URL(worker.url()).host}/app.html`
    const app = await context.newPage()
    await app.goto(appUrl, { waitUntil: "domcontentloaded" })
    await app.evaluate(() => chrome.runtime.sendMessage({ type: "library:list" }))
    await putRows(app, library)
    return { context, app, appUrl, held, release }
}

async function openFromSite(context, title) {
    const site = await context.newPage()
    await site.goto(`https://weeb.ltd/open-test?anilistId=555&title=${encodeURIComponent(title)}`)
    await expect(site.locator("html")).toHaveAttribute("data-storyhoard", /\d/)
    const opened = context.waitForEvent("page")
    await site.getByRole("button", { name: "Open in StoryHoard" }).click()
    return opened
}

const libraryOf = page =>
    page.evaluate(async () => (await chrome.runtime.sendMessage({ type: "library:list" })).data ?? [])

test("a new title's page opens while its source search is still waiting", async () => {
    const { context, appUrl, held, release } = await launch()
    try {
        const page = await openFromSite(context, "Slow Search Title")
        const title = page.getByRole("dialog", { name: "Slow Search Title" })
        await expect(title).toBeVisible()
        await expect.poll(() => held.length).toBeGreaterThan(0)
        await expect(page).toHaveURL(appUrl)
        expect(context.pages().filter(p => new URL(p.url()).host === "anilist.co")).toEqual([])
        expect(await libraryOf(page)).toMatchObject([{ id: "anilist:manga:555", readingStatus: "planning" }])

        release()
        await expect(title.getByRole("button", { name: "Find source" })).toBeVisible()
    } finally {
        release()
        await context.close()
    }
})

test("a click while the background is still busy opens the title once it is free", async () => {
    const { context, release } = await launch()
    try {
        const [worker] = context.serviceWorkers()
        const busy = worker.evaluate(() => {
            for (const end = Date.now() + 1500; Date.now() < end; );
        })
        const page = await openFromSite(context, "Early Click Title")
        await busy
        await expect(page.getByRole("dialog", { name: "Early Click Title" })).toBeVisible()
    } finally {
        release()
        await context.close()
    }
})

test("a title already in the library opens under its own id and stays as it was", async () => {
    const mine = row("older-site:manga:one", "Already Here Title", {
        lastReadChapterNumber: 12,
        readingStatus: "paused",
        readingStatusUpdatedAt: 5
    })
    const { context, held, release } = await launch([mine])
    try {
        const page = await openFromSite(context, "Already Here Title")
        await expect(page.getByRole("dialog", { name: "Already Here Title" })).toBeVisible()
        expect(await libraryOf(page)).toEqual([{ ...mine, anilistId: 555 }])
        expect(held).toEqual([])
    } finally {
        release()
        await context.close()
    }
})

test("a title with no row lands on a search for its name, or says it is not here", async () => {
    const { context, appUrl, release } = await launch([row("older-site:manga:86", "86")])
    try {
        const page = await openFromSite(context, "86")
        await expect(page.getByPlaceholder("Search for a title…")).toHaveValue("86")
        await expect(page).toHaveURL(appUrl)
        expect(await libraryOf(page)).toHaveLength(1)

        await page.goto(`${appUrl}?open=older-site%3Amanga%3Agone`)
        await expect(page.getByText("That title isn't in your library.")).toBeVisible()
        await expect(page).toHaveURL(appUrl)
    } finally {
        release()
        await context.close()
    }
})

test("a link is answered and cleared from the address when the library cannot be loaded", async () => {
    const { context, appUrl, release } = await launch()
    try {
        const page = await context.newPage()
        await page.addInitScript(() => {
            const send = chrome.runtime.sendMessage.bind(chrome.runtime)
            chrome.runtime.sendMessage = (message, ...rest) =>
                message?.type === "library:list"
                    ? Promise.resolve({ ok: false, error: { code: "REQUEST_FAILED", message: "no library" } })
                    : send(message, ...rest)
        })
        await page.goto(`${appUrl}?open=older-site%3Amanga%3Agone`)
        await expect(page.getByText("Your library could not be loaded")).toBeVisible()
        await expect(page).toHaveURL(appUrl)
    } finally {
        release()
        await context.close()
    }
})

test("a title whose source was found meanwhile is not removed from the list of titles without one", async () => {
    const opened = (n, title) =>
        row(`anilist:manga:${n}`, title, {
            anilistId: n,
            sourceId: "anilist.co",
            sourceUrl: `https://anilist.co/manga/${n}`,
            mangaUrl: undefined,
            manualTracking: true
        })
    const [found, removed] = [opened(1, "Found Meanwhile"), opened(2, "Still Without One")]
    const { context, app, appUrl, release } = await launch([found, removed])
    try {
        await app.goto(appUrl)
        await app.getByRole("button", { name: "Data", exact: true }).first().click()
        const removeAll = app.getByRole("button", { name: "Remove all 2" })
        await expect(removeAll).toBeVisible()

        await putRows(app, [row(found.id, found.title)])
        app.on("dialog", dialog => void dialog.accept())
        await removeAll.click()
        await expect(app.getByRole("button", { name: /^Remove all/ })).toHaveCount(0)
        expect(await libraryOf(app)).toMatchObject([{ id: found.id, sourceId: "older-site" }])
    } finally {
        release()
        await context.close()
    }
})
