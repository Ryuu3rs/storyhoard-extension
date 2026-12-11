import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.stubGlobal("browser", fakeBrowser)

const { db } = await import("../../core/db/database")
const { importHandlers } = await import("./handlers")
type LibraryManga = import("../../core/db/database").LibraryManga

const ctx = { sender: {} as never }

type Result = {
    preview: boolean
    total: number
    notInLibrary: number
    counts: Record<"new" | "progress" | "updated" | "unchanged" | "possible" | "invalid", number>
    samples: Record<string, Array<{ title: string; group: string; from?: number; to?: number }>>
    snapshotId?: number
}

type Entry = { title: string; anilistId?: number; read?: number; categories?: string[] }

// Old Tachiyomi .json backups are plain JSON, which keeps these fixtures readable. Titles are made
// up; every url is on an .example host.
function tachiyomiJson(entries: Entry[]): string {
    const mangas = entries.map(e => ({
        manga: [`/series/${encodeURIComponent(e.title)}`, e.title, 1, 0, 0],
        categories: e.categories ?? [],
        track: e.anilistId !== undefined || e.read !== undefined ? [{ s: 2, r: e.anilistId ?? 0, l: e.read ?? 0 }] : []
    }))
    return btoa(JSON.stringify({ version: 2, mangas }))
}

async function runImport(entries: Entry[], options: { preview?: boolean; raiseProgress?: boolean } = {}) {
    return (await importHandlers["import:reader"]!(
        {
            type: "import:reader",
            format: "tachiyomi-json",
            dataB64: tachiyomiJson(entries),
            preview: options.preview ?? false,
            ...(options.raiseProgress !== undefined ? { raiseProgress: options.raiseProgress } : {})
        },
        ctx
    )) as Result
}

function libraryRow(overrides: Partial<LibraryManga> & Pick<LibraryManga, "id" | "title">): LibraryManga {
    return {
        normalizedTitle: overrides.title.toLowerCase(),
        authors: [],
        status: "ongoing",
        sourceId: "reader-one.example",
        sourceUrl: "https://reader-one.example/series/x",
        addedAt: 1,
        updatedAt: 1,
        ...overrides
    } as LibraryManga
}

beforeEach(async () => {
    fakeBrowser.reset()
    await Promise.all([db.manga.clear(), db.chapters.clear(), db.backups.clear()])
})

