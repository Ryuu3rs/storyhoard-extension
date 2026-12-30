import { afterEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "./core/db/database"
import { opened, openApp, titleRow, wait } from "./test-support/mounted-app"

// A series saved without the number its site puts behind the name, and the same series added by a chapter of it. The
// Library asks whether they are one, and joins them only then.
afterEach(() => void vi.useRealTimers())

const at = (slug: string) => `https://reader.example/manga/${slug}`
const copy = (slug: string, more: Partial<LibraryManga> = {}) =>
    titleRow(slug, {
        title: "Quiet Harbor",
        normalizedTitle: "quiet harbor",
        sourceMangaId: slug,
        mangaUrl: at(slug),
        ...more
    })
const PLAIN = copy("quiet-harbor", {
    lastReadChapterNumber: 30,
    lastReadAt: 900,
    rating: 4,
    categories: ["Sea"],
    notes: "from before"
})
const NUMBERED = copy("quiet-harbor_142", {
    lastReadChapterNumber: 5,
    lastReadAt: 500,
    readingStatus: "paused",
    readingStatusUpdatedAt: 600,
    categories: ["Boats"]
})
const link = ({ id, sourceId, sourceMangaId, mangaUrl }: LibraryManga) => ({
    mangaId: id,
    sourceId,
    sourceMangaId: sourceMangaId!,
    url: mangaUrl!,
    addedAt: 1,
    updatedAt: 1
})
const chapter = ({ id, sourceId, mangaUrl }: LibraryManga, n: number) => ({
    id: `${id}:${n}`,
    mangaId: id,
    sourceId,
    title: `Chapter ${n}`,
    url: `${mangaUrl}/chapter-${n}`,
    sortKey: n
})

const QUESTION = "Is this the same series?"
const YES = "Yes, make it one title"
const NO = "No, keep both"

async function open(rows = [PLAIN, NUMBERED]) {
    const page = await openApp({ rows })
    const section = () => page.target.querySelector("[data-same-series]")
    return {
        ...page,
        section,
        asks: () => section()?.textContent?.includes(QUESTION) ?? false,
        says: () => section()?.querySelector('[role="status"]')?.textContent?.trim(),
        answer: async (name: string) => {
            await page.click(name, "[data-same-series]")
            await wait(1000)
        },
        kept: async () => (await browser.storage.local.get("seriesKeptApart"))["seriesKeptApart"],
        ids: async () => (await page.db.manga.toArray()).map(row => row.id).sort()
    }
}

describe("the question about two titles that can be one series", () => {
    it("shows both and changes nothing by itself", async () => {
        const page = await open()
        const text = page.section()?.textContent?.replace(/\s+/g, " ")
        expect(text).toContain("Quiet Harbor is in your library twice")
        expect(text).toContain("Read to chapter 30: /manga/quiet-harbor ")
        expect(text).toContain("Read to chapter 5: /manga/quiet-harbor_142")
        await page.click("/manga/quiet-harbor_142", "[data-same-series]")
        expect(opened).toEqual([at("quiet-harbor_142")])
        expect(await page.ids()).toEqual([PLAIN.id, NUMBERED.id])
        expect(page.sent.some(({ type }) => type === "library:merge")).toBe(false)
    })

    it("is not there without such a pair, nor is the pair among the duplicates", async () => {
        const without = await open([PLAIN, copy("quiet-harbor-2", { title: "Quiet Harbor 2" })])
        expect(without.section()).toBeNull()
        const page = await open()
        await page.click("Library tools").catch(() => undefined)
        expect(page.text()).not.toContain("Duplicates (")
    })

    it("yes joins them at the numbered address and keeps what both had", async () => {
        const page = await open()
        await page.db.sourceLinks.bulkPut([link(PLAIN), link(NUMBERED)])
        await page.db.chapters.bulkPut([chapter(PLAIN, 5), chapter(PLAIN, 30), chapter(NUMBERED, 5)])
        await page.db.historyEvents.bulkAdd(
            [chapter(PLAIN, 5), chapter(PLAIN, 30)].map(({ id, mangaId }) => ({
                mangaId,
                chapterId: id,
                type: "completed" as const,
                occurredAt: 800
            }))
        )
        await page.answer(YES)

        expect(await page.ids()).toEqual([NUMBERED.id])
        expect(await page.stored(NUMBERED.id)).toMatchObject({
            sourceMangaId: "quiet-harbor_142",
            mangaUrl: at("quiet-harbor_142"),
            lastReadChapterNumber: 30,
            readingStatus: "paused",
            rating: 4,
            notes: "from before",
            categories: ["Boats", "Sea"],
            formerIds: [PLAIN.id]
        })
        expect(await page.db.sourceLinks.toArray()).toMatchObject([
            { mangaId: NUMBERED.id, sourceMangaId: "quiet-harbor_142", url: at("quiet-harbor_142") }
        ])
        const chapters = await page.db.chapters.toArray()
        expect(chapters.map(({ mangaId, sortKey }) => [mangaId, sortKey]).sort()).toEqual([
            [NUMBERED.id, 30],
            [NUMBERED.id, 5]
        ])
        expect((await page.db.historyEvents.toArray()).map(event => event.chapterId).sort()).toEqual(
            chapters.map(({ id }) => id).sort()
        )
        expect((await page.db.backups.toArray()).map(backup => backup.reason)).toEqual(["pre-merge"])
        expect(page.asks()).toBe(false)
        expect(page.says()).toBe("Quiet Harbor is one title now.")
        expect(await page.kept()).toBeUndefined()
    })

    it("no leaves both as they are and is kept", async () => {
        const page = await open()
        await page.answer(NO)
        expect(page.asks()).toBe(false)
        expect(page.says()).toBe("Both titles stay. You will not be asked about them again on this device.")
        expect(await page.db.manga.toArray()).toEqual([PLAIN, NUMBERED])
        expect(await page.kept()).toEqual(["reader.example/manga/quiet-harbor_142"])
        expect(page.sent.some(({ type }) => type === "library:merge")).toBe(false)

        await page.goTo("Settings")
        await page.goTo("Library")
        expect(page.section()).toBeNull()
    })

    it("no is about that pair alone", async () => {
        const page = await open([PLAIN, NUMBERED, copy("quiet-harbor_9")])
        const about = () => /quiet-harbor_\d+/.exec(page.section()?.textContent ?? "")?.[0]
        const first = about()
        await page.answer(NO)
        expect(page.asks()).toBe(true)
        expect([first, about()].sort()).toEqual(["quiet-harbor_142", "quiet-harbor_9"])
        await page.answer(YES)
        expect(await page.ids()).toEqual([NUMBERED.id, copy("quiet-harbor_9").id].sort())
        expect(page.asks()).toBe(false)
    })

    it("two answers at once give one joined title", async () => {
        const page = await open()
        await Promise.all([page.answer(YES), page.answer(YES).catch(() => undefined)])
        expect(await page.ids()).toEqual([NUMBERED.id])
        expect(await page.stored(NUMBERED.id)).toMatchObject({ lastReadChapterNumber: 30 })
    })

    it.each([
        ["the plain one", PLAIN.id, NUMBERED.id],
        ["the numbered one", NUMBERED.id, PLAIN.id]
    ])("a yes after %s was removed elsewhere loses nothing of the other", async (_, gone, left) => {
        const page = await open()
        const before = await page.stored(left)
        // Straight in the store, so the page has not heard of it.
        await page.db.manga.delete(gone)
        await page.answer(YES)
        expect(await page.ids()).toEqual([left])
        expect(await page.stored(left)).toMatchObject({ ...before })
        expect(page.section()?.querySelector('[role="alert"]') === null).toBe(left === NUMBERED.id)
    })

    it("goes when one of the two is removed", async () => {
        const page = await open()
        const { removeManga } = await import("./core/repositories/library")
        await removeManga(PLAIN.id)
        await wait(1500)
        expect(page.section()).toBeNull()
    })
})
