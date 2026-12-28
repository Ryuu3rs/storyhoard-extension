import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { chromiumExtension } from "../../src/paths.js"
import { extensionDb } from "./extension-db.js"
import { makeInstall, send } from "./message-pages.js"

// What the app's screens and the popup show for an ordinary library: titles on a phone, covers, light theme
// colours, empty pages, and lists that stay right while they are open. The hosts are made up.

const HOST = "screens-demo.net"
const COVERS = "https://s4.anilist.co/file/"
const now = Date.now()
const row = (id, title, extra = {}) => ({
    id: `screensdemo:manga:${id}`,
    title,
    normalizedTitle: title.toLowerCase(),
    authors: [],
    status: "ongoing",
    sourceId: "screensdemo",
    sourceMangaId: id,
    sourceUrl: `https://${HOST}/series/${id}/chapter-3`,
    mangaUrl: `https://${HOST}/series/${id}`,
    addedAt: now - 86_400_000,
    updatedAt: now,
    ...extra
})
const behind = { lastReadChapterNumber: 3, latestChapterNumber: 10, latestChapterAt: now, lastReadAt: now }
const chapter = (id, number) => ({
    id: `screensdemo:chapter:${id}-${number}`,
    mangaId: `screensdemo:manga:${id}`,
    sourceId: "screensdemo",
    title: `Chapter ${number}`,
    url: `https://${HOST}/series/${id}/chapter-${number}`,
    sortKey: number
})
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="30"><rect width="20" height="30"/></svg>'

async function openApp({
    manga = [],
    chapters = [],
    width = 1280,
    height = 900,
    theme,
    answer,
    extension = chromiumExtension
} = {}) {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width, height },
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    })
    await context.route(/^https?:\/\//, route => {
        const url = new URL(route.request().url())
        const reply = answer?.(url)
        if (reply) return route.fulfill(reply)
        if (url.href.startsWith(COVERS) && !url.pathname.includes("dead")) {
            return route.fulfill({
                status: 200,
                contentType: "image/svg+xml",
                headers: { "access-control-allow-origin": "*" },
                body: SVG
            })
        }
        return route.fulfill({ status: 404, body: "" })
    })
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const origin = `chrome-extension://${new URL(worker.url()).host}`
    const page = await context.newPage()
    await page.goto(`${origin}/app.html`, { waitUntil: "domcontentloaded" })
    await page.waitForTimeout(1500)
    if (theme)
        await page.evaluate(patch => chrome.runtime.sendMessage({ type: "settings:update", settings: patch }), {
            theme
        })
    if (manga.length > 0) {
        await page.evaluate(extensionDb, { put: { manga, chapters } })
        await page.reload({ waitUntil: "domcontentloaded" })
    }
    const go = name =>
        page
            .getByRole("navigation", { name: "Main navigation" })
            .getByRole("button", { name: new RegExp(`^${name}`) })
            .click()
    const card = name => page.locator("article", { hasText: name })
    return { context, origin, page, go, card }
}

// Contrast of an element's text against what is painted behind it.
const contrast = locator =>
    locator.evaluate(el => {
        const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
        const behind = []
        for (let at = el; at; at = at.parentElement) behind.unshift(getComputedStyle(at).backgroundColor)
        const over = colours => {
            paint.fillStyle = "#fff"
            paint.fillRect(0, 0, 1, 1)
            for (const colour of colours) {
                paint.fillStyle = colour
                paint.fillRect(0, 0, 1, 1)
            }
            const [r, g, b] = [...paint.getImageData(0, 0, 1, 1).data].map(v => {
                const c = v / 255
                return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
            })
            return 0.2126 * r + 0.7152 * g + 0.0722 * b
        }
        const [a, b] = [over(behind), over([...behind, getComputedStyle(el).color])].sort((x, y) => y - x)
        return (a + 0.05) / (b + 0.05)
    })

test("on a phone the List view shows each title, with its buttons under it", async () => {
    const { context, page, go } = await openApp({ manga: [row("a", "Paper Lantern", behind)], width: 390, height: 800 })
    try {
        await go("Library")
        await page.getByRole("tab", { name: /^All\b/ }).click()
        await page.getByRole("button", { name: "List", exact: true }).click()
        const title = page.locator(".list-title")
        await expect(title).toHaveText(/Paper Lantern/)
        expect((await title.boundingBox()).width).toBeGreaterThan(60)
        const last = await page.locator(".list-actions button").last().boundingBox()
        expect(last.x + last.width).toBeLessThanOrEqual(390)
        expect(last.y).toBeGreaterThan((await title.boundingBox()).y + 10)
    } finally {
        await context.close()
    }
})

