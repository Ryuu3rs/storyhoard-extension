import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { db, type LibraryManga } from "../../core/db/database"
import { COVER_REFRESH_MS } from "../../core/repositories/covers"

const mocks = vi.hoisted(() => ({
    findSource: vi.fn(),
    resolveChapterUrl: vi.fn(),
    fetchCoverBlob: vi.fn()
}))

vi.mock("../sources/sources", () => ({
    findSource: mocks.findSource,
    resolveChapterUrl: mocks.resolveChapterUrl,
    resolveMangaMetadata: vi.fn(),
    resolveCoverFor: vi.fn()
}))
vi.mock("../sources/arch-sources", () => ({ isProfileSource: () => false }))
vi.mock("../../settings", () => ({ getSettings: async () => ({ autoAdd: true, markReadOnVisit: true }) }))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("../library/covers", () => ({ fetchCoverBlob: mocks.fetchCoverBlob }))

const { captureChapter } = await import("./capture")

const ORIGIN = "https://reader.example"
const SOURCE_ID = "reader"
const MANGA_ID = `${SOURCE_ID}:manga:real-title`
const COVER = `${ORIGIN}/covers/real-title.jpg`
const DAY = 86_400_000
let chapterNumber = 0

function resolved(url: string, coverUrl: string | undefined) {
    return {
        manga: {
            sourceId: SOURCE_ID,
            sourceMangaId: "real-title",
            url: `${ORIGIN}/title/real-title`,
            manga: {
                id: MANGA_ID,
                title: "Real Title",
                normalizedTitle: "real title",
                sourceId: SOURCE_ID,
                authors: [],
                status: "unknown" as const,
                addedAt: 1,
                updatedAt: 1,
                ...(coverUrl ? { coverUrl } : {})
            }
        },
        chapter: {
            id: `${SOURCE_ID}:chapter:${url.split("/").pop()}`,
            mangaId: MANGA_ID,
            sourceId: SOURCE_ID,
            title: "Chapter",
            url,
            sortKey: chapterNumber
        },
        pages: []
    }
}

async function seedTitle(coverUrl: string | undefined, cachedAt: number | undefined) {
    const manga: LibraryManga = {
        id: MANGA_ID,
        title: "Real Title",
        normalizedTitle: "real title",
        sourceId: SOURCE_ID,
        sourceUrl: `${ORIGIN}/chapter/c0`,
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1,
        ...(coverUrl ? { coverUrl } : {})
    }
    await db.manga.put(manga)
    await db.sourceLinks.put({
        mangaId: MANGA_ID,
        sourceId: SOURCE_ID,
        sourceMangaId: "real-title",
        url: `${ORIGIN}/title/real-title`,
        addedAt: 1,
        updatedAt: 1
    })
    if (cachedAt !== undefined) await db.covers.put({ mangaId: MANGA_ID, blob: new Blob(["old"]), cachedAt })
}

async function capture(coverUrl: string | undefined) {
    chapterNumber += 1
    const url = `${ORIGIN}/chapter/c${chapterNumber}`
    mocks.resolveChapterUrl.mockResolvedValueOnce(resolved(url, coverUrl))
    return captureChapter(url)
}

beforeEach(async () => {
    vi.clearAllMocks()
    vi.stubGlobal("browser", {
        action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
        alarms: { create: vi.fn() },
        storage: { local: { get: async () => ({}), set: async () => {} } }
    })
    await Promise.all(db.tables.map(table => table.clear()))
    mocks.findSource.mockReturnValue({
        manifest: { id: SOURCE_ID, name: "Reader" },
        match: () => "chapter",
        parseMangaUrl: () => null
    })
    mocks.fetchCoverBlob.mockResolvedValue(new Blob(["new"]))
})

describe("cover refetch on capture", () => {
    it("keeps a recent cached cover for the same address without fetching it again", async () => {
        const cachedAt = Date.now() - DAY
        await seedTitle(COVER, cachedAt)

        expect(await capture(COVER)).toMatchObject({ added: true })

        expect(mocks.fetchCoverBlob).not.toHaveBeenCalled()
        expect((await db.covers.get(MANGA_ID))?.cachedAt).toBe(cachedAt)
    })

    it("fetches when the cover address changed", async () => {
        await seedTitle(`${ORIGIN}/covers/old.jpg`, Date.now() - DAY)

        await capture(COVER)

        expect(mocks.fetchCoverBlob).toHaveBeenCalledTimes(1)
        expect((await db.covers.get(MANGA_ID))?.cachedAt).toBeGreaterThan(Date.now() - DAY)
        expect((await db.manga.get(MANGA_ID))?.coverUrl).toBe(COVER)
    })

    it("fetches when the cached cover is a week old", async () => {
        await seedTitle(COVER, Date.now() - COVER_REFRESH_MS - 1)

        await capture(COVER)

        expect(mocks.fetchCoverBlob).toHaveBeenCalledTimes(1)
    })

    it("fetches when the title has no cached cover", async () => {
        await seedTitle(COVER, undefined)

        await capture(COVER)

        expect(mocks.fetchCoverBlob).toHaveBeenCalledTimes(1)
        expect(await db.covers.get(MANGA_ID)).toBeDefined()
    })

    it("fetches for a title the library did not have yet", async () => {
        await capture(COVER)

        expect(mocks.fetchCoverBlob).toHaveBeenCalledTimes(1)
        expect(await db.covers.get(MANGA_ID)).toBeDefined()
    })

    it("a second capture of the same title right after the first does not fetch again", async () => {
        await capture(COVER)
        await capture(COVER)

        expect(mocks.fetchCoverBlob).toHaveBeenCalledTimes(1)
    })
})
