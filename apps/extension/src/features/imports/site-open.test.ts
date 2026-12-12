import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { ChapterRecord } from "@amr/contracts"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import type { LibraryManga } from "../../core/db/database"

const { resolveSource, listChaptersForSource } = vi.hoisted(() => ({
    resolveSource: vi.fn(),
    listChaptersForSource: vi.fn()
}))
vi.mock("../titles/source-resolver", () => ({ resolveSource }))
vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    listChaptersForSource
}))

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
vi.stubGlobal("fetch", () => Promise.reject(new Error("no network in tests")))

const { db } = await import("../../core/db/database")
const { importHandlers } = await import("./handlers")
const { libraryHandlers } = await import("../library/handlers")
const { getTombstones } = await import("../account-sync/account")
const { _resetProtectedStoreForTests, setProtected } = await import("../../core/protected-store")

const ctx = { sender: {} as never }
const ID = "anilist:manga:555"
const TITLE = "The Long Distinct Title"
const best = { sourceId: "other", sourceMangaId: "o-1", url: "https://other.example/manga/o-1" }
const found = { matched: true, confidence: "high", best, candidates: [best] }
const nothing = { matched: false, confidence: "none", candidates: [] }

const chapters = (mangaId: string): ChapterRecord[] =>
    [1, 2, 3].map(n => ({
        id: `other:chapter:${n}`,
        mangaId,
        sourceId: "other",
        title: `Ch. ${n}`,
        url: `https://other.example/manga/o-1/${n}`,
        sortKey: n
    }))

function row(over: Partial<LibraryManga> & { id: string }): LibraryManga {
    return {
        title: TITLE,
        normalizedTitle: TITLE.toLowerCase(),
        authors: [],
        status: "ongoing",
        sourceId: "demo",
        sourceMangaId: "d-1",
        sourceUrl: "https://demo.example/manga/d-1",
        mangaUrl: "https://demo.example/manga/d-1",
        addedAt: 1,
        updatedAt: 1,
        ...over
    }
}

const open = (anilistId = 555, title = TITLE) =>
    importHandlers["site:open"]!({ type: "site:open", anilistId, title }, ctx) as Promise<{
        added: boolean
        resolved: boolean
    }>

let opened: string[]

function pending<T>() {
    let settle!: (value: T) => void
    const promise = new Promise<T>(resolve => (settle = resolve))
    return { promise, settle }
}

beforeEach(async () => {
    vi.restoreAllMocks()
    fakeBrowser.reset()
    await Promise.all([db.manga.clear(), db.chapters.clear(), db.sourceLinks.clear()])
    resolveSource.mockReset().mockResolvedValue(nothing)
    listChaptersForSource.mockReset().mockImplementation(async (manga: LibraryManga) => chapters(manga.id))
    opened = []
    vi.spyOn(fakeBrowser.runtime, "getURL").mockImplementation(((path: string) => path) as never)
    vi.spyOn(fakeBrowser.tabs, "create").mockImplementation((async ({ url }: { url: string }) => {
        opened.push(url)
        return { id: opened.length }
    }) as never)
})

const pageOf = (id: string) => `/app.html?open=${encodeURIComponent(id)}`

