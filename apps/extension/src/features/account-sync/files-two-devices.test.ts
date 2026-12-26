import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord } from "@amr/contracts"
import { sourceRegistry } from "@amr/sources"
import type { LibraryManga } from "../../core/db/database"
import { accountAnswer, FakeAccount } from "../../test-support/fake-account"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { importAs0353 } from "../../test-support/import-as-0353"

// Two devices of one account that import files, restore, move titles and add from Discover, in shuffled orders.

vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    listChaptersForSource: vi.fn(),
    listChaptersBySource: vi.fn(async () => [])
}))
vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()

let account: FakeAccount
vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const answer = accountAnswer(account, new URL(input instanceof Request ? input.url : String(input)), init)
        return answer === undefined ? new Response("", { status: 404 }) : Response.json(answer)
    })
)

const { _resetProtectedStoreForTests, getProtected, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { recordMetadataLookup } = await import("../../core/repositories/titles")
const { recordMirrorVersions } = await import("../titles/work-versions")
const { titleSourcesHandlers } = await import("../titles/handlers")
const { runAccountSync } = await import("./account-handlers")
const { importHandlers } = await import("../imports/handlers")
const { libraryHandlers } = await import("../library/handlers")
const { saveProgress } = await import("../../core/repositories/progress")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")
const { listChaptersForSource } = await import("../sources/sources")
const { carryDetectedTitlesOver } = await import("../sources/add-source-handlers")
const ctx = { sender: {} as never }

type Device = { tables: Record<string, unknown[]>; storage: Record<string, unknown>; profile: unknown }
const newDevice = (): Device => ({
    tables: {},
    storage: {},
    profile: {
        token: "weeb_test_token_1234567890",
        userId: "u1",
        invalid: false,
        lastPushAt: 0,
        lastSyncAt: 0,
        autoSync: true
    }
})
const later = () => vi.setSystemTime(Date.now() + 1000)

async function on<T>(device: Device, act: () => Promise<T>): Promise<T> {
    for (const table of db.tables) {
        await table.clear()
        await table.bulkPut(device.tables[table.name] ?? [])
    }
    await setProtected("account", device.profile)
    await fakeBrowser.storage.local.clear()
    await fakeBrowser.storage.local.set(device.storage)
    later()
    try {
        return await act()
    } finally {
        for (const table of db.tables) device.tables[table.name] = await table.toArray()
        device.storage = await fakeBrowser.storage.local.get()
        device.profile = await getProtected("account")
    }
}
const sync = (device: Device) =>
    on(device, async () => {
        expect((await runAccountSync()).syncProblem).toBeUndefined()
    })

const ID = "old:manga:moon"
const NUMBER = 77
const at = (site: string, page = "") => `https://${site}.example/moon${page}`
const title: LibraryManga = {
    id: ID,
    title: "Moon Garden",
    normalizedTitle: "moon garden",
    authors: [],
    status: "ongoing",
    addedAt: 1000,
    updatedAt: 1000,
    sourceId: "old",
    sourceMangaId: "moon",
    sourceUrl: at("old", "/10"),
    mangaUrl: at("old"),
    latestChapterId: "old:10",
    latestChapterNumber: 10,
    lastReadChapterId: "old:5",
    lastReadChapterNumber: 5,
    lastReadChapterUrl: at("old", "/5"),
    lastReadAt: 1500,
    notes: "mine",
    rating: 4
}
const chapters = (site: string, last: number): ChapterRecord[] =>
    Array.from({ length: last }, (_, i) => ({
        id: `${site}:${i + 1}`,
        mangaId: ID,
        sourceId: site,
        title: `Chapter ${i + 1}`,
        url: at(site, `/${i + 1}`),
        sortKey: i + 1
    }))
// Some sources file their chapters under their own id of the series, whatever title was moved there.
let isUnderOwnId = false
const listing = (site: string, last: number, first = 1) => {
    const rows = chapters(site, last).slice(first - 1)
    return isUnderOwnId ? rows.map(row => ({ ...row, mangaId: `${site}:manga:moon` })) : rows
}

// Another reader's file with the title from two sites, the note and the tag on the copy read less far.
const readerFile = btoa(
    JSON.stringify({
        version: 2,
        mangas: [
            { manga: ["/a", "Moon Garden", 1, 0, 0], track: [{ s: 2, r: NUMBER, l: 7 }] },
            { manga: ["/b", "Moon Garden", 1, 0, 0], categories: ["Lent out"] }
        ]
    })
)
let backup: unknown

const moveTo = async (site: string, last: number, first = 1) => {
    vi.mocked(listChaptersForSource).mockResolvedValue(listing(site, last, first) as never)
    const page = { mangaId: ID, sourceId: site, sourceMangaId: "moon", mangaUrl: at(site) }
    await libraryHandlers["library:switch"]!({ type: "library:switch", ...page }, ctx)
}
const steps = {
    move: () => moveTo("new", 12),
    restore: () => dataSyncSettingsHandlers["data:import"]!({ type: "data:import", envelope: backup } as never, ctx),
    importReader: () =>
        importHandlers["import:reader"]!(
            { type: "import:reader", format: "tachiyomi-json", dataB64: readerFile, preview: false },
            ctx
        ),
    lookUp: () => recordMetadataLookup(ID, { anilistId: NUMBER }, Date.now()),
    // The site the title is on here, as Discover shows it.
    addAgain: async () => {
        const { sourceId, mangaUrl } = (await db.manga.get(ID))!
        const added = await libraryHandlers["library:add"]!(
            { type: "library:add", sourceId, sourceMangaId: "moon", mangaUrl: mangaUrl!, title: "Moon Garden" },
            ctx
        )
        expect(added).toEqual({ added: false, mangaId: ID })
    }
}

function shuffled<T>(list: readonly T[], seed: number): T[] {
    let state = seed * 2_654_435_761
    const next = () => (state = (state * 48_271 + 11) % 2_147_483_647) / 2_147_483_647
    return list
        .map(item => ({ item, place: next() }))
        .sort((a, b) => a.place - b.place)
        .map(({ item }) => item)
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(1_800_000_000_000)
    await db.delete()
    await db.open()
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    account = new FakeAccount()
    isUnderOwnId = false
})
afterEach(() => {
    vi.useRealTimers()
})

