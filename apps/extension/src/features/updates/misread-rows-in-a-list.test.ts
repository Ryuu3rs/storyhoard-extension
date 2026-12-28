import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { db } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { unreadChapterCount } from "../library/reading-status"
import { skipPauses } from "../../test-support/skip-pauses"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// Chapter rows 0.35.3 filed under a number it misread ("chapter-12-98765" as 12.98765), then the real update check on
// the site's list, which gives the right number. Only the network, the browser and the notification are faked.

skipPauses(4000)
storageReturnsCopies()
const notified = vi.fn()
vi.mock("./notifications", () => ({ notifyNewChapters: (...args: unknown[]) => notified(...args) }))
const yes = async () => true
vi.stubGlobal("browser", {
    ...fakeBrowser,
    permissions: { contains: yes, request: yes, remove: yes, getAll: async () => ({ origins: [] }) },
    tabs: { get: vi.fn(), query: async () => [], create: async () => Promise.reject(new Error("no tab")) },
    scripting: { executeScript: async () => [] },
    runtime: { getURL: (p: string) => `chrome-extension://id/${p}`, getManifest: () => ({ host_permissions: [] }) },
    action: { setBadgeBackgroundColor: yes, setBadgeText: yes },
    alarms: { create: vi.fn(), clear: vi.fn() }
})
let page = ""
vi.stubGlobal("fetch", async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input)
    const found = new URL(url).pathname.replace(/\/$/, "") === "/manga/demo"
    const response = found ? new Response(page, { status: 200 }) : new Response("gone", { status: 404 })
    return Object.defineProperty(response, "url", { value: url })
})

const { resyncStoredArchProfiles } = await import("../sources/arch-sources")
const { clearSourceResponseCaches } = await import("../sources/sources")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { captureChapter } = await import("../on-page/capture")
const { putChapters } = await import("../../core/repositories/chapters")
const { recordObservedChapters } = await import("../on-page/observed-chapter-list")
const { checkUpdates } = await import("./handlers")

const HOST = "reader.example"
const TITLE = `${HOST}:manga:demo`
const at = (tail: string) => `https://${HOST}/manga/demo/chapter-${tail}`
const FIELD = "[0-9]{1,6}(?:[._-][0-9]{1,6})?"
const list = (...tails: string[]) => {
    const links = tails.map(tail => `<a href="${at(tail)}">Chapter</a>`).join("")
    page = `<html><head><title>Demo Title</title></head><body>${links}</body></html>`
}

type Row = [number: number, tail: string, state?: "read"]
const listId = (number: number) => `${HOST}:chapter:demo:${number}`
const visitId = (number: number) => `${TITLE}:ext:ch-${number}`

async function keptBefore(rows: Row[], idOf = listId) {
    await db.archProfiles.put({
        id: HOST,
        importedAt: 1,
        origin: "user",
        profile: {
            profileFormat: 2,
            id: HOST,
            name: "Reader",
            engine: "generic",
            numberingKind: "chapter",
            origin: `https://${HOST}`,
            domains: [HOST],
            languages: ["en"],
            capabilities: ["chapters", "manga"],
            requestRateLimit: { requests: 3, intervalMs: 1000 },
            origins: [`https://${HOST}/*`],
            match: { manga: "^/manga/([^/]+)/?$", chapter: `^/manga/([^/]+)/chapter-(${FIELD})(?:[-_][^/]*)?/?$` },
            series: { titlePattern: "<title>(?<title>[^<]+)</title>", urlTemplate: "/manga/{slug}" },
            list: {
                itemPattern: `href=["'](?<chapterUrl>(?:(?:https?:)?//[^"'/]+)?/manga/{slug}/chapter-(?<chapterNumber>${FIELD})(?:[-_][^/"']*)?/?)["']`
            }
        }
    })
    const read = rows.filter(row => row[2]).at(-1)!
    const latest = rows.at(-1)!
    await db.manga.put({
        id: TITLE,
        title: "Demo Title",
        normalizedTitle: "demo title",
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 5,
        sourceId: HOST,
        sourceMangaId: "demo",
        sourceUrl: at(latest[1]),
        mangaUrl: `https://${HOST}/manga/demo`,
        latestChapterId: idOf(latest[0]),
        latestChapterNumber: latest[0],
        lastReadChapterId: idOf(read[0]),
        lastReadChapterNumber: read[0],
        lastReadAt: 5,
        rating: 4
    })
    await db.sourceLinks.put({
        mangaId: TITLE,
        sourceId: HOST,
        sourceMangaId: "demo",
        url: `https://${HOST}/manga/demo`,
        title: "Demo Title",
        addedAt: 1,
        updatedAt: 1
    })
    for (const [number, tail, state] of rows) {
        const id = idOf(number)
        await db.chapters.put({
            id,
            mangaId: TITLE,
            sourceId: HOST,
            title: `Ch.${number}`,
            url: at(tail),
            sortKey: number
        })
        if (!state) continue
        const progress = { mangaId: TITLE, chapterId: id, pageIndex: 3, pageCount: 9, completed: true, updatedAt: 5 }
        await db.progress.put(progress)
        await db.historyEvents.add({ mangaId: TITLE, chapterId: id, type: "completed", occurredAt: number })
    }
    await resyncStoredArchProfiles()
}

