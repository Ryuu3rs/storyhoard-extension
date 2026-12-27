import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { movedSites } from "../../test-support/moved-sites"

vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../../settings", async importOriginal => ({
    ...(await importOriginal<typeof import("../../settings")>()),
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true, updateIntervalMinutes: 720 })
}))
vi.mock("../sources/site-approvals", () => ({
    approveSiteOrigins: vi.fn(),
    forgetSiteOrigins: vi.fn(),
    onSiteApprovalsChanged: () => () => {},
    noteSiteAccess: async () => {},
    holdsChosenAccess: async () => true
}))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))
for (const level of ["info", "warn", "debug"] as const) vi.spyOn(console, level).mockImplementation(() => {})

const { addSite, capture, changeSource, chapterOf, db, linkTo, pageOf, putTitle, reset, stored } = await movedSites()
const { libraryHandlers } = await import("../library/handlers")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")
const { createBackup, exportDatabase, importTitleFromBackup } = await import("../../core/repositories/backups")
const { addSyncedManga } = await import("../../core/repositories/shadows")
const { givePlacesToLaterTitle, noteRemovedPlaces } = await import("../../core/repositories/removed-places")
const { updatesSourcesHandlers } = await import("../updates/handlers")
const { noteVisit, takeVisit } = await import("./unrecorded-visits")
const { forgetPendingForOtherAccount } = await import("../account-sync/account")
const { setProtected } = await import("../../core/protected-store")
const { userSourcesReady } = await import("../../background/user-sources-ready")

const [ONE, TWO, THREE] = ["one.example", "two.example", "three.example"] as const
const A = `${ONE}:manga:quiet-garden`
type Place = readonly [host: string, series: string]
const HOME: Place = [ONE, "quiet-garden"]
const SECOND: Place = [TWO, "garden"]
const THIRD: Place = [THREE, "g"]
const PLACES = [HOME, SECOND, THIRD]
const idOf = (place: Place) => place.join(":manga:")
const NOTES = "removedTitlePlaces"

const asks = (handlers: object, request: { type: string }) =>
    (handlers as Record<string, (request: never, context: never) => Promise<unknown>>)[request.type]!(
        request as never,
        { sender: {} } as never
    )
const remove = (mangaId = A) => asks(libraryHandlers, { type: "library:remove", mangaId } as never)
const read = ([host, series]: Place, number: number) => capture(chapterOf(host, series, number))
const titles = () => db.manga.toArray()

// Reads on at every place in turn: all of it has to land on the one title there is.
async function readsOnEverywhere(from = 20) {
    const [title] = await titles()
    for (const [i, place] of PLACES.entries()) {
        await read(place, from + i)
        expect((await titles()).map(row => [row.id, row.lastReadChapterNumber])).toEqual([[title!.id, from + i]])
    }
}

beforeEach(async () => {
    await reset()
    for (const [host] of PLACES) addSite(host)
    await putTitle(A, ONE, "quiet-garden", 5)
    await changeSource(A, ...SECOND)
    await read(SECOND, 6)
    await changeSource(A, ...THIRD)
    await read(THIRD, 7)
})