test("an adult cover is blurred, and a dead one is a letter, in Activity and the popup", async () => {
    const { context, origin, page, go } = await openApp({
        manga: [
            row("adult", "Adult Story", { ...behind, nsfw: true, coverUrl: `${COVERS}adult.svg` }),
            row("dead", "Dead Cover", { ...behind, coverUrl: `${COVERS}dead.svg` })
        ]
    })
    try {
        await go("Activity")
        for (const shelf of [".continue-card", ".update-group"]) {
            const adult = page.locator(shelf, { hasText: "Adult Story" }).locator("img")
            await expect(adult).toHaveCSS("filter", /blur/)
            const dead = page.locator(shelf, { hasText: "Dead Cover" })
            await expect(dead.locator(".cover-initial")).toHaveText("D")
            await expect(dead.locator("img")).toHaveCount(0)
        }
        const popup = await context.newPage()
        await popup.goto(`${origin}/popup.html`, { waitUntil: "domcontentloaded" })
        await expect(popup.locator(".row", { hasText: "Adult Story" }).locator("img")).toHaveCSS("filter", /blur/)
        await expect(popup.locator(".row", { hasText: "Dead Cover" }).locator("img")).toHaveCount(0)
    } finally {
        await context.close()
    }
})

test("a cover that failed shows again once its address changes", async () => {
    const dead = row("dead", "Dead Cover", { ...behind, coverUrl: `${COVERS}dead.svg` })
    const { context, page, go, card } = await openApp({ manga: [dead] })
    try {
        await go("Library")
        await expect(card("Dead Cover").locator(".cover-initial")).toBeVisible()
        await page.evaluate(extensionDb, { put: { manga: [{ ...dead, coverUrl: `${COVERS}fixed.svg` }] } })
        await page.evaluate(
            mangaId => chrome.runtime.sendMessage({ type: "library:rate", mangaId, rating: 3 }),
            dead.id
        )
        await expect(card("Dead Cover").locator("img")).toBeVisible()
    } finally {
        await context.close()
    }
})

test("dropped and held titles are not new chapters in Activity or the popup", async () => {
    const { context, origin, page, go } = await openApp({
        manga: [
            row("read", "Still Reading", behind),
            row("drop", "Dropped Saga", { ...behind, readingStatus: "dropped" }),
            row("hold", "Held Saga", { ...behind, onHold: true })
        ]
    })
    try {
        await go("Activity")
        await expect(page.locator(".update-group")).toHaveCount(1)
        await expect(page.locator(".update-group")).toContainText("Still Reading")
        const popup = await context.newPage()
        await popup.goto(`${origin}/popup.html`, { waitUntil: "domcontentloaded" })
        await expect(popup.getByText("1 with new chapters")).toBeVisible()
    } finally {
        await context.close()
    }
})

for (const theme of ["light", "dark"]) {
    test(`stars, badges, buttons and a hovered row read clearly in the ${theme} theme`, async () => {
        const { context, page, go, card } = await openApp({
            manga: [row("a", "Rated Story", { ...behind, rating: 2 })],
            theme
        })
        try {
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme)
            await go("Activity")
            const head = page.locator(".update-group-head").first()
            await head.hover()
            await page.waitForTimeout(300)
            expect(await contrast(head.locator(".update-title"))).toBeGreaterThan(4.5)
            expect(await contrast(page.locator(".update-group .badge-new").first())).toBeGreaterThan(4.5)

            await go("Library")
            const stars = card("Rated Story").locator(".poster-rating .star")
            expect(await contrast(stars.nth(1))).toBeGreaterThan(3)
            expect(await contrast(stars.nth(4))).toBeLessThan(2.5)
            await stars.nth(4).hover()
            await page.waitForTimeout(300)
            await expect(stars.nth(4)).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")

            await card("Rated Story").getByRole("button", { name: "Options" }).click()
            const dialog = page.getByRole("dialog", { name: "Rated Story" })
            for (const button of await dialog.locator(".btn-secondary:enabled").all()) {
                expect(await contrast(button)).toBeGreaterThan(4.5)
            }
        } finally {
            await context.close()
        }
    })
}

