import "fake-indexeddb/auto"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { cpuMs } from "../../test-support/cpu-time"
import { db, type LibraryManga } from "../../core/db/database"
import type { ChapterRecord, ReadingProgress } from "@amr/contracts"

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
        createBackup: vi.fn(async () => {
            if (backup.fails) throw new Error("backup failed")
            return 1
        })
    }
})

const { repairSiteWideStubs } = await import("./capture")
const { findChapterCopies, removeManga } = await import("../../core/repositories/library")

const TITLES = 2000
const CHAPTERS = 10
const HOSTS = 20
const PLACEHOLDERS = 50
const HELD_PLACEHOLDERS = 10
const LIMIT_MS = 5000
const storage = new Map<string, unknown>()
const host = (n: number) => `https://host${n}.example`

beforeAll(async () => {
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
    const manga: LibraryManga[] = []
    const chapters: ChapterRecord[] = []
    const progress: ReadingProgress[] = []
    const history: { mangaId: string; chapterId: string; type: "completed"; occurredAt: number }[] = []
    for (let t = 0; t < TITLES; t += 1) {
        const origin = host(t % HOSTS)
        const id = `s:manga:t${t}`
        manga.push({
            id,
            title: `Title ${t}`,
            normalizedTitle: `title ${t}`,
            sourceId: "s",
            sourceMangaId: `t${t}`,
            sourceUrl: `${origin}/title/t${t}`,
            mangaUrl: `${origin}/title/t${t}`,
            authors: [],
            status: "unknown",
            addedAt: 1,
            updatedAt: 1
        })
        for (let c = 0; c < CHAPTERS; c += 1) {
            const chapterId = `${id}:c${c}`
            chapters.push({
                id: chapterId,
                mangaId: id,
                sourceId: "s",
                title: `Chapter ${c}`,
                url: `${origin}/title/t${t}/chapter-${c}`,
                sortKey: c
            })
            progress.push({ mangaId: id, chapterId, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
            history.push({ mangaId: id, chapterId, type: "completed", occurredAt: 5 })
        }
    }
    for (let p = 0; p < PLACEHOLDERS; p += 1) {
        const hostIndex = p % 10
        const origin = host(hostIndex)
        const name = new URL(origin).hostname
        const id = `s:manga:stub${p}`
        manga.push({
            id,
            title: name,
            normalizedTitle: name,
            sourceId: "s",
            sourceUrl: `${origin}/x${p}`,
            mangaUrl: origin,
            authors: [],
            status: "unknown",
            addedAt: 1,
            updatedAt: 1
        })
        const realTitle = hostIndex + HOSTS * p
        for (let c = 0; c < 20; c += 1) {
            const pageTurn = p >= HELD_PLACEHOLDERS && c >= 10
            const chapterId = `${id}:ext:${c}`
            chapters.push({
                id: chapterId,
                mangaId: id,
                sourceId: "s",
                title: "External chapter",
                url: `${origin}/title/t${realTitle}/chapter-${c % 10}${pageTurn ? "/2" : ""}`,
                sortKey: Number.POSITIVE_INFINITY
            })
            progress.push({ mangaId: id, chapterId, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
            history.push({ mangaId: id, chapterId, type: "completed", occurredAt: 5 })
        }
    }
    const put = async <T>(rows: T[], write: (batch: T[]) => Promise<unknown>) => {
        for (let i = 0; i < rows.length; i += 5000) await write(rows.slice(i, i + 5000))
    }
    await put(manga, b => db.manga.bulkPut(b))
    await put(chapters, b => db.chapters.bulkPut(b))
    await put(progress, b => db.progress.bulkPut(b))
    await put(history, b => db.historyEvents.bulkAdd(b))
}, 600000)

const timed = async (run: () => Promise<unknown>): Promise<number> => {
    const started = cpuMs()
    await run()
    return Math.round(cpuMs() - started)
}

const kept = () => (storage.get("siteWideStubRepairKept1") as string[]).length

// Removing a title costs the same as removing it from the library by hand (fake-indexeddb deletes from a large
// table slowly; that cost is measured on one spare placeholder and allowed for). Everything else must stay under
// the limit.
describe("the placeholder repair on a large library", () => {
    it("finds copies by reading only the addresses checked, not every chapter on the site", async () => {
        expect(await db.chapters.count()).toBe(TITLES * CHAPTERS + PLACEHOLDERS * 20)
        const urls = (await db.chapters.where("mangaId").startsWith("s:manga:stub").toArray()).map(c => c.url)
        let found = 0
        const ms = await timed(async () => {
            found = (await findChapterCopies(urls)).size
        })
        process.stderr.write(`[startup] copies for ${urls.length} addresses: ${ms} ms\n`)
        expect(found).toBe(HELD_PLACEHOLDERS * 10 + (PLACEHOLDERS - HELD_PLACEHOLDERS) * 10 * 2)
        expect(ms).toBeLessThan(LIMIT_MS)
    }, 600000)

    it("the first run checks every title in time (backup failed, so nothing is removed yet)", async () => {
        backup.fails = true
        const ms = await timed(repairSiteWideStubs)
        backup.fails = false
        process.stderr.write(`[startup] first run, check only: ${ms} ms\n`)
        expect(await db.manga.where("id").startsWith("s:manga:stub").count()).toBe(PLACEHOLDERS)
        expect(kept()).toBe(PLACEHOLDERS)
        expect(ms).toBeLessThan(LIMIT_MS)
    }, 600000)

    it("the next run removes the held placeholders, costing no more than removing them by hand", async () => {
        const removeOne = await timed(() => removeManga("s:manga:stub0"))
        const ms = await timed(repairSiteWideStubs)
        process.stderr.write(`[startup] removal run: ${ms} ms (one title removed by hand: ${removeOne} ms)\n`)
        expect(await db.manga.where("id").startsWith("s:manga:stub").count()).toBe(PLACEHOLDERS - HELD_PLACEHOLDERS)
        expect(kept()).toBe(PLACEHOLDERS - HELD_PLACEHOLDERS)
        expect(ms).toBeLessThan(LIMIT_MS + (HELD_PLACEHOLDERS - 1) * removeOne * 1.5)
    }, 600000)

    it("a later start with nothing changed only looks at the kept placeholders, in time", async () => {
        const before = await db.manga.count()
        const ms = await timed(repairSiteWideStubs)
        process.stderr.write(`[startup] run with nothing changed: ${ms} ms\n`)
        expect(await db.manga.count()).toBe(before)
        expect(kept()).toBe(PLACEHOLDERS - HELD_PLACEHOLDERS)
        expect(ms).toBeLessThan(LIMIT_MS)
    }, 600000)
})