describe("a title that was read at three places and is removed", () => {
    it.each(PLACES)("is one title again once it is read at %s, and has its places again", async (...first) => {
        await remove()
        await read(first, 8)
        const [title] = await titles()
        expect(title).toMatchObject({ id: idOf(first), sourceId: first[0], lastReadChapterNumber: 8 })
        expect(title!.formerIds?.toSorted()).toEqual(
            PLACES.filter(([host]) => host !== first[0])
                .map(idOf)
                .toSorted()
        )
        await readsOnEverywhere()
    })

    it.each([
        ["before", true],
        ["after", false]
    ])("is not a series that was only picked for it, read %s the title itself", async (_when, isFirst) => {
        const other: Place = [TWO, "iron-harbor"]
        await changeSource(A, ...other)
        await remove()
        if (isFirst) await read(other, 30)
        await read(HOME, 8)
        await read(other, 31)
        await read(THIRD, 9)
        expect((await titles()).map(row => [row.id, row.lastReadChapterNumber])).toEqual([
            [A, 9],
            [idOf(other), 31]
        ])
    })

    it("is one title when only its last read chapter says that it was read where it was last", async () => {
        await changeSource(A, THREE, "g-2")
        await db.manga.update(A, { lastReadChapterUrl: chapterOf(THREE, "g-2", 7) })
        await remove()
        await read([THREE, "g-2"], 8)
        await read(HOME, 9)
        expect(await titles()).toMatchObject([{ id: `${THREE}:manga:g-2`, lastReadChapterNumber: 9 }])
    })

    it("is one title when it had another id by then, and also when it is removed twice", async () => {
        const id = await linkTo(A, THREE, "g-3")
        await remove(id)
        await read(SECOND, 8)
        await remove(idOf(SECOND))
        await read(HOME, 9)
        await readsOnEverywhere()
        await read([THREE, "g-3"], 30)
        expect(await titles()).toMatchObject([{ id: A, lastReadChapterNumber: 30 }])
    })

    it("is one title when the whole library was cleared", async () => {
        await asks(libraryHandlers, { type: "library:clear" })
        await read(SECOND, 8)
        await readsOnEverywhere()
    })

    it("stays removed with every page of it that was open, and through an update check", async () => {
        for (const [i, [host, series]] of PLACES.entries()) await noteVisit(i, chapterOf(host, series, 2), false)
        await remove()
        for (const [i, [host, series]] of PLACES.entries()) {
            const url = chapterOf(host, series, 2)
            await capture(url, await takeVisit(i, url))
        }
        await asks(updatesSourcesHandlers, { type: "updates:check" })
        expect(await titles()).toEqual([])
        await read(SECOND, 8)
        await readsOnEverywhere()
    })

    describe("and comes back", () => {
        const file = async () => JSON.parse(JSON.stringify(await exportDatabase()))
        // Both read the added sites anew, and these are not stored.
        const rewrites = async (request: object) => {
            await asks(dataSyncSettingsHandlers, request as never)
            await userSourcesReady()
            for (const [host] of PLACES) addSite(host)
        }
        const imports = (envelope: unknown) => rewrites({ type: "data:import", envelope, resolutions: {} })

        it("by undo of the removal", async () => {
            const point = await createBackup("auto")
            await remove()
            await rewrites({ type: "data:backup:restore", id: point })
            await readsOnEverywhere()
            expect(stored.has(NOTES)).toBe(false)
        })

        it("alone from a restore point", async () => {
            const point = await createBackup("auto")
            await remove()
            await importTitleFromBackup(point, A)
            await readsOnEverywhere()
            expect(stored.has(NOTES)).toBe(false)
        })

        it("with a library file", async () => {
            const envelope = await file()
            await remove()
            await imports(envelope)
            await readsOnEverywhere()
            expect(stored.has(NOTES)).toBe(false)
        })

        it("with a file from before it moved", async () => {
            await reset()
            for (const [host] of PLACES) addSite(host)
            await putTitle(A, ONE, "quiet-garden", 5)
            const envelope = await file()
            await changeSource(A, ...SECOND)
            await read(SECOND, 6)
            await changeSource(A, ...THIRD)
            await read(THIRD, 7)
            await remove()
            await imports(envelope)
            await readsOnEverywhere()
        })

        it("from the account", async () => {
            const { formerIds: _places, ...row } = (await db.manga.get(A))!
            await remove()
            await addSyncedManga(row)
            await readsOnEverywhere()
            expect(stored.has(NOTES)).toBe(false)
        })

        it.each(PLACES)("by hand at %s", async (host, series) => {
            await remove()
            const added = { sourceId: host, sourceMangaId: series, mangaUrl: pageOf(host, series), title: "Garden" }
            await asks(libraryHandlers, { type: "library:add", ...added } as never)
            expect(await db.manga.count()).toBe(1)
            await readsOnEverywhere()
        })
    })

    it("is one title when the browser was closed before its note went, and it is removed again", async () => {
        await remove()
        const note = stored.get(NOTES)
        await read(SECOND, 8)
        stored.set(NOTES, note)
        await remove(idOf(SECOND))
        await read(THIRD, 9)
        await readsOnEverywhere()
    })

    it("does not take a place that is another title's by now", async () => {
        await remove()
        const other = `${THREE}:manga:harbor`
        await putTitle(other, THREE, "harbor", 1)
        await changeSource(other, ...SECOND)
        await read(HOME, 8)
        expect((await db.manga.get(A))?.formerIds).toEqual([idOf(THIRD)])
        await read(SECOND, 9)
        await read(THIRD, 10)
        expect((await titles()).map(row => [row.id, row.lastReadChapterNumber])).toEqual([
            [A, 10],
            [other, 9]
        ])
    })

    it("does not take a place another title was read at since", async () => {
        await remove()
        const other = `${THREE}:manga:harbor`
        await putTitle(other, THREE, "harbor", 1, { formerIds: [idOf(SECOND)] })
        await read(HOME, 8)
        expect((await db.manga.get(A))?.formerIds).toEqual([idOf(THIRD)])
    })
})

