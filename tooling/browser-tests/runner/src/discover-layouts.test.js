import { expect, test } from "@playwright/test"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { chromium } from "./chromium.js"
import { artifactsDirectory, chromiumExtension } from "../../src/paths.js"

// The four Discover layouts over one list of picks. Answering a card takes only that card away, and what was
// answered is found again in the Library.

const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64"
)
const NAMES =
    "Iron Garden,Glass Harbour,Salt Road,Paper Moon Army,Quiet Thunder,Red Lantern Inn,Last Cartographer,Winter Orchard,Clockwork Saint,Hollow Crown,Blue Hour Diner,Stone Choir,Silver Tide,Ember Court,Night Ferry,Velvet Storm,Lost Signal,Moth and Flame,Ninth Bell,Sable Coast,Amber Road,Thorn Prince,Sky Miners,Ash Village,River Oath,Cold Lighthouse,Dust Parade,Tin Soldier Blues,Marble Fox,Green Static".split(
        ","
    )
const cover = i => `https://s4.anilist.co/file/cover-${i}.png`
const railItem = (i, metric) => ({
    anilistId: 100 + i,
    workId: null,
    title: NAMES[i],
    altTitles: [],
    cover: cover(i),
    mediaType: "manga",
    genres: i % 2 ? ["Action", "Fantasy"] : ["Drama"],
    isAdult: false,
    metric
})
const RAILS = {
    trending: Array.from({ length: 12 }, (_, i) => railItem(i, `${240 - i * 9}K follows`)),
    staff: [3, 12, 13, 14].map(i => railItem(i, "★ 88 on AniList"))
}
const picks = Array.from({ length: 28 }, (_, at) => {
    const i = at + 2
    return {
        anilistId: 100 + i,
        title: NAMES[i],
        coverUrl: cover(i),
        genres: i % 2 ? ["Action", "Fantasy"] : ["Drama"],
        frequency: 2,
        overlapScore: 0.5,
        community: i % 7 === 0,
        score: 12 - at / 3,
        averageScore: 78 + (i % 14),
        popularity: 1000 * i,
        reasons: i % 3 === 0 ? ["Own Two"] : ["Own One"]
    }
})
const library = Array.from({ length: 6 }, (_, i) => ({
    id: `e2e:manga:${i}`,
    title: `Own ${["One", "Two", "Three", "Four", "Five", "Six"][i]}`,
    normalizedTitle: `own ${i}`,
    authors: [],
    genres: ["Action", "Fantasy"],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1,
    sourceId: "e2e",
    sourceUrl: `https://example.com/e2e-${i}`,
    coverUrl: cover(20 + i)
}))

async function openDiscover(viewport) {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport,
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    await context.route("https://weeb.ltd/**", route => {
        const url = new URL(route.request().url())
        const rail = url.searchParams.get("rail")
        return url.pathname === "/api/public/discover"
            ? route.fulfill({ json: { rail, label: rail, note: null, items: RAILS[rail] ?? [] } })
            : route.fulfill({ status: 404, json: {} })
    })
    await context.route("https://s4.anilist.co/**", route => route.fulfill({ contentType: "image/png", body: PNG }))
    await context.route("https://graphql.anilist.co/**", route => route.fulfill({ json: { data: null } }))
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const page = await context.newPage()
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, { waitUntil: "domcontentloaded" })
    const imported = await page.evaluate(
        async manga =>
            chrome.runtime.sendMessage({
                type: "data:import",
                envelope: { format: "all-mangas-reader", version: 1, data: { manga } }
            }),
        library
    )
    expect(imported?.ok).toBe(true)
    await page.evaluate(
        suggestions => chrome.storage.local.set({ suggestions: { updatedAt: Date.now(), suggestions } }),
        picks
    )
    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.locator(".pick-layout")).toBeVisible()
    return { context, page }
}

const layoutButton = (page, name) => page.getByRole("group", { name: "Discover layout" }).getByRole("button", { name })
const titles = scope => scope.locator(".pick-title").allTextContents()

test("every layout shows each pick once, and the chosen one is kept", async () => {
    const { context, page } = await openDiscover({ width: 1440, height: 1000 })
    try {
        for (const [name, id] of [
            ["Top picks", "picks"],
            ["Spotlight", "spotlight"],
            ["Mixer", "mixer"],
            ["From your shelf", "shelf"]
        ]) {
            await layoutButton(page, name).click()
            const layout = page.locator(`.pick-layout[data-layout="${id}"]`)
            await expect(layout.locator(".pick").first()).toBeVisible()
            const shown = await titles(layout)
            expect(shown.length).toBeGreaterThan(15)
            expect(new Set(shown).size).toBe(shown.length)
            await page.screenshot({ path: path.join(SHOTS, `discover-layout-${id}.png`), fullPage: true })
        }
        await page.reload({ waitUntil: "domcontentloaded" })
        await expect(page.locator('.pick-layout[data-layout="shelf"]')).toBeVisible()
    } finally {
        await context.close()
    }
})