test("a tag opens every title with it, and an empty list says why it is empty", async () => {
    const { context, page, go, card } = await openApp({
        manga: [
            row("done", "Caught Up Story", { lastReadChapterNumber: 10, latestChapterNumber: 10, categories: ["cozy"] })
        ]
    })
    try {
        await go("Library")
        await page.getByRole("tab", { name: /^Updates\b/ }).click()
        await expect(card("Caught Up Story")).toHaveCount(0)
        await page.getByRole("tab", { name: /^All\b/ }).click()
        await card("Caught Up Story").getByRole("button", { name: "Options" }).click()
        await page.getByRole("tab", { name: /^Updates\b/, includeHidden: true }).evaluate(tab => tab.click())
        await page.getByRole("dialog", { name: "Caught Up Story" }).getByTitle('Filter library by "cozy"').click()
        await expect(card("Caught Up Story")).toBeVisible()

        await page.getByPlaceholder("Search your library").fill("nothing is called this")
        await expect(page.getByText("No titles match.")).toBeVisible()
        await expect(page.getByText("Your library is empty.")).toHaveCount(0)
    } finally {
        await context.close()
    }
})

test("a library with nothing in it says so", async () => {
    const { context, page, go } = await openApp()
    try {
        await page.evaluate(
            () =>
                new Promise((resolve, reject) => {
                    const open = indexedDB.open("all-mangas-reader")
                    open.onerror = () => reject(open.error)
                    open.onsuccess = () => {
                        const tx = open.result.transaction("manga", "readwrite")
                        tx.objectStore("manga").clear()
                        tx.oncomplete = () => resolve(open.result.close())
                    }
                })
        )
        await page.reload({ waitUntil: "domcontentloaded" })
        await go("Library")
        await page.getByRole("tab", { name: /^All\b/ }).click()
        await expect(page.getByText("Your library is empty.")).toBeVisible()
    } finally {
        await context.close()
    }
})

test("a title with no site says what to do, on its own page", async () => {
    const { context, page, go, card } = await openApp({
        manga: [
            row("none", "Homeless Story", { ...behind, sourceId: "", sourceUrl: "", mangaUrl: "", sourceMangaId: "" }),
            row("other", "Other Story", behind)
        ]
    })
    try {
        await go("Library")
        await card("Homeless Story").locator("button.poster").click()
        const homeless = page.getByRole("dialog", { name: "Homeless Story" })
        await expect(homeless).toBeVisible()
        await homeless.getByRole("button", { name: "Close" }).click()
        await card("Other Story").getByRole("button", { name: "Options" }).click()
        const other = page.getByRole("dialog", { name: "Other Story" })
        await expect(other).toBeVisible()
        await expect(other.getByRole("alert")).toHaveCount(0)
    } finally {
        await context.close()
    }
})

test("Plan to read takes a title off hold, and is not offered for a title already started", async () => {
    const { context, page, go, card } = await openApp({
        manga: [
            row("held", "Held Story", { onHold: true, latestChapterNumber: 10 }),
            row("read", "Started Story", behind)
        ]
    })
    try {
        await go("Library")
        await page.getByRole("tab", { name: /^All\b/ }).click()
        await card("Started Story").getByRole("button", { name: "Options" }).click()
        const started = page.getByRole("dialog", { name: "Started Story" })
        await expect(started.getByRole("button", { name: "Planning" })).toBeDisabled()
        await started.getByRole("button", { name: "Close" }).click()

        await page.getByRole("button", { name: "Library tools" }).click()
        await page.getByRole("menuitem", { name: "Select titles" }).click()
        await card("Held Story").click()
        await page.getByLabel("Set status for selected").selectOption("planning")
        await expect
            .poll(async () => {
                const { manga } = await page.evaluate(extensionDb, { read: ["manga"] })
                const held = manga.find(m => m.title === "Held Story")
                return [held.onHold ?? false, held.readingStatus]
            })
            .toEqual([false, "planning"])
    } finally {
        await context.close()
    }
})

