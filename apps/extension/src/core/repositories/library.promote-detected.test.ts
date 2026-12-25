import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../db/database"
import { holdPromotion } from "../promotion-lock"
import { foldMovedTitle, promoteDetectedManga } from "./library"
import type { LibraryManga } from "../db/database"

const DETECTED = "detected:reader.example"
const FOLLOWED = "reader.example"
const SLUG = "demo-title"
const FROM_ID = `${DETECTED}:manga:${SLUG}`
const TO_ID = `${FOLLOWED}:manga:${SLUG}`

function manga(id: string, sourceId: string, extra: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id,
        title: "Demo Title",
        normalizedTitle: "demo title",
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1,
        sourceId,
        sourceUrl: `https://reader.example/manga/${SLUG}/chapter-1`,
        mangaUrl: `https://reader.example/manga/${SLUG}`,
        sourceMangaId: SLUG,
        ...extra
    }
}

async function chapter(mangaId: string, sourceId: string, id: string, n: number) {
    await db.chapters.put({
        id,
        mangaId,
        sourceId,
        title: `Chapter ${n}`,
        url: `https://reader.example/manga/${SLUG}/chapter-${n}`,
        sortKey: n
    })
}

async function read(mangaId: string, chapterId: string, completed = true) {
    await db.progress.put({ mangaId, chapterId, pageIndex: 0, pageCount: 1, completed, updatedAt: 5 })
}

beforeEach(async () => {
    vi.restoreAllMocks()
    await Promise.all([
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.sourceLinks.clear(),
        db.versions.clear(),
        db.sourcePrefs.clear(),
        db.covers.clear(),
        db.syncShadow.clear()
    ])
})

describe("promoteDetectedManga while the library changes underneath it", () => {
    it("does not bring back a title that was removed after the sweep listed it", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        const original = db.manga.get.bind(db.manga) as (key: string) => Promise<LibraryManga | undefined>
        let removed = false
        vi.spyOn(db.manga, "get").mockImplementation((async (key: string) => {
            if (!removed) {
                removed = true
                await db.manga.delete(FROM_ID)
            }
            return original(key)
        }) as unknown as typeof db.manga.get)

        await promoteDetectedManga(DETECTED, FOLLOWED)

        vi.restoreAllMocks()
        expect(removed).toBe(true)
        expect(await db.manga.get(TO_ID)).toBeUndefined()
        expect(await db.manga.get(FROM_ID)).toBeUndefined()
        expect(await db.sourceLinks.get(TO_ID)).toBeUndefined()
    })

    it("moves a title that a visit wrote after the sweep started", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        await chapter(FROM_ID, DETECTED, `${FROM_ID}:ext:ch-2`, 2)
        await read(FROM_ID, `${FROM_ID}:ext:ch-2`)

        expect(await promoteDetectedManga(DETECTED, FOLLOWED)).toBe(1)

        expect(await db.manga.get(TO_ID)).toMatchObject({ sourceId: FOLLOWED })
        expect((await db.progress.toArray()).map(p => p.mangaId)).toEqual([TO_ID])
    })
})

async function dangling(): Promise<string[]> {
    const lost: string[] = []
    for (const progress of await db.progress.toArray()) {
        if (!(await db.chapters.get(progress.chapterId))) lost.push(progress.chapterId)
    }
    for (const row of await db.manga.toArray()) {
        if (row.lastReadChapterId && !(await db.chapters.get(row.lastReadChapterId))) lost.push(row.lastReadChapterId)
    }
    return lost
}

const canonical = (n: number) => `${FOLLOWED}:chapter:${SLUG}:${n}`