describe("a new title", () => {
    it("opens before its source search ends, and takes the source when it is found", async () => {
        const search = pending<typeof found>()
        resolveSource.mockReturnValue(search.promise)

        const reply = open()
        await vi.waitFor(() => expect(opened).toEqual([pageOf(ID)]))
        expect(await db.manga.get(ID)).toMatchObject({ sourceId: "anilist.co", readingStatus: "planning" })

        search.settle(found)
        expect(await reply).toEqual({ added: true, resolved: true })
        expect(await db.manga.get(ID)).toMatchObject({
            sourceId: "other",
            mangaUrl: best.url,
            latestChapterNumber: 3,
            readingStatus: "planning"
        })
        expect(opened).toHaveLength(1)
    })

    it("answers unresolved when the search never ends, with the title open and usable", async () => {
        resolveSource.mockReturnValue(new Promise(() => {}))
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        try {
            let answer: unknown
            void open().then(reply => (answer = reply))
            await vi.waitFor(() => expect(resolveSource).toHaveBeenCalled())
            expect(opened).toEqual([pageOf(ID)])
            expect(answer).toBeUndefined()
            await vi.advanceTimersByTimeAsync(60_000)
            expect(answer).toEqual({ added: true, resolved: false })
        } finally {
            vi.useRealTimers()
        }
        expect(await db.manga.get(ID)).toMatchObject({ title: TITLE, sourceId: "anilist.co" })
    })

    it("stays open on its catalog row when no source is found, when the match is unsure, or when it fails", async () => {
        const failures: Array<() => void> = [
            () => resolveSource.mockResolvedValue(nothing),
            () => resolveSource.mockResolvedValue({ ...found, confidence: "low" }),
            () => resolveSource.mockRejectedValue(new Error("search down")),
            () => {
                resolveSource.mockResolvedValue(found)
                listChaptersForSource.mockRejectedValue(new Error("site down"))
            }
        ]
        for (const [i, fail] of failures.entries()) {
            fail()
            const id = `anilist:manga:${600 + i}`
            expect(await open(600 + i, `${TITLE} ${i}`)).toEqual({ added: true, resolved: false })
            expect(opened.at(-1)).toBe(pageOf(id))
            expect(await db.manga.get(id)).toMatchObject({ sourceId: "anilist.co", readingStatus: "planning" })
        }
    })

    it("clicked twice at once, is added, opened and searched for once", async () => {
        resolveSource.mockResolvedValue(found)
        const replies = await Promise.all([open(), open()])
        expect(replies).toEqual([
            { added: true, resolved: true },
            { added: true, resolved: true }
        ])
        expect(await db.manga.count()).toBe(1)
        expect(opened).toEqual([pageOf(ID)])
        expect(resolveSource).toHaveBeenCalledTimes(1)
        expect(listChaptersForSource).toHaveBeenCalledTimes(1)
    })

    it("opened again while its search runs, opens again without a second search", async () => {
        const search = pending<typeof found>()
        resolveSource.mockReturnValue(search.promise)
        const first = open()
        await vi.waitFor(() => expect(resolveSource).toHaveBeenCalled())

        expect(await open()).toEqual({ added: false, resolved: false })
        expect(opened).toEqual([pageOf(ID), pageOf(ID)])

        search.settle(found)
        expect(await first).toEqual({ added: true, resolved: true })
        expect(resolveSource).toHaveBeenCalledTimes(1)
        expect(await db.manga.count()).toBe(1)
    })

    it("keeps the source it was moved to while the search or the chapter list was still coming", async () => {
        const moved = { sourceId: "demo", sourceMangaId: "d-1", mangaUrl: "https://demo.example/manga/d-1" }
        resolveSource.mockImplementation(async () => {
            await db.manga.update(ID, moved)
            return found
        })
        expect(await open()).toEqual({ added: true, resolved: false })
        expect(listChaptersForSource).not.toHaveBeenCalled()
        expect(await db.manga.get(ID)).toMatchObject(moved)

        await db.manga.clear()
        resolveSource.mockResolvedValue(found)
        listChaptersForSource.mockImplementation(async (manga: LibraryManga) => {
            await db.manga.update(ID, moved)
            return chapters(manga.id)
        })
        expect(await open()).toEqual({ added: true, resolved: false })
        expect(await db.manga.get(ID)).toMatchObject(moved)
        expect(await db.chapters.count()).toBe(0)
        expect(await db.sourceLinks.count()).toBe(0)
    })

    it("removed while its search runs, is not brought back", async () => {
        resolveSource.mockResolvedValue(found)
        listChaptersForSource.mockImplementation(async (manga: LibraryManga) => {
            await db.manga.delete(ID)
            return chapters(manga.id)
        })
        expect(await open()).toEqual({ added: true, resolved: false })
        expect(await db.manga.count()).toBe(0)
        expect(await db.chapters.count()).toBe(0)
    })
})

