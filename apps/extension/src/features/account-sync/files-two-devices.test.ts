import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { sourceRegistry } from "@amr/sources"
import {
    account,
    at,
    chapters,
    ctx,
    filesUnderOwnId,
    ID,
    listing,
    newAccount,
    newDevice,
    NUMBER,
    on,
    readsCountOnce,
    shuffled,
    steps,
    sync,
    takeBackup,
    title,
    twoDevices,
    type Device
} from "../../test-support/files-on-two-devices"

const { db } = await import("../../core/db/database")
const { saveProgress } = await import("../../core/repositories/progress")
const { libraryHandlers } = await import("../library/handlers")
const { titleSourcesHandlers } = await import("../titles/handlers")
const { listChaptersForSource } = await import("../sources/sources")
const { carryDetectedTitlesOver } = await import("../sources/add-source-handlers")

describe("files, moves and adds on two devices of one account", { timeout: 30_000 }, () => {
    it.each(Array.from({ length: 24 }, (_, i) => i + 1))("lose nothing in shuffled order %i", async seed => {
        filesUnderOwnId(seed > 12)
        const [a, b] = await twoDevices()
        const work = [a, b].flatMap(device => [
            ...Object.values(steps).map(step => () => on(device, async () => void (await step()))),
            () => sync(device),
            () => sync(device)
        ])
        for (const act of shuffled(work, seed)) await act()
        for (const device of [a, b, a, b]) await sync(device)

        for (const device of [a, b]) {
            await on(device, async () => {
                const rows = await db.manga.toArray()
                expect(rows.map(row => row.id)).toEqual([ID])
                const [row] = rows
                expect(row).toMatchObject({
                    sourceId: "new",
                    mangaUrl: at("new"),
                    anilistId: NUMBER,
                    notes: "mine",
                    rating: 4,
                    categories: ["Lent out"],
                    lastReadChapterNumber: 7
                })
                expect(await db.sourceLinks.get(ID)).toMatchObject({ sourceId: "new", url: at("new") })
                const listed = new Set((await db.chapters.toArray()).map(chapter => chapter.sourceId))
                expect([...listed]).toEqual(["new"])
                const sources = await titleSourcesHandlers["title:sources"]!(
                    { type: "title:sources", mangaId: ID },
                    ctx
                )
                expect(sources).toMatchObject({ preferredSourceId: "third" })
            })
        }
    })

    const onB = {
        tag: () =>
            libraryHandlers["library:categories"]!({ type: "library:categories", mangaId: ID, categories: ["B"] }, ctx),
        drop: () => libraryHandlers["library:status"]!({ type: "library:status", mangaId: ID, status: "dropped" }, ctx)
    }
    const seen = (device: Device) =>
        on(device, async () => {
            const row = await db.manga.get(ID)
            const link = await db.sourceLinks.get(ID)
            const listed = new Set((await db.chapters.toArray()).map(chapter => chapter.sourceId))
            return { ...row, manualTracking: row?.manualTracking === true, link: link?.sourceId, listed: [...listed] }
        })
    // Nothing goes back and forth once both have synced.
    const settle = async (a: Device, b: Device) => {
        for (const device of [a, b, a, b, a, b]) await sync(device)
        const { seq } = account
        for (const device of [a, b, a, b]) await sync(device)
        expect(account.seq).toBe(seq)
    }

    // Whether a title is left out of the checks goes with the site it is on. A title on no site takes the site another
    // device has for it, and its checks.
    it.each(Array.from({ length: 16 }, (_, i) => i + 1))(
        "a site a file gives a title on one device is checked there, and on the other one, which had none (%i)",
        async seed => {
            await twoDevices()
            newAccount()
            const [a, b] = [newDevice(), newDevice()]
            const {
                sourceMangaId: _page,
                mangaUrl: _url,
                latestChapterId: _latest,
                latestChapterNumber: _number,
                lastReadChapterId: _read,
                ...plain
            } = title
            await on(a, async () => {
                const fromDiscover = { sourceId: "anilist.co", sourceUrl: "https://anilist.co/manga/77" }
                await db.manga.put({ ...plain, ...fromDiscover, anilistId: NUMBER, manualTracking: true })
            })
            await sync(a)
            await sync(b)
            const work = [
                () => on(a, steps.restore),
                () => on(b, onB.tag),
                () => on(b, onB.drop),
                ...[a, b, a, b].map(device => () => sync(device))
            ]
            for (const act of shuffled<() => Promise<unknown>>(work, seed)) await act()
            await settle(a, b)
            const both = { notes: "mine", rating: 4, categories: ["B"], readingStatus: "dropped" }
            const checked = { ...both, sourceId: "old", manualTracking: false, link: "old", latestChapterNumber: 10 }
            expect(await seen(a)).toMatchObject({ ...checked, listed: ["old"] })
            expect(await seen(b)).toMatchObject({ ...checked, listed: [] })
        }
    )

    it.each(Array.from({ length: 16 }, (_, i) => i + 1))(
        "a file from the device that moved the title moves it on the other one too (%i)",
        async seed => {
            const [a, b] = await twoDevices()
            await on(a, steps.move)
            await on(a, takeBackup)
            const work = [
                () => on(b, steps.restore),
                () => on(b, onB.tag),
                () => on(b, onB.drop),
                ...[a, b, a, b].map(device => () => sync(device))
            ]
            for (const act of shuffled<() => Promise<unknown>>(work, seed)) await act()
            await settle(a, b)
            for (const device of [a, b]) {
                expect(await seen(device)).toMatchObject({
                    sourceId: "new",
                    mangaUrl: at("new"),
                    link: "new",
                    listed: ["new"],
                    manualTracking: false,
                    latestChapterNumber: 12,
                    lastReadChapterNumber: 5,
                    categories: ["B"],
                    readingStatus: "dropped",
                    notes: "mine",
                    rating: 4
                })
            }
        }
    )

    // Orders 65 to 160 are in the file beside this one.
    it.each(Array.from({ length: 64 }, (_, i) => i + 1))(
        "what was read counts once and keeps its number, however often they move it and take copies (%i)",
        readsCountOnce
    )
})