describe("two titles that were removed", () => {
    const [NOVEL_AT, COMIC_AT] = [`${ONE}:manga:garden-novel`, `${ONE}:manga:garden-comic`]
    const removeBoth = async (novelAt: Place, comicAt: Place) => {
        await db.manga.clear()
        await putTitle(NOVEL_AT, ONE, "garden-novel", 5, { formerIds: [idOf(novelAt)] })
        await putTitle(COMIC_AT, ONE, "garden-comic", 9, { formerIds: [idOf(comicAt)] })
        await remove(NOVEL_AT)
        await remove(COMIC_AT)
    }

    it("have one name on a site: the address says which one is back", async () => {
        const novelAt: Place = [TWO, "garden-a1b2c3d4"]
        await removeBoth(novelAt, [TWO, "garden-f6e5d4c3"])
        await read(novelAt, 6)
        await read([ONE, "garden-comic"], 10)
        expect((await titles()).map(row => [row.id, row.lastReadChapterNumber, row.formerIds])).toEqual([
            [COMIC_AT, 10, [`${TWO}:manga:garden-f6e5d4c3`]],
            [idOf(novelAt), 6, [NOVEL_AT]]
        ])
    })

    it("were both read at one place: nothing says which one is back there", async () => {
        await removeBoth(SECOND, SECOND)
        await read(SECOND, 6)
        await read([ONE, "garden-comic"], 10)
        await read([ONE, "garden-novel"], 11)
        expect((await titles()).map(row => [row.id, row.lastReadChapterNumber])).toEqual([
            [COMIC_AT, 10],
            [NOVEL_AT, 11],
            [idOf(SECOND), 6]
        ])
    })
})

describe("a title added after one that the account removed", () => {
    const gone = `${ONE}:manga:harbor`
    const isRemovedThere = async (at: number) => {
        await putTitle(gone, ONE, "harbor", 2, { formerIds: [`${THREE}:manga:harbor`] })
        const row = (await db.manga.get(gone))!
        await noteRemovedPlaces([row])
        await db.manga.delete(gone)
        await givePlacesToLaterTitle(row, at)
    }

    it.each([
        [50, [gone]],
        [150, undefined]
    ])("is that one at one of its places, only when it is the later (removed at %i)", async (at, places) => {
        await putTitle(`${THREE}:manga:harbor`, THREE, "harbor", 3, { addedAt: 100 })
        await isRemovedThere(at)
        expect((await db.manga.get(`${THREE}:manga:harbor`))?.formerIds).toEqual(places)
    })

    it("stays apart from another one the reader removed while both were here", async () => {
        await putTitle(idOf(THIRD), THREE, "g", 3, { addedAt: 100 })
        await remove()
        await isRemovedThere(50)
        expect((await db.manga.get(idOf(THIRD)))?.formerIds).toBeUndefined()
        await read(HOME, 8)
        expect(await db.manga.get(A)).toMatchObject({ lastReadChapterNumber: 8 })
    })
})

describe("the note of a removed title's places", () => {
    it("is kept for a title that has any, and goes once that is back", async () => {
        await putTitle(`${ONE}:manga:harbor`, ONE, "harbor", 1)
        await remove(`${ONE}:manga:harbor`)
        expect(stored.has(NOTES)).toBe(false)
        await remove()
        expect(Object.keys(stored.get(NOTES) as object)).toEqual([A])
        await read(SECOND, 8)
        expect(stored.has(NOTES)).toBe(false)
    })

    it("counts for nothing when the title was not removed after all", async () => {
        const { formerIds: _places, ...row } = (await db.manga.get(A))!
        stored.set(NOTES, { [A]: PLACES.map(idOf) })
        await db.manga.put(row)
        await addSyncedManga({ ...row, id: idOf(SECOND), sourceId: TWO, sourceMangaId: "garden" })
        expect((await titles()).map(title => title.formerIds)).toEqual([undefined, undefined])
        expect(stored.has(NOTES)).toBe(false)
    })

    it("is not taken along to another account", async () => {
        await remove()
        await setProtected("account", { token: "t", userId: "u1" })
        await forgetPendingForOtherAccount("u1")
        expect(stored.has(NOTES)).toBe(true)
        await forgetPendingForOtherAccount("u2")
        expect(stored.has(NOTES)).toBe(false)
        await setProtected("account", undefined)
    })

    it("does not grow without end", async () => {
        const many = Array.from({ length: 1005 }, (_, i) => `${ONE}:manga:n${i}`)
        await db.manga.bulkPut(
            many.map((id, i) => ({
                id,
                title: id,
                normalizedTitle: id,
                authors: [],
                status: "ongoing" as const,
                addedAt: 1,
                updatedAt: 1,
                sourceId: ONE,
                sourceMangaId: `n${i}`,
                sourceUrl: pageOf(ONE, `n${i}`),
                formerIds: [`${TWO}:manga:n${i}`]
            }))
        )
        await asks(libraryHandlers, { type: "library:clear" })
        await putTitle(A, ONE, "quiet-garden", 5, { formerIds: [idOf(SECOND)] })
        await remove()
        const noted = Object.keys(stored.get(NOTES) as object)
        expect(noted).toHaveLength(1000)
        expect(noted.at(-1)).toBe(A)
    })

    it.each([["a word"], [[1, 2]], [{ [A]: "no list", x: [4, null], y: ["nonsense"] }], [null]])(
        "that is damaged (%j) counts for nothing",
        async damaged => {
            await remove()
            stored.set(NOTES, damaged)
            await read(SECOND, 8)
            expect(await titles()).toMatchObject([{ id: idOf(SECOND), lastReadChapterNumber: 8 }])
            await remove(idOf(SECOND))
            expect(await titles()).toEqual([])
        }
    )
})
