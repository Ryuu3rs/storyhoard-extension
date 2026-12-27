import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it } from "vitest"
import { db, trackTitles, type LibraryManga } from "../db/database"
import { foldMovedTitle, mergeMangaRecords, promoteDetectedManga } from "./library"
import { mergeSyncedManga, replacedStatusOf, saveSyncShadow, type SyncShadow } from "./shadows"

const SITE = "one.example"
const HERE = `${SITE}:manga:garden`
const DETECTED = `detected:${HERE}`
const MISTAKE = "two.example:manga:harbor"
const RIGHT = "two.example:manga:garden"
const REPLACED = { status: "reading", at: 5, until: 9 }

const put = (id: string, more: Partial<LibraryManga> = {}) =>
    trackTitles([id], () =>
        db.manga.put({
            id,
            title: "Quiet Garden",
            normalizedTitle: "quiet garden",
            authors: [],
            status: "ongoing",
            addedAt: 1,
            updatedAt: 1,
            sourceId: id.split(":manga:")[0]!,
            sourceMangaId: id.split(":manga:")[1]!,
            mangaUrl: `https://${SITE}/manga/garden`,
            sourceUrl: `https://${SITE}/manga/garden/chapter-1`,
            readingStatus: "paused",
            ...more
        })
    )
const shadow = (clientId: string, more: Partial<SyncShadow> = {}) =>
    ({ clientId, title: "Quiet Garden", readingStatus: "paused", ...more }) as SyncShadow
const toldOfMistake = { accountPlace: MISTAKE, listedPlace: MISTAKE, replacedStatus: REPLACED }
const titleHere = () => db.manga.get(HERE)

beforeEach(() => Promise.all(db.tables.map(table => table.clear())))

describe("what sync noted of a title that got another id", () => {
    beforeEach(async () => {
        await put(DETECTED, { formerIds: [MISTAKE] })
        await saveSyncShadow(shadow(DETECTED, toldOfMistake))
    })
    const withOneThere = async (accountPlace: string) => {
        await put(HERE)
        await saveSyncShadow(shadow(HERE, { accountPlace }))
    }
    const moves = {
        "as its site was added": () => promoteDetectedManga(`detected:${SITE}`, SITE),
        "as another device moved it": () => foldMovedTitle(DETECTED, HERE)
    }

    it.each(Object.entries(moves))("goes to the one there, %s", async (_, move) => {
        await withOneThere(RIGHT)
        await move()
        const kept = await db.syncShadow.get(HERE)
        expect(kept).toMatchObject({ accountPlace: RIGHT, listedPlace: RIGHT, replacedStatus: REPLACED })
        expect((await titleHere())?.formerIds).toContain(RIGHT)
        expect((await titleHere())?.formerIds).not.toContain(MISTAKE)
    })

    it.each(Object.entries(moves))("keeps a place the account still names, %s", async (_, move) => {
        await withOneThere(MISTAKE)
        await move()
        expect((await titleHere())?.formerIds).toContain(MISTAKE)
        expect(await db.syncShadow.get(HERE)).toMatchObject({ accountPlace: MISTAKE, listedPlace: MISTAKE })
    })

    it("does not make an old status the replaced one of a title with another status", async () => {
        await withOneThere(RIGHT)
        await saveSyncShadow(shadow(HERE, { accountPlace: RIGHT, readingStatus: "dropped" }))
        await foldMovedTitle(DETECTED, HERE)
        expect((await db.syncShadow.get(HERE))?.replacedStatus).toBeUndefined()
    })

    it("tells of the moved title until the account has shown that one", async () => {
        await promoteDetectedManga(`detected:${SITE}`, SITE)
        expect(await replacedStatusOf((await titleHere())!)).toEqual(REPLACED)
        await mergeSyncedManga(
            HERE,
            shadow(HERE, { accountPlace: RIGHT }),
            () => ({}),
            await db.syncShadow.get(DETECTED)
        )
        expect((await titleHere())?.formerIds).toEqual([DETECTED, RIGHT])
        expect(await db.syncShadow.get(HERE)).toMatchObject({ accountPlace: RIGHT, listedPlace: RIGHT })
    })
})

it("both stay when another title is merged into the one they are of", async () => {
    await put(HERE, { formerIds: [MISTAKE] })
    await put("three.example:manga:garden")
    await saveSyncShadow(shadow(HERE, toldOfMistake))
    await mergeMangaRecords(HERE, ["three.example:manga:garden"])
    expect(await db.syncShadow.get(HERE)).toMatchObject(toldOfMistake)
})