describe("promoting into a followed title that already exists", () => {
    async function followedAt(read: number) {
        await db.manga.put(
            manga(TO_ID, FOLLOWED, {
                lastReadChapterNumber: read,
                lastReadChapterId: canonical(read),
                lastReadAt: 100,
                latestChapterNumber: 5,
                latestChapterId: canonical(5)
            })
        )
        for (const n of [1, 2, 3, 4, 5]) await chapter(TO_ID, FOLLOWED, canonical(n), n)
        await read_(TO_ID, canonical(read))
    }
    const read_ = read

    it("takes the position the detected copy read further, and keeps its progress resolvable", async () => {
        await followedAt(3)
        await db.manga.put(
            manga(FROM_ID, DETECTED, {
                lastReadChapterNumber: 8,
                lastReadChapterId: `${FROM_ID}:ext:ch-8`,
                lastReadAt: 200
            })
        )
        await chapter(FROM_ID, DETECTED, `${FROM_ID}:ext:ch-8`, 8)
        await read(FROM_ID, `${FROM_ID}:ext:ch-8`)

        await promoteDetectedManga(DETECTED, FOLLOWED)

        const merged = await db.manga.get(TO_ID)
        expect(merged?.lastReadChapterNumber).toBe(8)
        expect(merged?.lastReadAt).toBe(200)
        expect(await db.chapters.get(merged!.lastReadChapterId!)).toMatchObject({ sortKey: 8, mangaId: TO_ID })
        expect(await dangling()).toEqual([])
        expect(await db.manga.get(FROM_ID)).toBeUndefined()
    })

    it("never moves the followed position back when the detected copy read less", async () => {
        await followedAt(5)
        await db.manga.put(
            manga(FROM_ID, DETECTED, {
                lastReadChapterNumber: 2,
                lastReadChapterId: `${FROM_ID}:ext:ch-2`,
                lastReadAt: 50
            })
        )
        await chapter(FROM_ID, DETECTED, `${FROM_ID}:ext:ch-2`, 2)
        await read(FROM_ID, `${FROM_ID}:ext:ch-2`)

        await promoteDetectedManga(DETECTED, FOLLOWED)

        const merged = await db.manga.get(TO_ID)
        expect(merged).toMatchObject({ lastReadChapterNumber: 5, lastReadChapterId: canonical(5) })
        const progress = await db.progress.toArray()
        expect(progress.map(p => p.chapterId).sort()).toEqual([canonical(2), canonical(5)])
        expect(progress.every(p => p.mangaId === TO_ID)).toBe(true)
        expect(await dangling()).toEqual([])
    })
})

describe("promoting files a title under the followed source's own identity", () => {
    it("uses the id the followed source resolves from a chapter address, not the detected slug", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        await chapter(FROM_ID, DETECTED, `${FROM_ID}:ext:ch-2`, 2)
        await read(FROM_ID, `${FROM_ID}:ext:ch-2`)
        const asked: string[] = []

        await promoteDetectedManga(DETECTED, FOLLOWED, url => {
            asked.push(url)
            return { sourceMangaId: "demo-title.x1", mangaUrl: "https://reader.example/series/demo-title.x1" }
        })

        const nextId = `${FOLLOWED}:manga:demo-title.x1`
        expect(asked.length).toBeGreaterThan(0)
        expect(await db.manga.get(TO_ID)).toBeUndefined()
        expect(await db.manga.get(nextId)).toMatchObject({
            sourceId: FOLLOWED,
            sourceMangaId: "demo-title.x1",
            mangaUrl: "https://reader.example/series/demo-title.x1"
        })
        expect(await db.sourceLinks.get(nextId)).toMatchObject({
            sourceMangaId: "demo-title.x1",
            url: "https://reader.example/series/demo-title.x1"
        })
        expect((await db.progress.toArray()).map(p => p.mangaId)).toEqual([nextId])
    })

    it("keeps the detected slug when the followed source cannot name the title", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))

        await promoteDetectedManga(DETECTED, FOLLOWED, () => undefined)

        expect(await db.manga.get(TO_ID)).toMatchObject({ sourceMangaId: SLUG })
    })
})

function version(sourceId: string, sourceMangaId: string) {
    return {
        id: `${sourceId}:${sourceMangaId}`,
        workKey: "demo title",
        sourceId,
        sourceMangaId,
        url: `https://reader.example/manga/${sourceMangaId}`,
        languages: [],
        health: "unknown" as const,
        numberingKind: "chapter" as const,
        lastSeenAt: 1,
        observedVia: "own-source" as const
    }
}

