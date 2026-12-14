import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord } from "@amr/contracts"

vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    listChaptersForSource: vi.fn()
}))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal("fetch", vi.fn())

const { db } = await import("../../core/db/database")
const { libraryHandlers } = await import("./handlers")
const { listChaptersForSource } = await import("../sources/sources")
const { applyRemoteItem } = await import("../account-sync/account-handlers")
const { toSyncItem } = await import("../account-sync/account")

const ctx = { sender: {} as never }
const OLD = "https://old.example"
const NEW = "https://new.example"
const ID = "old:manga:moon"

const list = (site: "old" | "new", numbers: number[]): ChapterRecord[] =>
    numbers.map(n => ({
        id: `${site}:ch:${n}`,
        mangaId: ID,
        sourceId: site,
        title: `Chapter ${n}`,
        url: `${site === "old" ? OLD : NEW}/moon/ch-${n}`,
        sortKey: n
    }))
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1)

async function readOnOld(number: number) {
    await db.manga.put({
        id: ID,
        title: "Moon Garden",
        normalizedTitle: "moon garden",
        authors: [],
        status: "ongoing",
        addedAt: 1000,
        updatedAt: 2000,
        sourceId: "old",
        sourceMangaId: "moon",
        sourceUrl: `${OLD}/moon/ch-10`,
        mangaUrl: `${OLD}/moon`,
        latestChapterId: "old:ch:10",
        latestChapterNumber: 10,
        lastReadChapterId: `old:ch:${number}`,
        lastReadChapterNumber: number,
        lastReadChapterUrl: `${OLD}/moon/ch-${number}`,
        lastReadAt: 1500
    })
    await db.chapters.bulkPut(list("old", upTo(10)))
}

async function changeSource(numbers: number[]) {
    vi.mocked(listChaptersForSource).mockResolvedValue(list("new", numbers) as never)
    await libraryHandlers["library:switch"]!(
        {
            type: "library:switch",
            mangaId: ID,
            sourceId: "new",
            sourceMangaId: "moon-n",
            mangaUrl: `${NEW}/moon`
        } as never,
        ctx
    )
}

const resume = async () =>
    (
        (await libraryHandlers["chapter:resume"]!({ type: "chapter:resume", mangaId: ID } as never, ctx)) as {
            url?: string
        }
    ).url

beforeEach(async () => {
    fakeBrowser.reset()
    await Promise.all(db.tables.map(table => table.clear()))
})

describe("Resume after Change source", () => {
    it.each([
        { why: "the new site is behind what was read", read: 10, has: upTo(9), opens: 9 },
        { why: "the new site skips the chapter last read", read: 10, has: [8, 9, 11], opens: 11 },
        { why: "the new site has the chapter last read", read: 10, has: upTo(10), opens: 10 },
        { why: "the new site starts above what was read", read: 3, has: [20, 21], opens: 20 }
    ])("opens the new site when $why", async ({ read, has, opens }) => {
        await readOnOld(read)
        await changeSource(has)
        expect(await resume()).toBe(`${NEW}/moon/ch-${opens}`)
    })

    it("still opens the new site once the account sends the old site's link for a further chapter", async () => {
        await readOnOld(5)
        await changeSource(upTo(9))
        const row = (await db.manga.get(ID))!
        await applyRemoteItem({
            ...toSyncItem(row),
            lastReadChapterNumber: 12,
            lastReadChapterUrl: `${OLD}/moon/ch-12`,
            lastReadAt: Date.now() - 1000,
            clientUpdatedAt: Date.now() + 1000
        })
        expect((await db.manga.get(ID))!.lastReadChapterNumber).toBe(12)
        expect(await resume()).toBe(`${NEW}/moon/ch-9`)
    })

    it("opens the link of another site when this device knows no chapter of its own", async () => {
        await readOnOld(5)
        await db.chapters.clear()
        await db.manga.update(ID, { sourceId: "new", mangaUrl: `${NEW}/moon`, lastReadChapterId: undefined } as never)
        expect(await resume()).toBe(`${OLD}/moon/ch-5`)
    })
})
