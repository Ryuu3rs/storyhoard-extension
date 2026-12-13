import "fake-indexeddb/auto"
import { draftProfileFromChapterPage, parseProfile } from "@amr/source-engine"
import { sourceRegistry } from "@amr/sources"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"

vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
const settings = vi.hoisted(() => ({ language: "en", autoAdd: true, markReadOnVisit: true }))
vi.mock("../../settings", () => ({ getSettings: async () => settings }))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))
vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
vi.stubGlobal("browser", {
    action: {
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
        setBadgeText: vi.fn().mockResolvedValue(undefined)
    },
    storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined) } }
})

const { db } = await import("../../core/db/database")
const { readerHandlers } = await import("./handlers")
const { captureChapter } = await import("./capture")
const { registerProfile } = await import("../sources/arch-sources")
const { libraryHandlers } = await import("../library/handlers")

const ctx: HandlerContext = { sender: {} as HandlerContext["sender"] }
const OLD = "https://old-site.example"
const NEW = "https://new-site.example"
// Added on the old site, then moved with Change source: the id stays, everything else names the new site.
const ID = "old-site.example:manga:demo-title"
const oldChapter = (n: number) => `${OLD}/manga/demo-title/chapter-${n}`
const newChapter = (n: number) => `${NEW}/manga/demo-novel/chapter-${n}`

function register(origin: string, slug: string) {
    const parsed = parseProfile(
        draftProfileFromChapterPage({
            url: `${origin}/manga/${slug}/chapter-4`,
            ogTitle: "Demo Title Chapter 4 | Example Reader",
            ogSiteName: "Example Reader",
            links: [
                { href: `/manga/${slug}/chapter-3`, text: "Prev" },
                { href: `/manga/${slug}/chapter-5`, text: "Next" }
            ],
            images: []
        })?.profile
    )
    if (!parsed.ok) throw new Error("fixture profile must parse")
    expect(registerProfile(parsed.profile)).toBe(true)
}

const source = async () => {
    const row = await db.manga.get(ID)
    const link = await db.sourceLinks.get(ID)
    return {
        row: [row?.sourceId, row?.sourceMangaId, row?.mangaUrl],
        link: [link?.sourceId, link?.sourceMangaId, link?.url]
    }
}
const ON_NEW = {
    row: ["new-site.example", "demo-novel", `${NEW}/manga/demo-novel`],
    link: ["new-site.example", "demo-novel", `${NEW}/manga/demo-novel`]
}

beforeEach(async () => {
    settings.autoAdd = true
    for (const id of ["old-site.example", "new-site.example"]) sourceRegistry.unregister(id)
    await Promise.all(db.tables.map(table => table.clear()))
    register(OLD, "demo-title")
    register(NEW, "demo-novel")
    await db.manga.put({
        id: ID,
        title: "Demo Title",
        normalizedTitle: "demo title",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: "new-site.example",
        sourceMangaId: "demo-novel",
        mangaUrl: `${NEW}/manga/demo-novel`,
        sourceUrl: newChapter(10),
        latestChapterNumber: 10,
        latestChapterId: "new-site.example:chapter:demo-novel:10",
        lastReadChapterNumber: 8
    })
    await db.sourceLinks.put({
        mangaId: ID,
        sourceId: "new-site.example",
        sourceMangaId: "demo-novel",
        url: `${NEW}/manga/demo-novel`,
        title: "Demo Title",
        addedAt: 1,
        updatedAt: 1
    })
    for (const n of [8, 9, 10]) {
        await db.chapters.put({
            id: `new-site.example:chapter:demo-novel:${n}`,
            mangaId: ID,
            sourceId: "new-site.example",
            title: `Chapter ${n}`,
            url: newChapter(n),
            sortKey: n
        })
    }
    expect(await source()).toEqual(ON_NEW)
})

describe("a title moved to another site, opened once more on its old site", () => {
    it("Mark read in the old site's panel leaves the title's source whole", async () => {
        await readerHandlers["chapter:track"]!({ type: "chapter:track", url: oldChapter(9) } as never, ctx)
        expect((await db.manga.get(ID))?.lastReadChapterNumber).toBe(9)
        expect(await source()).toEqual(ON_NEW)
    })

    it("a visit with auto-add off leaves the title's source whole", async () => {
        settings.autoAdd = false
        await captureChapter(oldChapter(9))
        expect((await db.manga.get(ID))?.lastReadChapterNumber).toBe(9)
        expect(await source()).toEqual(ON_NEW)
    })

    it("a visit with auto-add on keeps the source the reader chose", async () => {
        await captureChapter(oldChapter(9))
        expect((await db.manga.get(ID))?.lastReadChapterNumber).toBe(9)
        expect(await source()).toEqual(ON_NEW)
    })

    it("the list the old site's page shows is not filed under the title on its new site", async () => {
        await readerHandlers["work:record-chapter-list"]!(
            {
                type: "work:record-chapter-list",
                url: oldChapter(9),
                items: [9, 10, 11, 12, 13].map(n => ({ url: oldChapter(n), text: `Chapter ${n}` }))
            } as never,
            ctx
        )
        const row = await db.manga.get(ID)
        expect({ latest: row?.latestChapterNumber, url: row?.sourceUrl }).toEqual({ latest: 10, url: newChapter(10) })
    })

    const VISITS = {
        "Mark read in the panel": () =>
            readerHandlers["chapter:track"]!({ type: "chapter:track", url: oldChapter(11) } as never, ctx),
        "a visit with auto-add on": () => captureChapter(oldChapter(11)),
        "a visit with auto-add off": () => {
            settings.autoAdd = false
            return captureChapter(oldChapter(11))
        }
    }
    it.each(Object.keys(VISITS) as (keyof typeof VISITS)[])(
        "a chapter only the old site has counts as read and changes nothing else (%s)",
        async how => {
            const before = await db.manga.get(ID)
            await VISITS[how]()
            const after = await db.manga.get(ID)
            expect(after?.lastReadChapterNumber).toBe(11)
            expect(await source()).toEqual(ON_NEW)
            for (const field of ["title", "coverUrl", "sourceUrl", "latestChapterNumber", "latestChapterId"] as const) {
                expect(after?.[field], field).toEqual(before?.[field])
            }
            expect(await db.manga.count()).toBe(1)
            const resumed = (await libraryHandlers["chapter:resume"]!(
                { type: "chapter:resume", mangaId: ID } as never,
                ctx
            )) as { url?: string }
            expect(resumed.url).toBe(newChapter(10))
        }
    )

    it("a title dismissed from the broken list still comes back to its own site on a visit", async () => {
        await db.manga.update(ID, {
            sourceId: "manual",
            manualTracking: true,
            sourceMangaId: "demo-title",
            mangaUrl: `${OLD}/manga/demo-title`,
            sourceUrl: oldChapter(10)
        })
        await captureChapter(oldChapter(11))
        expect((await source()).row).toEqual(["old-site.example", "demo-title", `${OLD}/manga/demo-title`])
    })
})