describe("import:reader merge with the existing library", () => {
    it("moves progress up on a match, and the preview shows exactly what the import then does", async () => {
        await db.manga.put(
            libraryRow({
                id: "m1",
                title: "Glass Harbor Chronicle",
                lastReadChapterNumber: 20,
                latestChapterNumber: 30
            })
        )
        const entries = [{ title: "Glass Harbor Chronicle", read: 44 }, { title: "Paper Kite Almanac" }]

        const preview = await runImport(entries, { preview: true })
        expect(preview.counts).toMatchObject({ new: 1, progress: 1 })
        expect(preview.samples.progress?.[0]).toMatchObject({ title: "Glass Harbor Chronicle", from: 20, to: 44 })
        expect(await db.manga.count()).toBe(1)
        expect((await db.manga.get("m1"))?.lastReadChapterNumber).toBe(20)
        expect(await db.backups.count()).toBe(0)

        const done = await runImport(entries)
        expect(done.counts).toEqual(preview.counts)
        const row = await db.manga.get("m1")
        expect(row?.lastReadChapterNumber).toBe(44)
        expect(row?.latestChapterNumber).toBe(44)
        expect(await db.manga.count()).toBe(2)
    })

    it("never moves progress back", async () => {
        await db.manga.put(libraryRow({ id: "m1", title: "Glass Harbor Chronicle", lastReadChapterNumber: 60 }))
        const res = await runImport([{ title: "Glass Harbor Chronicle", read: 12 }])
        expect(res.counts.progress).toBe(0)
        expect((await db.manga.get("m1"))?.lastReadChapterNumber).toBe(60)
    })

    it("leaves progress alone when the user turns raising off", async () => {
        await db.manga.put(libraryRow({ id: "m1", title: "Glass Harbor Chronicle", lastReadChapterNumber: 20 }))
        const res = await runImport([{ title: "Glass Harbor Chronicle", read: 44 }], { raiseProgress: false })
        expect(res.counts.progress).toBe(0)
        expect((await db.manga.get("m1"))?.lastReadChapterNumber).toBe(20)
    })

    it("keeps the read chapter id in step with the raised number", async () => {
        await db.manga.put(
            libraryRow({
                id: "m1",
                title: "Glass Harbor Chronicle",
                lastReadChapterNumber: 2,
                lastReadChapterId: "c2"
            })
        )
        const chapter = (n: number) => ({
            id: `c${n}`,
            mangaId: "m1",
            sourceId: "reader-one.example",
            title: `Chapter ${n}`,
            url: `https://reader-one.example/series/x/${n}`,
            sortKey: n,
            chapterNumber: n
        })
        await db.chapters.bulkPut([chapter(2), chapter(5), chapter(9)])
        await runImport([{ title: "Glass Harbor Chronicle", read: 7 }])
        const row = await db.manga.get("m1")
        expect(row?.lastReadChapterNumber).toBe(7)
        expect(row?.lastReadChapterId).toBe("c5")
    })

    it("drops a stale chapter id when no cached chapter fits the new number", async () => {
        await db.manga.put(
            libraryRow({
                id: "m1",
                title: "Glass Harbor Chronicle",
                lastReadChapterNumber: 2,
                lastReadChapterId: "gone"
            })
        )
        await runImport([{ title: "Glass Harbor Chronicle", read: 7 }])
        expect((await db.manga.get("m1"))?.lastReadChapterId).toBeUndefined()
    })

    it("adds categories on a match without touching the source link", async () => {
        await db.manga.put(libraryRow({ id: "m1", title: "Glass Harbor Chronicle", categories: ["Favourites"] }))
        const res = await runImport([{ title: "Glass Harbor Chronicle", categories: ["Weekly", "Favourites"] }])
        expect(res.counts.updated).toBe(1)
        const row = await db.manga.get("m1")
        expect(row?.categories).toEqual(["Favourites", "Weekly"])
        expect(row?.sourceUrl).toBe("https://reader-one.example/series/x")
    })

    it("leaves a short shared name alone and reports it as a possible match", async () => {
        await db.manga.put(libraryRow({ id: "m1", title: "86", lastReadChapterNumber: 3 }))
        const res = await runImport([{ title: "86", read: 50 }])
        expect(res.counts).toMatchObject({ possible: 1, new: 0, progress: 0 })
        expect((await db.manga.get("m1"))?.lastReadChapterNumber).toBe(3)
        expect(await db.manga.count()).toBe(1)
    })

    it("matches on the AniList id even when the names differ", async () => {
        await db.manga.put(
            libraryRow({ id: "m1", title: "Kite Almanac (Official)", anilistId: 555, lastReadChapterNumber: 4 })
        )
        const res = await runImport([{ title: "Paper Kite Almanac", anilistId: 555, read: 9 }])
        expect(res.counts).toMatchObject({ progress: 1, new: 0 })
        expect((await db.manga.get("m1"))?.lastReadChapterNumber).toBe(9)
    })

    it("collapses a title listed twice in one file, keeping the further read", async () => {
        const res = await runImport([
            { title: "Paper Kite Almanac", read: 3 },
            { title: "Paper Kite Almanac", read: 11 }
        ])
        expect(res.counts.new).toBe(1)
        const rows = await db.manga.toArray()
        expect(rows).toHaveLength(1)
        expect(rows[0]?.lastReadChapterNumber).toBe(11)
    })

    it("re-importing the same file changes nothing", async () => {
        const entries = [{ title: "Paper Kite Almanac", read: 3, categories: ["Weekly"] }]
        await runImport(entries)
        const before = await db.manga.toArray()
        const again = await runImport(entries)
        expect(again.counts).toMatchObject({ new: 0, progress: 0, updated: 0, unchanged: 1 })
        expect(await db.manga.toArray()).toEqual(before)
    })
})

