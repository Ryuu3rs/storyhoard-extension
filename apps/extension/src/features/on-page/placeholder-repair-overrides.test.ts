import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { db, type LibraryManga } from "../../core/db/database"

vi.mock("../sources/sources", () => ({
    findSource: vi.fn(() => ({ manifest: { id: "s", name: "S" }, match: () => "chapter", parseMangaUrl: () => null })),
    resolveChapterUrl: vi.fn(),
    resolveMangaMetadata: vi.fn(),
    resolveCoverFor: vi.fn()
}))
vi.mock("../sources/arch-sources", () => ({ isProfileSource: () => false }))
vi.mock("../../settings", () => ({ getSettings: async () => ({ autoAdd: true, markReadOnVisit: true }) }))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("../library/covers", () => ({ fetchCoverBlob: vi.fn() }))
const backup = vi.hoisted(() => ({ during: undefined as undefined | (() => Promise<void>) }))
vi.mock("../../core/repositories/backups", async importOriginal => {
    const original = await importOriginal<typeof import("../../core/repositories/backups")>()
    return {
        ...original,
        createBackup: vi.fn(async (reason: Parameters<typeof original.createBackup>[0]) => {
            const during = backup.during
            backup.during = undefined
            if (during) await during()
            return original.createBackup(reason)
        })
    }
})

const { repairSiteWideStubs } = await import("./capture")

const origin = "https://reader.example"
const url = (n: number) => `${origin}/chapter/aaaa1111bbbb${String(n).padStart(4, "0")}`

function stub(id: string, overrides: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id,
        title: "reader.example",
        normalizedTitle: "reader.example",
        sourceId: "s",
        sourceUrl: `${origin}/x`,
        mangaUrl: origin,
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1,
        ...overrides
    }
}

function real(id: string): LibraryManga {
    return {
        id,
        title: "Real",
        normalizedTitle: "real",
        sourceId: "s",
        sourceMangaId: id,
        sourceUrl: `${origin}/title/${id}`,
        mangaUrl: `${origin}/title/${id}`,
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1000
    }
}

async function addChapter(
    manga: LibraryManga,
    chapterId: string,
    address: string,
    completed: boolean,
    external: boolean
) {
    await db.chapters.put({
        id: chapterId,
        mangaId: manga.id,
        sourceId: manga.sourceId,
        title: external ? "External chapter" : `Chapter ${chapterId}`,
        url: address,
        sortKey: external ? Number.POSITIVE_INFINITY : 1
    })
    await db.progress.put({ mangaId: manga.id, chapterId, pageIndex: 0, pageCount: 1, completed, updatedAt: 5 })
    await db.historyEvents.add({
        mangaId: manga.id,
        chapterId,
        type: completed ? "completed" : "started",
        occurredAt: 5
    })
}

const storage = new Map<string, unknown>()

beforeEach(async () => {
    storage.clear()
    backup.during = undefined
    vi.stubGlobal("fetch", vi.fn())
    vi.stubGlobal("browser", {
        action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
        alarms: { create: vi.fn() },
        storage: {
            local: {
                get: async (keys: string | string[]) =>
                    Object.fromEntries([keys].flat().flatMap(k => (storage.has(k) ? [[k, storage.get(k)]] : []))),
                set: async (items: Record<string, unknown>) => {
                    for (const [k, v] of Object.entries(items)) storage.set(k, v)
                }
            }
        }
    })
    await Promise.all(db.tables.map(table => table.clear()))
})

async function heldStub(overrides: Partial<LibraryManga> = {}) {
    const other = real("other")
    await db.manga.put(other)
    await addChapter(other, "other:c1", url(1), true, false)
    const placeholder = stub("s:manga:stub", overrides)
    await db.manga.put(placeholder)
    await addChapter(placeholder, "s:manga:stub:ext:1", url(1), true, true)
    return placeholder
}

describe("reader-set values the check reads as unset", () => {
    it("a per-series Webtoon view turned off on the placeholder (noGapContinuous false) keeps it", async () => {
        const placeholder = await heldStub({ noGapContinuous: false })
        await repairSiteWideStubs()
        expect(await db.manga.get(placeholder.id), "the explicit per-series off was removed").toBeDefined()
    })

    it("a per-series continuous scroll turned off on the placeholder keeps it", async () => {
        const placeholder = await heldStub({ continuousScroll: false })
        await repairSiteWideStubs()
        expect(await db.manga.get(placeholder.id)).toBeDefined()
    })

    it("a status the reader cleared (stamp left, no status) keeps it", async () => {
        const placeholder = await heldStub({ readingStatusUpdatedAt: 50 })
        await repairSiteWideStubs()
        expect(await db.manga.get(placeholder.id)).toBeDefined()
    })

    it.each([{ nsfw: false }, { onHold: false }, { manualTracking: false }])(
        "a plain false on %o is the default and the placeholder still goes",
        async overrides => {
            const placeholder = await heldStub(overrides)
            await repairSiteWideStubs()
            expect(await db.manga.get(placeholder.id)).toBeUndefined()
        }
    )

    it("control: the same held placeholder with no override is removed", async () => {
        const placeholder = await heldStub()
        await repairSiteWideStubs()
        expect(await db.manga.get(placeholder.id)).toBeUndefined()
    })
})

describe("two placeholders that hold each other's chapters", () => {
    it("never removes both, so the reading stays on one of them", async () => {
        const a = stub("s:manga:stubA")
        const b = stub("t:manga:stubB", { sourceId: "t" })
        await db.manga.bulkPut([a, b])
        await addChapter(a, "a:ext:1", url(1), true, true)
        await addChapter(b, "b:ext:1", url(1), true, true)

        await repairSiteWideStubs()

        const left = (await db.manga.bulkGet([a.id, b.id])).filter(Boolean).length
        expect(left).toBe(1)
        expect(await db.historyEvents.count()).toBe(1)
    })

    it("a third placeholder joining between the read pass and the delete still leaves one", async () => {
        const a = stub("s:manga:stubA")
        const b = stub("t:manga:stubB", { sourceId: "t" })
        await db.manga.bulkPut([a, b])
        await addChapter(a, "a:ext:1", url(1), true, true)
        await addChapter(b, "b:ext:1", url(1), true, true)
        backup.during = async () => {
            await db.chapters.delete("b:ext:1")
        }

        await repairSiteWideStubs()

        expect(await db.manga.get(a.id), "A went though B no longer holds its chapter").toBeDefined()
    })
})

describe("a holder that is itself a placeholder removed later in the same run", () => {
    it("A's reading held only by B, B's held only by a real title: A stays when B goes first", async () => {
        const other = real("other")
        await db.manga.put(other)
        await addChapter(other, "other:c2", url(2), true, false)
        const b = stub("a:manga:stubB")
        const a = stub("z:manga:stubA", { sourceId: "z" })
        await db.manga.bulkPut([a, b])
        await addChapter(b, "b:ext:1", url(1), true, true)
        await addChapter(b, "b:ext:2", url(2), true, true)
        await addChapter(a, "a:ext:1", url(1), true, true)

        await repairSiteWideStubs()

        const holders = (await db.chapters.where("url").equals(url(1)).toArray()).map(c => c.mangaId)
        expect(holders.length, "chapter 1 and its read are gone from every title").toBeGreaterThan(0)
    })
})
