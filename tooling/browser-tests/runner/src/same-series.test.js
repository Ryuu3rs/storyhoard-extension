import { expect, test } from "@playwright/test"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { artifactsDirectory } from "../../src/paths.js"
import { extensionDb } from "./extension-db.js"
import { HOST, SITE_ID, openLibrary, pasteChapter } from "./fixtures/synced-site.js"

// A title was saved without the number its site puts behind the name. A pasted chapter names the number, so the series
// is in the library twice, and the Library asks whether the two are one. The host is made up.

const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

const pageOf = slug => `https://${HOST}/manga/${slug}`
const NUMBERED = `${SITE_ID}:manga:demo-series_142`
const PLAIN = {
    id: `${SITE_ID}:manga:demo-series`,
    title: "Demo Series",
    normalizedTitle: "demo series",
    authors: [],
    status: "ongoing",
    sourceId: SITE_ID,
    sourceMangaId: "demo-series",
    mangaUrl: pageOf("demo-series"),
    sourceUrl: pageOf("demo-series"),
    lastReadChapterNumber: 30,
    lastReadAt: 1000,
    rating: 4,
    categories: ["Sea"],
    addedAt: 1,
    updatedAt: 1
}
const link = {
    mangaId: PLAIN.id,
    sourceId: SITE_ID,
    sourceMangaId: "demo-series",
    url: PLAIN.mangaUrl,
    addedAt: 1,
    updatedAt: 1
}
const seriesPage = '<html><head><meta property="og:title" content="Demo Series"></head><body></body></html>'

async function withBothTitles(body) {
    const { app, close } = await openLibrary({ rows: { manga: [PLAIN], sourceLinks: [link] }, seriesPage })
    try {
        await app.setViewportSize({ width: 1280, height: 800 })
        await pasteChapter(app, `https://${HOST}/chapter/demo-series_142/chapter-5`)
        const titles = async () => (await app.evaluate(extensionDb, { read: ["manga"] })).manga
        await body({ app, titles, question: app.getByRole("region", { name: "Same series" }) })
    } finally {
        await close()
    }
}

test("yes makes the two one title at the numbered address", async () => {
    await withBothTitles(async ({ app, titles, question }) => {
        await expect(question).toContainText("Is this the same series?")
        await expect(question).toContainText("Read to chapter 30: /manga/demo-series")
        await expect(question).toContainText("Read to chapter 5: /manga/demo-series_142")
        expect((await titles()).map(row => row.id).sort()).toEqual([PLAIN.id, NUMBERED])
        await question.scrollIntoViewIfNeeded()
        await app.screenshot({ path: path.join(SHOTS, "same-series.png") })

        await question.getByRole("button", { name: "Yes, make it one title" }).press("Enter")
        await expect(question.getByRole("status")).toHaveText("Demo Series is one title now.")
        await expect(question).toBeFocused()
        const rows = await titles()
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({
            id: NUMBERED,
            sourceMangaId: "demo-series_142",
            lastReadChapterNumber: 30,
            rating: 4,
            categories: ["Sea"]
        })
        expect(new URL(rows[0].mangaUrl).pathname).toMatch(/^\/manga\/demo-series_142\/?$/)
    })
})

test("on a phone the question fits, and after a no it is not asked again", async () => {
    await withBothTitles(async ({ app, titles, question }) => {
        await expect(question).toContainText("Is this the same series?")
        const before = await titles()
        await app.setViewportSize({ width: 375, height: 740 })
        await question.scrollIntoViewIfNeeded()
        for (const name of ["Yes, make it one title", "No, keep both"]) {
            const box = await question.getByRole("button", { name }).boundingBox()
            expect(box.x).toBeGreaterThanOrEqual(0)
            expect(box.x + box.width).toBeLessThanOrEqual(375)
        }
        expect(await question.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
        await app.screenshot({ path: path.join(SHOTS, "same-series-phone.png") })

        await question.getByRole("button", { name: "No, keep both" }).click()
        await expect(question.getByRole("status")).toContainText("Both titles stay.")
        await app.setViewportSize({ width: 1280, height: 800 })
        await app.reload()
        await app
            .getByRole("navigation")
            .getByRole("button", { name: /^Library/ })
            .first()
            .click()
        await app.getByRole("tab", { name: /^All\b/ }).click()
        await expect(app.locator("article", { hasText: "Demo Series" })).toHaveCount(2)
        await expect(question).toHaveCount(0)
        expect((await titles()).map(row => [row.id, row.lastReadChapterNumber])).toEqual(
            before.map(row => [row.id, row.lastReadChapterNumber])
        )
    })
})