describe("promoting leaves no trace of the detected source behind", () => {
    it("drops the detected copy's ranking row", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        await db.versions.put(version(DETECTED, SLUG))

        await promoteDetectedManga(DETECTED, FOLLOWED)

        expect(await db.manga.get(TO_ID)).toBeDefined()
        expect(await db.versions.where("sourceId").equals(DETECTED).count()).toBe(0)
    })

    it("drops the ranking row when the title merges into one the followed source already has", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        await db.manga.put(manga(TO_ID, FOLLOWED))
        await db.versions.bulkPut([version(DETECTED, SLUG), version(FOLLOWED, SLUG)])

        await promoteDetectedManga(DETECTED, FOLLOWED)

        expect((await db.versions.toArray()).map(v => v.sourceId)).toEqual([FOLLOWED])
    })

    it("hands the detected source's place in the order to the followed source", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        await db.sourcePrefs.bulkPut([
            { sourceId: DETECTED, position: 0, name: "My site", ranked: true, updatedAt: 1 },
            { sourceId: "other", position: 1, ranked: true, updatedAt: 1 },
            { sourceId: FOLLOWED, position: 2, updatedAt: 1 }
        ])

        await promoteDetectedManga(DETECTED, FOLLOWED)

        expect(await db.sourcePrefs.get(DETECTED)).toBeUndefined()
        expect(await db.sourcePrefs.get(FOLLOWED)).toMatchObject({ position: 0, name: "My site", ranked: true })
        expect(await db.sourcePrefs.get("other")).toMatchObject({ position: 1 })
    })

    it("gives the followed source the detected place when it had none", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        await db.sourcePrefs.put({ sourceId: DETECTED, position: 3, updatedAt: 1 })

        await promoteDetectedManga(DETECTED, FOLLOWED)

        expect(await db.sourcePrefs.get(DETECTED)).toBeUndefined()
        expect(await db.sourcePrefs.get(FOLLOWED)).toMatchObject({ position: 3 })
    })

    it("keeps the followed source's own name and its earlier place", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        await db.sourcePrefs.bulkPut([
            { sourceId: FOLLOWED, position: 0, name: "Mine", updatedAt: 1 },
            { sourceId: DETECTED, position: 4, name: "Old", updatedAt: 1 }
        ])

        await promoteDetectedManga(DETECTED, FOLLOWED)

        expect(await db.sourcePrefs.get(DETECTED)).toBeUndefined()
        expect(await db.sourcePrefs.get(FOLLOWED)).toMatchObject({ position: 0, name: "Mine" })
    })

    it("drops the moved title's ranking row even while the detected source keeps another title", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        const { sourceMangaId: _drop, ...unnamed } = manga(`${DETECTED}:manga:unnamed`, DETECTED)
        await db.manga.put(unnamed)
        await db.versions.bulkPut([version(DETECTED, SLUG), version(DETECTED, "other-title")])

        await promoteDetectedManga(DETECTED, FOLLOWED)

        expect(await db.manga.get(TO_ID)).toBeDefined()
        expect(await db.versions.get(`${DETECTED}:${SLUG}`)).toBeUndefined()
        expect(await db.versions.get(`${DETECTED}:other-title`)).toBeDefined()
    })

    it("keeps the name and ranking given to the detected source when the followed source is already ahead", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        await db.sourcePrefs.bulkPut([
            { sourceId: FOLLOWED, position: 0, updatedAt: 1 },
            { sourceId: DETECTED, position: 2, name: "My site", ranked: true, updatedAt: 1 }
        ])

        await promoteDetectedManga(DETECTED, FOLLOWED)

        expect(await db.sourcePrefs.get(DETECTED)).toBeUndefined()
        expect(await db.sourcePrefs.get(FOLLOWED)).toMatchObject({ position: 0, name: "My site", ranked: true })
    })

    it("leaves the followed source's row untouched when nothing about it changes", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        await db.sourcePrefs.bulkPut([
            { sourceId: FOLLOWED, position: 0, name: "Mine", ranked: true, updatedAt: 1 },
            { sourceId: DETECTED, position: 2, updatedAt: 1 }
        ])

        await promoteDetectedManga(DETECTED, FOLLOWED)

        expect(await db.sourcePrefs.get(DETECTED)).toBeUndefined()
        expect(await db.sourcePrefs.get(FOLLOWED)).toEqual({
            sourceId: FOLLOWED,
            position: 0,
            name: "Mine",
            ranked: true,
            updatedAt: 1
        })
    })

    it("leaves the detected source alone while it still holds a title that could not move", async () => {
        await db.manga.put(manga(FROM_ID, DETECTED))
        const { sourceMangaId: _drop, ...unnamed } = manga(`${DETECTED}:manga:unnamed`, DETECTED)
        await db.manga.put(unnamed)
        await db.versions.put(version(DETECTED, "other-title"))
        await db.sourcePrefs.put({ sourceId: DETECTED, position: 0, updatedAt: 1 })

        await promoteDetectedManga(DETECTED, FOLLOWED)

        expect(await db.manga.get(TO_ID)).toBeDefined()
        expect(await db.sourcePrefs.get(DETECTED)).toMatchObject({ position: 0 })
        expect(await db.versions.get(`${DETECTED}:other-title`)).toBeDefined()
    })
})

