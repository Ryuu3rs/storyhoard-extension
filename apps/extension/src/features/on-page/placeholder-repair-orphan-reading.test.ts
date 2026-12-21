import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { db, type LibraryManga } from "../../core/db/database"
import { chapterAddressKey } from "../../core/chapter-urls"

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
            if (backup.during) await backup.during()
            return original.createBackup(reason)
        })
    }
})

const { repairSiteWideStubs } = await import("./capture")

function stub(origin: string, overrides: Partial<LibraryManga> = {}): LibraryManga {
    const host = new URL(origin).hostname
    return {
        id: `s:manga:stub:${host}`,
        title: host,
        normalizedTitle: host,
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

function real(id: string, origin: string): LibraryManga {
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

async function addChapter(manga: LibraryManga, chapterId: string, url: string, completed: boolean, external: boolean) {
    await db.chapters.put({
        id: chapterId,
        mangaId: manga.id,
        sourceId: manga.sourceId,
        title: external ? "External chapter" : `Chapter ${chapterId}`,
        url,
        sortKey: external ? Number.POSITIVE_INFINITY : 1
    })
    await db.progress.put({ mangaId: manga.id, chapterId, pageIndex: 0, pageCount: 1, completed, updatedAt: 5 })
    if (completed) await db.historyEvents.add({ mangaId: manga.id, chapterId, type: "completed", occurredAt: 5 })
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

const origin = "https://reader.example"
const url = `${origin}/chapter/aaaa1111bbbb2222`

async function heldPair() {
    const other = real("other", origin)
    await db.manga.put(other)
    await addChapter(other, "other:c1", url, true, false)
    const placeholder = stub(origin)
    await db.manga.put(placeholder)
    await addChapter(placeholder, `${placeholder.id}:ext:c1`, url, true, true)
    return placeholder
}

describe("chapter address keys with a plain hash or repeated parameters", () => {
    it("an address with a plain hash has no key, so chapters told apart by one never match", () => {
        expect(chapterAddressKey("https://hashp.example/read#5")).toBeUndefined()
        expect(chapterAddressKey("https://hashp.example/read#chapter=9")).toBeUndefined()
        expect(chapterAddressKey("https://hashp.example/read#/chapter/9")).toBe("https://hashp.example/read#/chapter/9")
    })

    it("repeated params in another order get different keys", () => {
        expect(chapterAddressKey("https://q.example/r?c=1&c=2")).not.toBe(
            chapterAddressKey("https://q.example/r?c=2&c=1")
        )
    })

    it("repair keeps a placeholder read chapter told apart only by a plain hash", async () => {
        const o = "https://hashp.example"
        const other = real("other", o)
        await db.manga.put(other)
        await addChapter(other, "other:c9", `${o}/read#9`, true, false)
        const placeholder = stub(o)
        await db.manga.put(placeholder)
        await addChapter(placeholder, `${placeholder.id}:ext:read`, `${o}/read#5`, true, true)

        await repairSiteWideStubs()

        expect(await db.manga.get(placeholder.id)).toBeDefined()
    })
})

describe("reading on a placeholder that no chapter row of it shows", () => {
    it("a finished history event on a chapter id with no row keeps the placeholder", async () => {
        const placeholder = await heldPair()
        await db.historyEvents.add({
            mangaId: placeholder.id,
            chapterId: `${placeholder.id}:ext:gone`,
            type: "completed",
            occurredAt: 7
        })

        await repairSiteWideStubs()

        expect(await db.historyEvents.where("chapterId").equals(`${placeholder.id}:ext:gone`).count()).toBe(1)
    })

    it("a finished progress row on a chapter id with no row keeps the placeholder", async () => {
        const placeholder = await heldPair()
        await db.progress.put({
            mangaId: placeholder.id,
            chapterId: `${placeholder.id}:ext:gone`,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 7
        })

        await repairSiteWideStubs()

        expect(await db.progress.get(`${placeholder.id}:ext:gone`)).toBeDefined()
    })

    it("a downloaded chapter on the placeholder survives", async () => {
        const placeholder = await heldPair()
        await db.downloads.put({
            chapterId: `${placeholder.id}:ext:c1`,
            mangaId: placeholder.id,
            pageBlobs: [],
            pageCount: 3,
            downloadedAt: 9
        })

        await repairSiteWideStubs()

        expect(await db.downloads.count()).toBe(1)
    })

    it("control: the held pair alone is removed", async () => {
        const placeholder = await heldPair()
        await repairSiteWideStubs()
        expect(await db.manga.get(placeholder.id)).toBeUndefined()
    })
})

describe("the other title changing while the backup is taken", () => {
    it("the other title's chapter row removed during the backup keeps the placeholder", async () => {
        const placeholder = await heldPair()
        backup.during = async () => {
            await db.chapters.delete("other:c1")
        }

        await repairSiteWideStubs()

        expect(await db.manga.get(placeholder.id)).toBeDefined()
    })

    it("the other title's chapter re-addressed during the backup keeps the placeholder", async () => {
        const placeholder = await heldPair()
        backup.during = async () => {
            await db.chapters.update("other:c1", { url: `${origin}/chapter/cccc3333dddd4444` })
        }

        await repairSiteWideStubs()

        expect(await db.manga.get(placeholder.id)).toBeDefined()
    })

    it("the other title's history and progress un-finished during the backup keeps the placeholder", async () => {
        const placeholder = await heldPair()
        backup.during = async () => {
            await db.progress.update("other:c1", { completed: false })
            await db.historyEvents.where("chapterId").equals("other:c1").delete()
        }

        await repairSiteWideStubs()

        expect(await db.manga.get(placeholder.id)).toBeDefined()
    })

    it("a history event added to the placeholder on a chapter the other title has unread keeps it", async () => {
        const o = origin
        const other = real("other", o)
        await db.manga.put(other)
        await addChapter(other, "other:c1", url, true, false)
        await addChapter(other, "other:c2", `${o}/chapter/eeee5555ffff6666`, false, false)
        const placeholder = stub(o)
        await db.manga.put(placeholder)
        await addChapter(placeholder, `${placeholder.id}:ext:c1`, url, true, true)
        await addChapter(placeholder, `${placeholder.id}:ext:c2`, `${o}/chapter/eeee5555ffff6666`, false, true)
        backup.during = async () => {
            await db.historyEvents.add({
                mangaId: placeholder.id,
                chapterId: `${placeholder.id}:ext:c2`,
                type: "completed",
                occurredAt: 9
            })
        }

        await repairSiteWideStubs()

        expect(await db.manga.get(placeholder.id)).toBeDefined()
    })
})

describe("many other titles in one transaction", () => {
    it("removes a 150-chapter placeholder whose every chapter is on a different title", async () => {
        const placeholder = stub(origin)
        await db.manga.put(placeholder)
        const manga: LibraryManga[] = []
        const chapters = []
        const progress = []
        const history = []
        for (let n = 0; n < 150; n += 1) {
            const u = `${origin}/chapter/${String(n).padStart(16, "a")}`
            const holder = real(`h${n}`, origin)
            manga.push(holder)
            for (const [mangaId, id, ext] of [
                [holder.id, `h${n}:c`, false],
                [placeholder.id, `${placeholder.id}:ext:${n}`, true]
            ] as const) {
                chapters.push({
                    id,
                    mangaId,
                    sourceId: "s",
                    title: ext ? "External chapter" : `Chapter ${n}`,
                    url: u,
                    sortKey: ext ? Number.POSITIVE_INFINITY : n
                })
                progress.push({ mangaId, chapterId: id, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
                history.push({ mangaId, chapterId: id, type: "completed" as const, occurredAt: 5 })
            }
        }
        await db.manga.bulkPut(manga)
        await db.chapters.bulkPut(chapters)
        await db.progress.bulkPut(progress)
        await db.historyEvents.bulkAdd(history)

        await repairSiteWideStubs()

        expect(await db.manga.get(placeholder.id)).toBeUndefined()
    }, 300000)

    // The address index is read by exact case: a host stored in capitals is a copy not found, which keeps the title.
    it("a copy stored under an upper-case WWW spelling is not found, so the placeholder stays", async () => {
        const other = real("other", origin)
        await db.manga.put(other)
        await addChapter(other, "other:c1", "HTTPS://WWW.READER.EXAMPLE/chapter/aaaa1111bbbb2222/", true, false)
        const placeholder = stub(origin)
        await db.manga.put(placeholder)
        await addChapter(placeholder, `${placeholder.id}:ext:c1`, url, true, true)

        await repairSiteWideStubs()

        expect(await db.manga.get(placeholder.id)).toBeDefined()
    })
})