// One device tries another site for a title of a site that is not added, reads there a chapter its own site lacks and
// undoes the change. Both devices add the site at some point, which gives the title its id there.
describe("a site added after a change of source was undone", { timeout: 30_000 }, () => {
    const DETECTED = "detected:old.example"
    beforeEach(() => {
        sourceRegistry.register({
            manifest: {
                id: "old",
                name: "Old",
                domains: ["old.example"],
                languages: ["en"],
                capabilities: ["chapters"]
            },
            match: (url: URL) => (url.hostname === "old.example" ? "chapter" : "none"),
            parseMangaUrl: () => ({ sourceMangaId: "moon", mangaUrl: at("old") }),
            listChapters: async () => []
        } as never)
    })
    afterEach(() => sourceRegistry.unregister("old"))

    it.each(Array.from({ length: 40 }, (_, i) => i + 1))(
        "leaves every chapter with the site it was read on, on both (%i)",
        async seed => {
            const [a, b] = [newDevice(), newDevice()]
            const detected = `${DETECTED}:manga:moon`
            const { lastReadChapterId: _id, lastReadChapterNumber: _n, lastReadChapterUrl: _url, ...unread } = title
            await on(a, async () => {
                await db.manga.put({ ...unread, id: detected, sourceId: DETECTED })
                const link = { sourceMangaId: "moon", url: at("old"), addedAt: 1000, updatedAt: 1000 }
                await db.sourceLinks.put({ ...link, mangaId: detected, sourceId: DETECTED })
            })
            await sync(a)
            await sync(b)
            const own = async () => {
                const [row, another] = await db.manga.toArray()
                expect(another).toBeUndefined()
                return row!
            }
            const read = async (site: string, number: number) => {
                const { id: mangaId, sourceId } = await own()
                const row = { ...chapters(site, number).at(-1)!, mangaId, sourceId }
                if (!(await db.chapters.get(row.id))) await db.chapters.put(row)
                const page = { pageIndex: 0, pageCount: 1, completed: true, updatedAt: Date.now() }
                await saveProgress({ mangaId, chapterId: row.id, ...page })
            }
            const tryAnother = async () => {
                const { id: mangaId } = await own()
                vi.mocked(listChaptersForSource).mockResolvedValue(listing("third", 12, 8) as never)
                const page = { mangaId, sourceId: "third", sourceMangaId: "moon", mangaUrl: at("third") }
                const change = { type: "title:source-change", ...page } as const
                const { backupId } = (await titleSourcesHandlers["title:source-change"]!(change, ctx)) as any
                await read("third", 11)
                await titleSourcesHandlers["title:source-undo"]!({ type: "title:source-undo", mangaId, backupId }, ctx)
            }
            const addSite = async () => void (await carryDetectedTitlesOver(new URL(at("old", "/1")), "old"))
            const work = [
                ...[() => read("old", 1), () => read("old", 2), tryAnother, addSite].map(step => () => on(a, step)),
                ...[() => read("old", 3), () => read("old", 4), addSite].map(step => () => on(b, step)),
                ...[a, b, a, b].map(device => () => sync(device))
            ]
            for (const act of shuffled<() => Promise<unknown>>(work, seed)) await act()
            for (const device of [a, b, a, b]) await sync(device)

            for (const [device, numbers] of [
                [a, [1, 2, 11]],
                [b, [3, 4]]
            ] as const) {
                await on(device, async () => {
                    expect(await own()).toMatchObject({
                        id: "old:manga:moon",
                        sourceId: "old",
                        lastReadChapterNumber: 11
                    })
                    const rows = await db.chapters.toArray()
                    expect(rows.map(row => `https://${row.sourceId}.example`)).toEqual(
                        rows.map(row => new URL(row.url).origin)
                    )
                    const byId = new Map(rows.map(row => [row.id, row.sortKey]))
                    const events = (await db.historyEvents.toArray()).filter(event => event.type === "completed")
                    expect(events.map(event => byId.get(event.chapterId)).sort((x, y) => x! - y!)).toEqual(numbers)
                    const stats = await libraryHandlers["stats:get"]!({ type: "stats:get" }, ctx)
                    // With the last chapter that was read on either device.
                    expect(stats).toMatchObject({ completedChapters: 3 })
                })
            }
        }
    )
})