async function store(by: string, rows: Row[]) {
    const chapters = rows.map(([number, tail]) => ({
        ...{ id: listId(number), mangaId: TITLE, sourceId: HOST },
        ...{ title: `Ch.${number}`, url: at(tail), sortKey: number }
    }))
    if (by === "the page shows") await recordObservedChapters({ mangaId: TITLE, chapters })
    else await putChapters(chapters)
}

async function check() {
    clearSourceResponseCaches()
    await checkUpdates()
    const { updateStatus } = await fakeBrowser.storage.local.get("updateStatus")
    return updateStatus as { checked: number; updated: number; shortLists: Record<string, number> }
}

// What the title holds: each chapter with its number and read mark, and the chapters its history and position name.
async function library() {
    const rows = (await db.chapters.toArray()).sort((a, b) => a.sortKey - b.sortKey)
    const nameOf = (id: string | undefined) =>
        rows.find(row => row.id === id)?.url.split("/chapter-")[1] ?? `lost ${id}`
    const progress = await db.progress.toArray()
    const done = new Set(progress.filter(row => row.completed && row.pageIndex === 3).map(row => row.chapterId))
    const title = (await db.manga.get(TITLE))!
    return {
        chapters: rows.map(row => `${nameOf(row.id)} = ${row.sortKey}${done.has(row.id) ? " read" : ""}`),
        progress: progress.length,
        history: (await db.historyEvents.toArray()).map(event => nameOf(event.chapterId)).sort(),
        readTo: nameOf(title.lastReadChapterId),
        unread: unreadChapterCount(title),
        title
    }
}

beforeEach(async () => {
    fakeBrowser.reset()
    notified.mockClear()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(HOST)
    for (const table of db.tables) await table.clear()
})

const FORMS = [
    ["an id", ["10-98600", "11-98700", "12-98765", "13-98801"], [10.986, 11.987, 12.98765]],
    ["three digits", ["10-103", "11-104", "12-105", "13-106"], [10.103, 11.104, 12.105]],
    ["a date", ["10-2024-01-05", "11-2024-01-12", "12-2024-01-19", "13-2024-01-26"], [10.2024, 11.2024, 12.2024]],
    ["a title", ["10-2-years-later", "11-3-enemies", "12-4-gates", "13-5-kings"], [10.2, 11.3, 12.4]]
] as const
// A number that opens a title can also be a real part or half, so the row keeps it until another chapter needs it.
const numbersOf = (form: string, stored: readonly number[]) => (form === "a title" ? stored : [10, 11, 12])
const KEPT = [
    ["a list", listId],
    ["visits", visitId]
] as const

describe.each(FORMS.flatMap(form => KEPT.map(kept => [...form, ...kept] as const)))(
    "%s after the number, misread by 0.35.3",
    (form, [ten, eleven, twelve, thirteen], [a, b, c], how, idOf) => {
        const [first, second, third] = numbersOf(form, [a, b, c])
        const once = [`${ten} = ${first} read`, `${eleven} = ${second} read`, `${twelve} = ${third}`]
        beforeEach(async () => {
            list(twelve, eleven, ten)
            await keptBefore(
                [
                    [a, ten, "read"],
                    [b, eleven, "read"],
                    [c, twelve]
                ],
                idOf
            )
        })

        it(`leaves one row per chapter with its reading, on rows from ${how}`, async () => {
            expect(await check()).toMatchObject({ checked: 1, updated: 0, shortLists: {} })
            const { title, ...held } = await library()
            expect(held).toMatchObject({
                chapters: once,
                progress: 2,
                history: [ten, eleven],
                readTo: eleven
            })
            expect(title).toMatchObject({ lastReadChapterNumber: b, latestChapterNumber: third, rating: 4 })
            expect(title.latestResetAt ?? title.progressResetAt).toBeUndefined()
        })

        it.each(["the reader looks up", "the page shows"])(
            `leaves one row per chapter when %s the list, on rows from ${how}`,
            async by => {
                await store(by, [
                    [10, ten],
                    [11, eleven],
                    [12, twelve]
                ])
                const { chapters, history, readTo } = await library()
                expect(chapters).toEqual(once)
                expect([history, readTo]).toEqual([[ten, eleven], eleven])
            }
        )

        it(`changes nothing on a second check, on rows from ${how}`, async () => {
            await check()
            const before = await library()
            expect(await check()).toMatchObject({ checked: 1, updated: 0, shortLists: {} })
            expect(await library()).toEqual(before)
        })

        it(`announces the next chapter once and has none left when it is read, on rows from ${how}`, async () => {
            await check()
            list(thirteen, twelve, eleven, ten)
            expect(await check()).toMatchObject({ updated: 1, shortLists: {} })
            expect(await check()).toMatchObject({ updated: 0, shortLists: {} })
            await captureChapter(at(twelve))
            await captureChapter(at(thirteen))
            const { title, chapters, unread } = await library()
            expect(chapters).toHaveLength(4)
            expect(title).toMatchObject({ lastReadChapterNumber: 13, latestChapterNumber: 13 })
            expect(unread).toBe(0)
        })

        it(`leaves nothing new when the misread latest is read, on rows from ${how}`, async () => {
            await check()
            await captureChapter(at(twelve))
            expect((await library()).unread).toBe(0)
        })

        it(`still reports a list that lost its newest chapter, on rows from ${how}`, async () => {
            list(eleven, ten)
            expect(await check()).toMatchObject({ updated: 0, shortLists: { [HOST]: 1 } })
            expect((await library()).title.latestChapterNumber).toBe(c)
        })
    }
)