describe("a title already in the library", () => {
    const reading: Partial<LibraryManga> = {
        lastReadChapterNumber: 40,
        lastReadAt: 900,
        latestChapterNumber: 44,
        readingStatus: "paused",
        readingStatusUpdatedAt: 800,
        rating: 5,
        notes: "mine"
    }

    it("under another id, opens that row and only gains its AniList number", async () => {
        resolveSource.mockResolvedValue(found)
        const mine = row({ id: "demo:manga:d-1", ...reading })
        await db.manga.put(mine)

        expect(await open()).toEqual({ added: false, resolved: true })
        expect(opened).toEqual([pageOf(mine.id)])
        expect(await db.manga.toArray()).toEqual([{ ...mine, anilistId: 555 }])
        expect(resolveSource).not.toHaveBeenCalled()
    })

    it("under another id with the AniList number and another name, opens that row as it is", async () => {
        resolveSource.mockResolvedValue(found)
        const mine = row({ id: "demo:manga:d-1", title: "Its Other Name", anilistId: 555, ...reading })
        await db.manga.put(mine)

        expect(await open()).toEqual({ added: false, resolved: true })
        expect(opened).toEqual([pageOf(mine.id)])
        expect(await db.manga.toArray()).toEqual([mine])
    })

    it("under the same id on a source the user picked, keeps that source and its chapters", async () => {
        resolveSource.mockResolvedValue(found)
        const mine = row({ id: ID, anilistId: 555, lastReadChapterId: "demo:chapter:40", ...reading })
        await db.manga.put(mine)
        const chapter = { ...chapters(ID)[0]!, id: "demo:chapter:40", sourceId: "demo", sortKey: 40 }
        await db.chapters.put(chapter)

        expect(await open()).toEqual({ added: false, resolved: true })
        expect(opened).toEqual([pageOf(ID)])
        expect(await db.manga.toArray()).toEqual([mine])
        expect(await db.chapters.toArray()).toEqual([chapter])
    })

    it("with no site yet, opens as it is and is not searched for again", async () => {
        resolveSource.mockResolvedValue(found)
        const mine = row({ id: ID, anilistId: 555, sourceId: "anilist.co", manualTracking: true })
        await db.manga.put(mine)
        expect(await open()).toEqual({ added: false, resolved: false })
        expect(await db.manga.toArray()).toEqual([mine])
        expect(resolveSource).not.toHaveBeenCalled()
    })

    it("that only shares a short name is left alone, and the app is sent to search for the name", async () => {
        const mine = row({ id: "demo:manga:86", title: "86", normalizedTitle: "86" })
        await db.manga.put(mine)
        expect(await open(555, "86")).toEqual({ added: false, resolved: false })
        expect(opened).toEqual([`${pageOf(ID)}&title=86`])
        expect(await db.manga.toArray()).toEqual([mine])
    })
})

it("a title removed here opens again as a new one, added after its removal", async () => {
    await _resetProtectedStoreForTests()
    await setProtected("account", { token: "weeb_test_token_1234567890", userId: "u1", invalid: false })
    await db.manga.put(row({ id: ID, anilistId: 555, lastReadChapterNumber: 40, rating: 5 }))
    await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: ID } as never, ctx)
    const removedAt = await vi.waitFor(async () => {
        const at = (await getTombstones())[ID]
        expect(at).toBeDefined()
        return at!
    })
    await new Promise(resolve => setTimeout(resolve, 5))

    expect(await open()).toEqual({ added: true, resolved: false })
    expect(opened).toEqual([pageOf(ID)])
    const again = (await db.manga.get(ID))!
    expect(again.addedAt).toBeGreaterThan(removedAt)
    expect(again.lastReadChapterNumber).toBeUndefined()
    expect(again.rating).toBeUndefined()
})
