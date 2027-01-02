import "fake-indexeddb/auto"
import type { ChapterRecord } from "@amr/contracts"
import { beforeEach, describe, expect, it } from "vitest"
import { db, type LibraryManga } from "../db/database"
import { mergeMangaRecords } from "./library"

// Which address the read chapter has once two copies of a series on one site are merged.
const SITE = "reader.example"
const HOST = `https://${SITE}`
type Copy = { path: string; read?: number; readAt?: string; at?: number; rows?: [number, string][]; site?: string }

async function add(id: string, { path, read, readAt, at = 1_000, rows = [], site = SITE }: Copy) {
    const mangaUrl = `${HOST}${path}`
    await db.manga.put({
        id,
        sourceId: site,
        sourceMangaId: id,
        title: "Quiet Garden",
        normalizedTitle: "quiet garden",
        mangaUrl,
        sourceUrl: mangaUrl,
        status: "unknown",
        addedAt: 1,
        updatedAt: at,
        ...(read === undefined ? {} : { lastReadChapterNumber: read, lastReadAt: at }),
        ...(readAt ? { lastReadChapterUrl: `${HOST}${readAt}` } : {})
    } as LibraryManga)
    await db.chapters.bulkPut(
        rows.map(
            ([sortKey, address]) =>
                ({
                    id: `${id}:${address}`,
                    mangaId: id,
                    sourceId: site,
                    sourceChapterId: address,
                    title: `Chapter ${sortKey}`,
                    sortKey,
                    url: `${HOST}${address}`
                }) as ChapterRecord
        )
    )
}

const merged = async (options = {}) => {
    await mergeMangaRecords("kept", ["gone"], { placedAt: 5_000, ...options })
    const { mangaUrl, lastReadChapterId, lastReadChapterNumber, lastReadChapterUrl } = (await db.manga.get("kept"))!
    return {
        at: mangaUrl?.slice(HOST.length),
        id: lastReadChapterId,
        read: lastReadChapterNumber,
        url: lastReadChapterUrl?.slice(HOST.length)
    }
}

const [OLD, NEW] = ["/manga/quiet-garden", "/manga/quiet-garden_142"]
const YES = { keepsAddress: true }

describe("the read address of merged copies", () => {
    beforeEach(async () => {
        await Promise.all([db.manga.clear(), db.chapters.clear()])
    })

    const readOld = { path: OLD, read: 30, readAt: `${OLD}/30` }

    it("takes number, id and address from the one row with the number", async () => {
        await add("kept", {
            path: NEW,
            rows: [
                [29, `${NEW}/29`],
                [30, `${NEW}/30`],
                [30.5, `${NEW}/30-5`]
            ]
        })
        await add("gone", readOld)
        expect(await merged(YES)).toEqual({ at: NEW, id: `kept:${NEW}/30`, read: 30, url: `${NEW}/30` })
    })

    it("does not take a half chapter for the one that was read", async () => {
        await add("kept", {
            path: NEW,
            rows: [
                [29.5, `${NEW}/29-5`],
                [30.5, `${NEW}/30-5`]
            ]
        })
        await add("gone", readOld)
        expect(await merged(YES)).toMatchObject({ read: 30, url: undefined })
    })

    it("does not choose between two chapters with the number", async () => {
        await add("kept", {
            path: NEW,
            rows: [
                [30, `${NEW}/en/30`],
                [30, `${NEW}/fr/30`]
            ]
        })
        await add("gone", readOld)
        expect(await merged(YES)).toMatchObject({ read: 30, url: undefined })
    })

    it.each([
        ["/tale", "under another address"],
        ["/", "under the site itself"]
    ])("keeps an address the title lists itself: the other copy at %s, %s", async path => {
        await add("kept", { path: "/manga/tale", read: 8, readAt: "/tale/8", rows: [[8, "/tale/8"]] })
        await add("gone", { path, read: 3, readAt: "/tale/3" })
        expect(await merged(YES)).toMatchObject({ at: "/manga/tale", read: 8, url: "/tale/8" })
    })

    it("keeps the address with the number when the title follows the copy without it", async () => {
        await add("kept", { path: NEW, read: 8, readAt: `${NEW}/8`, at: 1_000 })
        await add("gone", { path: OLD, read: 5, readAt: `${OLD}/5`, at: 2_000 })
        expect(await merged()).toMatchObject({ at: OLD, read: 8, url: `${NEW}/8` })
    })
})