test("answering cards one after another leaves every other card in its place", async () => {
    const { context, page } = await openDiscover({ width: 1440, height: 1000 })
    try {
        const layout = page.locator(".pick-layout")
        const before = await titles(layout.locator(".pick-row").nth(1))
        const answered = [before[0], before[2]]
        for (const title of answered) {
            await page.getByRole("button", { name: `Already read ${title}` }).click()
            await expect(page.getByRole("button", { name: `Already read ${title}` })).toHaveCount(0)
        }
        await page.getByRole("button", { name: `Not interested in ${before[1]}` }).click()
        await expect(page.getByRole("button", { name: `Not interested in ${before[1]}` })).toHaveCount(0)
        // Past the moment the background works the picks out again.
        await page.waitForTimeout(5500)
        expect(await titles(layout.locator(".pick-row").nth(1))).toEqual(before.slice(3))

        await page.locator("nav button", { hasText: "Library" }).first().click()
        await page.locator(".lib-more > button").click()
        await page.getByRole("menuitemradio", { name: /^Already read/ }).click()
        for (const title of answered) await expect(page.locator("article", { hasText: title })).toBeVisible()
        await page.locator(".lib-more > button").click()
        await page.getByRole("menuitemradio", { name: /^Not interested/ }).click()
        await expect(page.locator("[data-not-interested] .pick-title")).toHaveText([before[1]])
        await page.screenshot({ path: path.join(SHOTS, "library-not-interested.png") })
        await page.getByRole("button", { name: `Show ${before[1]} again` }).click()
        await expect(page.locator("[data-not-interested] .pick")).toHaveCount(0)
        await page.locator("nav button", { hasText: "Discover" }).first().click()
        await expect(page.getByRole("button", { name: `Not interested in ${before[1]}` })).toBeVisible()
    } finally {
        await context.close()
    }
})

test("a double click in Spotlight answers one title, not the next one too", async () => {
    const { context, page } = await openDiscover({ width: 1440, height: 1000 })
    try {
        await layoutButton(page, "Spotlight").click()
        const best = page.locator(".spot-best h2")
        const second = await page.locator(".spot-next .pick-title").first().textContent()
        await page.locator(".spot-best").getByRole("button", { name: "Not interested" }).dblclick({ delay: 40 })
        await page.waitForTimeout(800)
        await expect(best).toHaveText(second)
    } finally {
        await context.close()
    }
})

test("a double click on a card answers that one only, and quick clicks on two cards answer both", async () => {
    const { context, page } = await openDiscover({ width: 1440, height: 1000 })
    try {
        const row = page.locator(".pick-row").first()
        const before = await titles(row)
        const hidden = () =>
            page.evaluate(async () =>
                (await chrome.runtime.sendMessage({ type: "suggestions:hidden" })).data.map(entry => entry.title)
            )
        const spot = await row.locator('[data-answer="hide"]').first().boundingBox()
        await page.mouse.dblclick(spot.x + 16, spot.y + 16, { delay: 100 })
        await page.waitForTimeout(800)
        expect(await hidden()).toEqual([before[0]])

        const [first, second] = [0, 2].map(at =>
            page.getByRole("button", { name: `Not interested in ${before[1 + at]}` })
        )
        const spots = [await second.boundingBox(), await first.boundingBox()]
        for (const { x, y } of spots) await page.mouse.click(x + 16, y + 16)
        await expect.poll(hidden).toEqual([before[1], before[3], before[0]])
    } finally {
        await context.close()
    }
})

test("the keyboard goes on with the next card after an answer, and Back returns to the card that was opened", async () => {
    const { context, page } = await openDiscover({ width: 1440, height: 1000 })
    try {
        await layoutButton(page, "Mixer").click()
        await page.getByRole("slider", { name: "From trending to my taste" }).fill("100")
        await page.getByRole("button", { name: "Show more" }).click()
        const all = await titles(page.locator(".pick-layout"))
        expect(all.length).toBeGreaterThan(21)
        await page.getByRole("button", { name: `Not interested in ${all[0]}` }).focus()
        await page.keyboard.press("Enter")
        await expect(page.getByRole("button", { name: `Not interested in ${all[1]}` })).toBeFocused()

        const last = page.locator(".pick-layout .pick-open").last()
        const name = await last.locator(".pick-title").textContent()
        await last.click()
        await expect(page.locator(".title-hero-name")).toHaveText(name)
        await page.getByRole("button", { name: "← Discover" }).click()
        await expect(page.getByRole("slider", { name: "From trending to my taste" })).toHaveValue("100")
        await expect(page.locator(".pick-open:focus .pick-title")).toHaveText(name)
    } finally {
        await context.close()
    }
})

test("the mixer goes from trending to taste and narrows by genre", async () => {
    const { context, page } = await openDiscover({ width: 1440, height: 1000 })
    try {
        await layoutButton(page, "Mixer").click()
        const layout = page.locator('.pick-layout[data-layout="mixer"]')
        const slider = page.getByRole("slider", { name: "From trending to my taste" })
        await slider.fill("0")
        await expect(layout.locator(".pick-title").first()).toHaveText(NAMES[0])
        await slider.fill("100")
        await expect(layout.locator(".pick-title").first()).not.toHaveText(NAMES[0])
        await layout.getByRole("button", { name: "Drama" }).click()
        await expect(layout.locator(".pick-title", { hasText: NAMES[3] })).toHaveCount(0)
    } finally {
        await context.close()
    }
})

test("no layout is wider than a phone", async () => {
    const { context, page } = await openDiscover({ width: 390, height: 844 })
    try {
        for (const name of ["Top picks", "Spotlight", "Mixer", "From your shelf"]) {
            await layoutButton(page, name).click()
            await expect(page.locator(".pick-layout .pick").first()).toBeVisible()
            const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
            expect(wide, name).toBeLessThanOrEqual(0)
            await page.screenshot({ path: path.join(SHOTS, `discover-phone-${name.split(" ")[0]}.png`) })
        }
    } finally {
        await context.close()
    }
})