// That site as one the reader added: a chapter read there is recorded only when StoryHoard has the site.
const SITE = {
    profileFormat: 2,
    id: HOST,
    name: "Screens Demo",
    engine: "generic",
    origin: `https://${HOST}`,
    domains: [HOST],
    languages: ["en"],
    capabilities: ["chapters", "manga"],
    numberingKind: "chapter",
    requestRateLimit: { requests: 50, intervalMs: 1000 },
    origins: [`https://${HOST}/*`],
    match: { manga: "^/series/([a-z0-9-]+)/?$", chapter: "^/series/([a-z0-9-]+)/chapter-([0-9.]+)/?$" },
    series: { urlTemplate: "/series/{slug}", titlePattern: "<h1>(?<title>[^<]+)</h1>" }
}

test("history, an open New chapters group and the heatmap follow a chapter read elsewhere", async () => {
    const install = makeInstall()
    install.editManifest(manifest => manifest.host_permissions.push(...SITE.origins))
    const title = { id: `${HOST}:manga:a`, sourceId: HOST }
    const { context, page, go } = await openApp({
        extension: install.extension,
        manga: [row("a", "Stored Name", { ...behind, latestChapterNumber: 5, displayTitle: "Shown Name", ...title })],
        chapters: [3, 4, 5].map(number => ({
            ...chapter("a", number),
            id: `${HOST}:chapter:a:${number}`,
            mangaId: title.id,
            sourceId: HOST
        }))
    })
    const read = number => send(page, { type: "chapter:track", url: chapter("a", number).url })
    const recorded = { ok: true, data: { supported: true } }
    try {
        const envelope = {
            format: "all-mangas-reader",
            version: 1,
            data: { archProfiles: [{ id: HOST, profile: SITE, importedAt: now, origin: "user" }] }
        }
        expect(await send(page, { type: "data:import", envelope })).toMatchObject({ ok: true })
        await go("Activity")
        const group = page.locator(".update-group")
        await group.locator(".update-group-head").click()
        await expect(group.locator(".update-chapter-row")).toHaveCount(2)
        expect(await read(4)).toMatchObject(recorded)
        await expect(group.locator(".update-chapter-row")).toHaveCount(1)

        await page.getByRole("button", { name: "History", exact: true }).click()
        await expect(page.locator("main")).toContainText("Shown Name")
        await expect(page.locator("main")).not.toContainText("ch 5")
        expect(await read(5)).toMatchObject(recorded)
        await expect(page.locator("main")).toContainText("ch 5")

        await go("Stats")
        await expect(page.locator(".hm-cell[title^='2 chapters']")).toHaveCount(1)
    } finally {
        await context.close()
        install.remove()
    }
})

test("a title opened right after typing in Discover stays open", async () => {
    const item = { anilistId: 901, workId: null, title: "Rail Story", altTitles: [], cover: null, mediaType: "manga" }
    const { context, page, go } = await openApp({
        answer: url => {
            if (url.hostname !== "weeb.ltd" || url.pathname !== "/api/public/discover") return undefined
            const rail = url.searchParams.get("rail")
            const items =
                rail === "trending" ? [{ ...item, genres: ["Action"], isAdult: false, metric: "1 reader" }] : []
            return {
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ rail, label: "Trending", note: null, genre: null, items })
            }
        }
    })
    try {
        await go("Discover")
        const rail = page.getByRole("button", { name: /Rail Story/ }).first()
        await expect(rail).toBeVisible()
        await page.getByLabel("Search for a title").pressSequentially("sto")
        await rail.evaluate(button => button.click())
        await page.waitForTimeout(900)
        await expect(page.getByRole("dialog").getByRole("heading", { name: "Rail Story" })).toBeVisible()
    } finally {
        await context.close()
    }
})

test("a long unbroken title and a source row fit a phone", async () => {
    const name = "Supercalifragilisticexpialidociousunbreakablewordtitlewithnospaces"
    const { context, page, go, card } = await openApp({ manga: [row("long", name, behind)], width: 390, height: 800 })
    try {
        await go("Library")
        await page.getByRole("tab", { name: /^All\b/ }).click()
        await card(name).getByRole("button", { name: "Options" }).click()
        const heading = page.getByRole("dialog", { name }).getByRole("heading", { name })
        expect(await heading.evaluate(h => h.scrollWidth - h.clientWidth)).toBeLessThanOrEqual(0)
        await page.getByRole("dialog", { name }).getByRole("button", { name: "Close" }).click()
        await go("Sources")
        const main = page.locator(".source-row .source-main").first()
        await expect(main).toBeVisible()
        expect((await main.boundingBox()).width).toBeGreaterThan(160)
    } finally {
        await context.close()
    }
})