describe("import:reader safety", () => {
    it("saves a restore point before writing and returns its id for undo", async () => {
        await db.manga.put(libraryRow({ id: "m1", title: "Glass Harbor Chronicle", lastReadChapterNumber: 1 }))
        const res = await runImport([{ title: "Glass Harbor Chronicle", read: 5 }])
        expect(res.snapshotId).toBeTypeOf("number")
        const backup = await db.backups.get(res.snapshotId!)
        expect(backup?.reason).toBe("pre-import")
        const saved = (backup?.envelope as { data: { manga: LibraryManga[] } }).data.manga
        expect(saved.find(m => m.id === "m1")?.lastReadChapterNumber).toBe(1)
    })

    it("a cut-off file fails with a plain message and writes nothing", async () => {
        const full = atob(tachiyomiJson([{ title: "Paper Kite Almanac" }, { title: "Glass Harbor Chronicle" }]))
        const cut = btoa(full.slice(0, Math.floor(full.length / 2)))
        await expect(
            importHandlers["import:reader"]!(
                { type: "import:reader", format: "tachiyomi-json", dataB64: cut, preview: false },
                ctx
            )
        ).rejects.toThrow(/cut off/)
        expect(await db.manga.count()).toBe(0)
        expect(await db.backups.count()).toBe(0)
    })

    it("a cut-off Mihon backup is reported as cut off, not half imported", async () => {
        // One manga message whose declared length runs past the end of the file.
        const bytes = new Uint8Array([0x0a, 0x20, 0x1a, 0x05, 0x41, 0x42])
        let bin = ""
        for (const b of bytes) bin += String.fromCharCode(b)
        await expect(
            importHandlers["import:reader"]!(
                { type: "import:reader", format: "mihon", dataB64: btoa(bin), preview: true },
                ctx
            )
        ).rejects.toThrow(/cut off or is not a Mihon/)
        expect(await db.manga.count()).toBe(0)
    })
})

describe("import:reader review fixes", () => {
    it("does not merge a same-named title that is a different AniList work", async () => {
        await db.manga.put(
            libraryRow({ id: "m1", title: "Glass Harbor Chronicle", anilistId: 100, lastReadChapterNumber: 2 })
        )
        const res = await runImport([{ title: "Glass Harbor Chronicle", anilistId: 200, read: 30 }])
        expect(res.counts).toMatchObject({ possible: 1, progress: 0, new: 0 })
        expect((await db.manga.get("m1"))?.lastReadChapterNumber).toBe(2)
        expect(await db.manga.count()).toBe(1)
    })

    it("folds a tracked and an untracked copy of one title in the same file into one row", async () => {
        const res = await runImport([
            { title: "Paper Kite Almanac", read: 12, categories: ["Weekly"] },
            { title: "Paper Kite Almanac", anilistId: 321, read: 5 }
        ])
        expect(res.counts).toMatchObject({ new: 1, unchanged: 1 })
        const rows = await db.manga.toArray()
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ anilistId: 321, lastReadChapterNumber: 12, categories: ["Weekly"] })
    })

    it("does not stamp an imported list status as changed now", async () => {
        const doc = {
            version: 2,
            mangas: [{ manga: ["/s/x", "Quiet Lantern Street", 1, 0, 0], categories: [] }]
        }
        await importHandlers["import:reader"]!(
            { type: "import:reader", format: "tachiyomi-json", dataB64: btoa(JSON.stringify(doc)), preview: false },
            ctx
        )
        const row = (await db.manga.toArray())[0]
        expect(row?.readingStatusUpdatedAt).toBeUndefined()
    })
})
