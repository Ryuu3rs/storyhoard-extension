import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { cpuMs } from "../../test-support/cpu-time"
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
const backup = vi.hoisted(() => ({ fails: false }))
vi.mock("../../core/repositories/backups", async importOriginal => {
    const original = await importOriginal<typeof import("../../core/repositories/backups")>()
    return {
        ...original,
        createBackup: vi.fn(async (reason: Parameters<typeof original.createBackup>[0]) => {
            if (backup.fails) throw new Error("no room")
            return original.createBackup(reason)
        })
    }
})

const { repairSiteWideStubs } = await import("./capture")

const uuid = (n: number) => `d4de9439-f8b7-44f2-9d50-8dc6ecc5${String(n).padStart(4, "0")}`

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

async function addChapter(
    manga: LibraryManga,
    chapterId: string,
    url: string,
    {
        completed,
        external,
        pageIndex = 0,
        pageCount = 1
    }: { completed: boolean; external: boolean; pageIndex?: number; pageCount?: number }
) {
    await db.chapters.put({
        id: chapterId,
        mangaId: manga.id,
        sourceId: manga.sourceId,
        title: external ? "External chapter" : `Chapter ${chapterId}`,
        url,
        sortKey: external ? Number.POSITIVE_INFINITY : 1
    })
    await db.progress.put({ mangaId: manga.id, chapterId, pageIndex, pageCount, completed, updatedAt: 5 })
    if (completed) await db.historyEvents.add({ mangaId: manga.id, chapterId, type: "completed", occurredAt: 5 })
}

const storage = new Map<string, unknown>()