describe("promoteDetectedManga for a title that has the id of the added site already", () => {
    it("sets only its site and keeps its read marks, history, chapters and cover", async () => {
        await db.manga.put(manga(TO_ID, DETECTED, { rating: 4, lastReadChapterNumber: 2 }))
        await chapter(TO_ID, DETECTED, `${TO_ID}:ext:ch-2`, 2)
        await read(TO_ID, `${TO_ID}:ext:ch-2`)
        await db.historyEvents.put({ id: "h", mangaId: TO_ID, chapterId: `${TO_ID}:ext:ch-2`, readAt: 5 } as never)
        await db.covers.put({ mangaId: TO_ID, blob: new Blob(["x"]), cachedAt: 1 } as never)
        const moves: string[][] = []

        expect(await promoteDetectedManga(DETECTED, FOLLOWED, undefined, (...ids) => moves.push(ids))).toBe(1)

        expect(await db.manga.toArray()).toEqual([
            expect.objectContaining({ id: TO_ID, sourceId: FOLLOWED, rating: 4, lastReadChapterNumber: 2 })
        ])
        expect((await db.progress.toArray()).map(p => [p.mangaId, p.completed])).toEqual([[TO_ID, true]])
        expect((await db.historyEvents.toArray()).map(h => h.mangaId)).toEqual([TO_ID])
        expect((await db.chapters.toArray()).map(c => [c.mangaId, c.sourceId])).toEqual([[TO_ID, FOLLOWED]])
        expect(await db.covers.count()).toBe(1)
        expect(await db.sourceLinks.get(TO_ID)).toMatchObject({ sourceId: FOLLOWED })
        expect(moves).toEqual([])
    })
})

describe("promoteDetectedManga for a title that a pull already brought under the added site", () => {
    const start = { rating: 2, onHold: true as const, categories: ["old", "kept"], updatedAt: 1000 }
    const shown = { rating: 2, onHold: true, categories: ["old", "kept"], clientUpdatedAt: 1000 }
    const promoted = async (own: Partial<LibraryManga>, there: Partial<LibraryManga>) => {
        await db.manga.bulkPut([
            manga(FROM_ID, DETECTED, { ...start, ...own }),
            manga(TO_ID, FOLLOWED, { ...there, updatedAt: 5000 })
        ])
        await db.syncShadow.bulkPut([
            { clientId: FROM_ID, ...shown },
            { clientId: TO_ID, ...there, clientUpdatedAt: 5000 }
        ] as never)
        await promoteDetectedManga(DETECTED, FOLLOWED)
        const [{ rating, onHold, categories } = {} as LibraryManga, another] = await db.manga.toArray()
        expect(another).toBeUndefined()
        return { rating, onHold, categories }
    }

    it("does not bring back values that were changed or cleared elsewhere", async () => {
        const changed = { rating: 5, categories: ["kept", "new"] }
        expect(await promoted({}, changed)).toEqual({ ...changed, onHold: undefined })
    })

    it("keeps what was changed here since the account last showed it", async () => {
        const own = { rating: 4, categories: ["old", "kept", "mine"], updatedAt: 9000 }
        const there = { rating: 2, onHold: true as const, categories: ["old", "kept"] }
        expect(await promoted(own, there)).toEqual({ rating: 4, onHold: true, categories: ["old", "kept", "mine"] })
    })
})

describe("foldMovedTitle", () => {
    it("waits for a visit that is being recorded on the old id and takes what it wrote", async () => {
        await db.manga.bulkPut([manga(FROM_ID, DETECTED), manga(TO_ID, FOLLOWED)])
        let written = () => {}
        const visit = holdPromotion(DETECTED, async () => {
            await new Promise<void>(done => (written = done))
            await chapter(FROM_ID, DETECTED, `${FROM_ID}:ext:ch-3`, 3)
            await read(FROM_ID, `${FROM_ID}:ext:ch-3`)
        })
        const fold = foldMovedTitle(FROM_ID, TO_ID)
        await new Promise(done => setTimeout(done, 20))
        expect(await db.manga.get(FROM_ID)).toBeDefined()
        written()
        await Promise.all([visit, fold])

        expect((await db.manga.toArray()).map(row => row.id)).toEqual([TO_ID])
        expect((await db.progress.toArray()).map(p => [p.mangaId, p.completed])).toEqual([[TO_ID, true]])
    })

    it("changes nothing when one of the two is gone", async () => {
        const row = manga(FROM_ID, DETECTED)
        await db.manga.put(row)
        await foldMovedTitle(FROM_ID, TO_ID)
        expect(await db.manga.toArray()).toEqual([row])
    })
})