async function twoDevices(): Promise<[Device, Device]> {
    const a = newDevice()
    const b = newDevice()
    await on(a, async () => {
        await db.manga.put(title)
        await db.sourceLinks.put({
            mangaId: ID,
            sourceId: "old",
            sourceMangaId: "moon",
            url: at("old"),
            addedAt: 1000,
            updatedAt: 1000
        })
        await db.chapters.bulkPut(chapters("old", 10))
        backup = structuredClone(await dataSyncSettingsHandlers["data:export"]!({ type: "data:export" }, ctx))
    })
    await sync(a)
    await sync(b)
    for (const device of [a, b]) {
        await on(device, async () => {
            await recordMirrorVersions(ID, [{ sourceId: "third", sourceMangaId: "moon", url: at("third") }])
            await titleSourcesHandlers["title:source-prefer"]!(
                { type: "title:source-prefer", mangaId: ID, sourceId: "third" },
                ctx
            )
        })
    }
    return [a, b]
}

describe("files, moves and adds on two devices of one account", { timeout: 30_000 }, () => {
    it.each(Array.from({ length: 24 }, (_, i) => i + 1))("lose nothing in shuffled order %i", async seed => {
        isUnderOwnId = seed > 12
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
            account = new FakeAccount()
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
            await on(a, async () => {
                backup = structuredClone(await dataSyncSettingsHandlers["data:export"]!({ type: "data:export" }, ctx))
            })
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

    // What was read goes by the chapters of the site a title is on. Up to version 0.35.3 a move left it with chapters
    // that had no row any more, as in every other order here, and a copy taken there brought it in a second time, as on
    // the second device in the later orders. Both are updated in the end. In the last orders both are updated from the
    // start, and the third site, where they go too, lists only its newest chapters. From the 97th on every site files its
    // chapters under its own id of the series, and from the 129th on the second device leaves them there until the end.
    it.each(Array.from({ length: 160 }, (_, i) => i + 1))(
        "what was read counts once and keeps its number, however often they move it and take copies (%i)",
        async seed => {
            const isShort = seed > 64 && seed <= 128
            isUnderOwnId = seed > 96
            const isLeftThere = seed > 128
            const isAsBefore = !isShort && !isLeftThere && seed % 2 === 0
            const isOneOlder = !isShort && seed > 32
            const [a, b] = await twoDevices()
            const readAt = new Map<number, number>()
            const copies: unknown[] = []
            const read = (number: number) => async () => {
                const { sourceId } = (await db.manga.get(ID))!
                // The account sends no chapters, so the visit is the first to store this one here.
                const row = chapters(sourceId, number).at(-1)!
                if (!(await db.chapters.get(row.id))) await db.chapters.put(row)
                const updatedAt = Date.now()
                readAt.set(updatedAt, number)
                const page = { pageIndex: 0, pageCount: 1, completed: true }
                await saveProgress({ mangaId: ID, chapterId: `${sourceId}:${number}`, ...page, updatedAt })
            }
            const share = async () => {
                copies.push(
                    structuredClone(await dataSyncSettingsHandlers["data:export"]!({ type: "data:export" }, ctx))
                )
            }
            const take = async () => {
                const envelope = copies.at(-1)
                if (envelope)
                    await dataSyncSettingsHandlers["data:import"]!({ type: "data:import", envelope } as never, ctx)
            }
            const takeAsBefore = async () => {
                if (copies.length > 0) await importAs0353(copies.at(-1))
            }
            const moveAsBefore = async () => {
                const [progress, events] = [await db.progress.toArray(), await db.historyEvents.toArray()]
                await steps.move()
                await db.progress.clear()
                await db.progress.bulkPut(progress)
                await db.historyEvents.bulkPut(events)
                if (isLeftThere) {
                    await db.chapters.where({ mangaId: ID, sourceId: "new" }).modify({ mangaId: "new:manga:moon" })
                }
            }
            const moveBack = () => moveTo("old", 10)
            const moveToShort = () => moveTo("third", 12, 5)
            const tryAnother = async () => {
                const rows = isShort ? listing("third", 12, 5) : listing("third", 9)
                vi.mocked(listChaptersForSource).mockResolvedValue(rows as never)
                const page = { mangaId: ID, sourceId: "third", sourceMangaId: "moon", mangaUrl: at("third") }
                const changed = await titleSourcesHandlers["title:source-change"]!(
                    { type: "title:source-change", ...page },
                    ctx
                )
                const { backupId } = changed as { backupId: number }
                await take()
                await titleSourcesHandlers["title:source-undo"]!(
                    { type: "title:source-undo", mangaId: ID, backupId },
                    ctx
                )
            }
            const move = isAsBefore ? moveAsBefore : steps.move
            const everyone = [share, share, take, take, take]
            const isBack = isLeftThere || seed % 3 === 0
            const onA = [read(1), read(2), read(3), move, ...(isBack ? [moveBack] : []), ...everyone]
            const movesToo = isLeftThere || seed % 4 < 2
            const onB = isOneOlder
                ? [share, share, takeAsBefore, takeAsBefore, takeAsBefore, ...(movesToo ? [moveAsBefore] : [])]
                : [tryAnother, ...(movesToo ? [move] : []), ...everyone]
            onB.push(read(4), read(5), read(6))
            if (isShort) {
                onA.push(moveToShort)
                onB.push(moveToShort, moveBack)
            }
            const work = [
                ...onA.map(step => () => on(a, step)),
                ...onB.map(step => () => on(b, step)),
                ...[a, b].map(device => () => sync(device))
            ]
            for (const act of shuffled<() => Promise<unknown>>(work, seed)) await act()
            for (const [from, to] of [
                [a, b],
                [b, a],
                [a, b],
                [b, a]
            ] as const) {
                await on(from, share)
                await on(to, take)
                await on(to, take)
            }

            const isOnce = async () => {
                const numbers = new Map((await db.chapters.toArray()).map(chapter => [chapter.id, chapter.sortKey]))
                const events = (await db.historyEvents.toArray()).filter(event => event.type === "completed")
                expect(events.map(event => event.occurredAt).sort()).toEqual([...readAt.keys()].sort())
                for (const { chapterId, occurredAt } of events) {
                    const number =
                        numbers.get(chapterId) ?? (isAsBefore || isOneOlder ? readAt.get(occurredAt) : undefined)
                    expect(number).toBe(readAt.get(occurredAt))
                }
                const stats = await libraryHandlers["stats:get"]!({ type: "stats:get" }, ctx)
                expect(stats).toMatchObject({ completedChapters: 6 })
            }
            for (const device of [a, b]) await on(device, isOnce)
            if (!isShort) return
            for (const device of [a, b]) {
                await on(device, async () => {
                    await moveBack()
                    await isOnce()
                    expect((await db.progress.toArray()).map(mark => mark.chapterId)).toEqual(
                        [1, 2, 3, 4, 5, 6].map(number => `old:${number}`)
                    )
                    const listed = new Set((await db.chapters.toArray()).map(chapter => chapter.sourceId))
                    expect([...listed]).toEqual(["old"])
                })
            }
        }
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