beforeEach(async () => {
    storage.clear()
    backup.fails = false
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

describe("chapterAddressKey tells chapters apart", () => {
    it("two chapters told apart only by the query get different keys", () => {
        expect(chapterAddressKey("https://query.example/read.php?chapter=5")).not.toBe(
            chapterAddressKey("https://query.example/read.php?chapter=6")
        )
    })

    it("two hash-routed chapters get different keys", () => {
        expect(chapterAddressKey("https://spa.example/#/chapter/5")).not.toBe(
            chapterAddressKey("https://spa.example/#/chapter/9")
        )
    })

    it("chapter numbers after an opaque series id are not page turns", () => {
        expect(chapterAddressKey(`https://ids.example/reader/${uuid(1)}/5`)).not.toBe(
            chapterAddressKey(`https://ids.example/reader/${uuid(1)}/6`)
        )
    })
})

describe("the repair keeps a placeholder whose read chapter is not on another title", () => {
    it.each([
        {
            name: "query-addressed chapters",
            origin: "https://query.example",
            mine: "https://query.example/read.php?chapter=5",
            theirs: "https://query.example/read.php?chapter=6"
        },
        {
            name: "hash-routed chapters",
            origin: "https://spa.example",
            mine: "https://spa.example/#/chapter/5",
            theirs: "https://spa.example/#/chapter/9"
        },
        {
            name: "an opaque series id followed by the chapter number",
            origin: "https://ids.example",
            mine: `https://ids.example/reader/${uuid(1)}/5`,
            theirs: `https://ids.example/reader/${uuid(1)}/6`
        }
    ])("$name: the placeholder's read chapter 5 survives", async ({ origin, mine, theirs }) => {
        const other = real("other", origin)
        await db.manga.put(other)
        await addChapter(other, "other:c6", theirs, { completed: true, external: false })
        const placeholder = stub(origin)
        await db.manga.put(placeholder)
        await addChapter(placeholder, `${placeholder.id}:ext:5`, mine, { completed: true, external: true })

        await repairSiteWideStubs()

        const keptOnPlaceholder = await db.progress.get(`${placeholder.id}:ext:5`)
        const anywhere = (await db.chapters.where("url").equals(mine).count()) > 0
        expect({ placeholder: keptOnPlaceholder?.completed ?? null, chapterRowAnywhere: anywhere }).toEqual({
            placeholder: true,
            chapterRowAnywhere: true
        })
    })
})

describe("the repair keeps reading that is not a finished read", () => {
    const origin = "https://reader.example"
    const url = `${origin}/chapter/${uuid(7)}`

    async function seedPair() {
        const other = real("other", origin)
        await db.manga.put(other)
        await addChapter(other, "other:c7", url, { completed: false, external: false })
        const placeholder = stub(origin)
        await db.manga.put(placeholder)
        return placeholder
    }

    it("a page bookmark on the placeholder survives", async () => {
        const placeholder = await seedPair()
        await addChapter(placeholder, `${placeholder.id}:ext:7`, url, { completed: false, external: true })
        await db.pageBookmarks.put({
            id: "bm1",
            mangaId: placeholder.id,
            chapterId: `${placeholder.id}:ext:7`,
            pageIndex: 12,
            mangaTitle: placeholder.title,
            chapterTitle: "External chapter",
            chapterUrl: url,
            addedAt: 9
        })

        await repairSiteWideStubs()

        expect(await db.pageBookmarks.count()).toBe(1)
    })

    it("an in-progress page on the placeholder survives (chapter unread on the other title)", async () => {
        const placeholder = await seedPair()
        await addChapter(placeholder, `${placeholder.id}:ext:7`, url, {
            completed: false,
            external: true,
            pageIndex: 14,
            pageCount: 30
        })
        await db.historyEvents.add({
            mangaId: placeholder.id,
            chapterId: `${placeholder.id}:ext:7`,
            type: "started",
            occurredAt: 6
        })

        await repairSiteWideStubs()

        const position = (await db.progress.toArray()).find(row => row.pageIndex === 14)
        expect(position).toBeDefined()
    })

    it("a last read kept only as an address on the placeholder is checked", async () => {
        const placeholder = await seedPair()
        await db.manga.put({ ...placeholder, lastReadChapterUrl: url, lastReadAt: 50 })
        await addChapter(placeholder, `${placeholder.id}:ext:7`, url, { completed: false, external: true })

        await repairSiteWideStubs()

        expect(await db.manga.get(placeholder.id)).toBeDefined()
    })

    it("an AniList link on the placeholder survives", async () => {
        const placeholder = await seedPair()
        await db.manga.put({ ...placeholder, anilistId: 4242 })
        await addChapter(placeholder, `${placeholder.id}:ext:7`, url, { completed: false, external: true })

        await repairSiteWideStubs()

        expect(await db.manga.get(placeholder.id)).toBeDefined()
    })
})

// The placeholder and another title holding every chapter of it, read on both, among other titles of other sites.
async function seedLarge(size: number, titles: number) {
    const origin = "https://reader.example"
    const other = real("other", origin)
    const placeholder = stub(origin)
    await db.manga.bulkPut([other, placeholder])
    const chapters = []
    const progress = []
    const history = []
    for (let n = 0; n < size; n += 1) {
        const u = `${origin}/chapter/${uuid(n)}`
        for (const [manga, id, ext] of [
            [other, `other:c${n}`, false],
            [placeholder, `${placeholder.id}:ext:${n}`, true]
        ] as const) {
            chapters.push({
                id,
                mangaId: manga.id,
                sourceId: "s",
                title: ext ? "External chapter" : `Chapter ${n}`,
                url: u,
                sortKey: ext ? Number.POSITIVE_INFINITY : n
            })
            progress.push({
                mangaId: manga.id,
                chapterId: id,
                pageIndex: 0,
                pageCount: 1,
                completed: true,
                updatedAt: 5
            })
            for (let k = 0; k < 4; k += 1)
                history.push({ mangaId: manga.id, chapterId: id, type: "completed" as const, occurredAt: k })
        }
    }
    const filler: LibraryManga[] = []
    for (let t = 0; t < titles; t += 1) {
        filler.push(real(`filler${t}`, `https://f${t % 50}.example`))
        for (let c = 0; c < 5; c += 1) {
            chapters.push({
                id: `filler${t}:c${c}`,
                mangaId: `filler${t}`,
                sourceId: "s",
                title: `Chapter ${c}`,
                url: `https://f${t % 50}.example/t${t}/c${c}`,
                sortKey: c
            })
        }
    }
    await db.manga.bulkPut(filler)
    await db.chapters.bulkPut(chapters)
    await db.progress.bulkPut(progress)
    await db.historyEvents.bulkAdd(history)
    return placeholder
}

// Deleting thousands of history rows is slow in the in-memory test database (each row updates every index by a
// linear scan), whatever the repair does, so the check is timed on its own: the backup before the delete fails.
describe("the repair on a large library", () => {
    it.each([
        { size: 600, titles: 0 },
        { size: 300, titles: 0 },
        { size: 5, titles: 2000 }
    ])(
        "checks a $size-chapter read placeholder among $titles other titles in under 5 s",
        async ({ size, titles }) => {
            const placeholder = await seedLarge(size, titles)
            backup.fails = true

            const started = cpuMs()
            await repairSiteWideStubs()
            const elapsed = cpuMs() - started

            expect(await db.manga.get(placeholder.id)).toBeDefined()
            expect(elapsed).toBeLessThan(5000)
        },
        300000
    )

    it("removes a 150-chapter read placeholder in one transaction", async () => {
        const placeholder = await seedLarge(150, 0)

        await repairSiteWideStubs()

        expect(await db.manga.get(placeholder.id)).toBeUndefined()
        expect(await db.chapters.where("mangaId").equals(placeholder.id).count()).toBe(0)
    }, 300000)

    it("removes a placeholder among 2000 other titles, delete included, in under 5 s", async () => {
        const placeholder = await seedLarge(5, 2000)

        const started = cpuMs()
        await repairSiteWideStubs()
        const elapsed = cpuMs() - started

        expect(await db.manga.get(placeholder.id)).toBeUndefined()
        expect(elapsed).toBeLessThan(5000)
    }, 300000)
})