describe("a stored number that is not misread", () => {
    it.each([
        [
            "a half chapter",
            [
                [12, "12"],
                [12.5, "12-5", "read"]
            ],
            ["12-5", "12"]
        ],
        [
            "a half chapter with a title",
            [
                [12, "12-the-middle"],
                [12.5, "12-5-the-extra", "read"]
            ],
            ["12-5-the-extra", "12-the-middle"]
        ],
        [
            "a part",
            [
                [12.1, "12-part-1", "read"],
                [12.2, "12-part-2"]
            ],
            ["12-part-2", "12-part-1"]
        ]
    ] as [string, Row[], string[]][])("%s stays as it is", async (_name, rows, tails) => {
        list(...tails)
        await keptBefore(rows)
        const before = await library()
        await check()
        expect(await library()).toMatchObject({
            chapters: before.chapters,
            history: before.history,
            readTo: before.readTo
        })
    })

    it.each(
        [
            ["the whole chapter", [[12, "12"]]],
            [
                "parts of it",
                [
                    [12.1, "12-part-1"],
                    [12.2, "12-part-2"]
                ]
            ]
        ].flatMap(([name, others]) =>
            ["an update check finds", "the reader looks up", "the page shows"].map(by => [by, name, others])
        ) as [string, string, Row[]][]
    )("a half chapter known alone stays when %s %s beside it", async (by, _name, others) => {
        await keptBefore([[12.5, "12-5-the-extra", "read"]])
        const half: Row = [12, "12-5-the-extra"]
        list(...others.map(row => row[1]), half[1])
        if (by === "an update check finds") await check()
        else await store(by, [...others, half])
        const { chapters, history, readTo } = await library()
        expect(chapters).toEqual([
            ...others.map(([number, tail]) => `${tail} = ${number}`),
            "12-5-the-extra = 12.5 read"
        ])
        expect([history, readTo]).toEqual([["12-5-the-extra"], "12-5-the-extra"])
    })

    const ALONE: [string, Row, string, string[]][] = [
        ["a read first part", [13.1, "13-1-the-gate", "read"], "13-2-the-gate", ["*", "13-2-the-gate = 13.2"]],
        ["an unread first part", [13.1, "13-1-the-gate"], "13-2-the-gate", ["*", "13-2-the-gate = 13.2"]],
        ["a read half chapter", [12.5, "12-5-the-extra", "read"], "12-the-middle", ["12-the-middle = 12", "*"]],
        ["an unread half chapter", [12.5, "12-5-the-extra"], "12-the-middle", ["12-the-middle = 12", "*"]]
    ]
    const WAYS = [
        ["an update check finds", "a list", listId],
        ["an update check finds", "visits", visitId],
        ["the page shows", "a list", listId],
        ["the page shows", "visits", visitId],
        ["the reader looks up", "a list", listId]
    ] as const

    it.each(
        ALONE.flatMap(([name, row, later, both]) =>
            WAYS.map(([by, from, idOf]) => ({ name, row, later, both, by, from, idOf }))
        )
    )("$name from $from, known alone, stays when $by the next one", async ({ row, later, both, by, idOf }) => {
        const [number, tail, state] = row
        const whole = Math.trunc(number)
        const home: Row = [11, "11-home"]
        const take = (...rows: Row[]) => {
            list(...rows.map(listed => listed[1]))
            return by === "an update check finds" ? check() : store(by, rows)
        }
        await keptBefore([[11, "11-home", "read"], row], idOf)
        await take([whole, tail], home)
        const kept = `${tail} = ${number}${state ? " read" : ""}`
        expect((await library()).chapters).toEqual(["11-home = 11 read", kept])

        await take([whole, later], home)
        const { chapters, history, readTo } = await library()
        expect(chapters).toEqual(["11-home = 11 read", ...both.map(chapter => (chapter === "*" ? kept : chapter))])
        const read = state ? ["11-home", tail] : ["11-home"]
        expect([history, readTo]).toEqual([read, read.at(-1)])
    })

    it("a chapter the list has under the misread number keeps its own row, unread", async () => {
        list("14-part-2", "14-2-years-later", "13")
        await keptBefore([
            [13, "13", "read"],
            [14.2, "14-2-years-later", "read"]
        ])
        await check()
        const { chapters, history, progress } = await library()
        expect(chapters).toEqual(["13 = 13 read", "14-2-years-later = 14 read", "14-part-2 = 14.2"])
        expect([history, progress]).toEqual([["13", "14-2-years-later"], 2])
    })
})
