import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { db, type LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { skipPauses } from "../../test-support/skip-pauses"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// A stored chapter gets its right number, or its row goes into another one, in every way that can happen. The latest
// chapter of the title is that chapter before and after: number, row and time go along, up or down, nothing is told, and
// the chapter that comes out next is told once. Only the network, the browser and the notification are faked.

skipPauses(4000)
storageReturnsCopies()
const told = vi.fn()
vi.mock("./notifications", () => ({ notifyNewChapters: (names: unknown[]) => names.length > 0 && told(names) }))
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
vi.mock("./chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("./chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))

const { resyncStoredArchProfiles } = await import("../sources/arch-sources")
const { clearSourceResponseCaches } = await import("../sources/sources")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { captureChapter } = await import("../on-page/capture")
const { readerHandlers } = await import("../on-page/handlers")
const { putChapters } = await import("../../core/repositories/chapters")
const { setChapterNumbers } = await import("../../core/repositories/titles")
const { checkUpdates } = await import("./handlers")

const HOST = "reader.example"
const at = (tail: string) => `https://${HOST}/manga/demo/chapter-${tail}`
const FIELD = "[0-9]{1,6}(?:[._-][0-9]{1,6})?"
type Where = "added" | "not added"
const sourceOf = (where: Where) => (where === "added" ? HOST : `detected:${HOST}`)
const titleId = (where: Where) => `${sourceOf(where)}:manga:demo`
const IDS = {
    "a list": (where: Where, number: number) => `${sourceOf(where)}:chapter:demo:${number}`,
    "a visit": (where: Where, number: number) => `${titleId(where)}:ext:ch-${number}`
}
type From = keyof typeof IDS
const CAME_OUT = 7

async function addSite() {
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
    await resyncStoredArchProfiles()
}

// A title whose latest chapter stands under a number that is not its own.
async function keep(where: Where, from: From, rows: [number, string][], more: Partial<LibraryManga> = {}) {
    if (where === "added") await addSite()
    const [id, sourceId] = [titleId(where), sourceOf(where)]
    const [latest, tail] = rows.at(-1)!
    const mangaUrl = `https://${HOST}/manga/demo`
    const [title, names] = ["Demo Title", { normalizedTitle: "demo title", authors: [], status: "unknown" as const }]
    await db.manga.put({
        ...{ id, title, ...names, sourceId, sourceMangaId: "demo", sourceUrl: at(tail), mangaUrl },
        ...{ addedAt: 1, updatedAt: 5, latestChapterId: IDS[from](where, latest) },
        ...{ latestChapterNumber: latest, latestChapterAt: CAME_OUT },
        ...more
    })
    await db.sourceLinks.put({
        ...{ mangaId: id, sourceId, sourceMangaId: "demo", url: mangaUrl, title, addedAt: 1, updatedAt: 1 }
    })
    await db.chapters.bulkPut(
        rows.map(([number, tail]) => ({
            ...{ id: IDS[from](where, number), mangaId: id, sourceId },
            ...{ title: `${from === "a list" ? "Ch." : "Chapter "}${number}`, url: at(tail), sortKey: number }
        }))
    )
}

const asked = (type: string, path: string, more = {}) =>
    (readerHandlers as unknown as Record<string, (request: unknown, context: unknown) => Promise<unknown>>)[type]!(
        { type, url: at(path), ...more },
        { sender: { url: at(path), tab: { id: 7, url: at(path) } } }
    )
type Listed = [number, string][]
const numbered = (list: Listed) =>
    list.map(([number, tail]) => ({
        ...{ id: IDS["a list"]("added", number), mangaId: titleId("added"), sourceId: HOST },
        ...{ title: `Ch.${number}`, url: at(tail), sortKey: number }
    }))
const WAYS: Record<string, [Where, (list: Listed) => Promise<unknown>]> = {
    "an update check": [
        "added",
        async list => {
            const links = list.map(([, tail]) => `<a href="${at(tail)}">Chapter</a>`).join("")
            page = `<html><head><title>Demo Title</title></head><body>${links}</body></html>`
            clearSourceResponseCaches()
            await checkUpdates()
        }
    ],
    "the app reading the list": [
        "added",
        list => {
            const chapters = numbered(list)
            const onNew = (title: LibraryManga) => told([title.title])
            return putChapters(chapters, { counted: chapters, foldVisits: true, onNew })
        }
    ],
    "opening it on an added site": ["added", list => captureChapter(at(list.at(-1)![1]))],
    "opening it on a site that is not added": ["not added", list => asked("work:track-detected", list.at(-1)![1])],
    "the list on a page": [
        "not added",
        list => {
            const items = list.map(([number, tail]) => ({ url: at(tail), text: `Chapter ${number}` }))
            return asked("work:record-chapter-list", list[0]![1], { items })
        }
    ]
}
const check = WAYS["an update check"]![1]
const onPage = WAYS["the list on a page"]![1]
const latest = async (where: Where) => (await db.manga.get(titleId(where)))!
const rowAt = async (tail: string) => (await db.chapters.toArray()).filter(row => row.url === at(tail))

beforeEach(async () => {
    fakeBrowser.reset()
    told.mockClear()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(HOST)
    for (const table of db.tables) await table.clear()
    await resyncStoredArchProfiles()
})

const MOVES: [string, number, string, number][] = [
    ["up, a part that was kept as the whole chapter", 14, "14-part-2", 14.2],
    ["down, a date that was read as a decimal", 14.2024, "14-2024-01-05", 14],
    ["down, an id that was read as a decimal", 14.98765, "14-98765", 14]
]
const CASES = Object.keys(WAYS).flatMap(way =>
    MOVES.flatMap(([what, ...move]) => (Object.keys(IDS) as From[]).map(from => [way, what, from, ...move] as const))
)

describe.each(CASES)("%s: the latest goes %s, on a row of %s", (way, _what, from, wrong, tail, right) => {
    const [where, act] = WAYS[way]!
    const list: Listed = [
        [13, "13"],
        [right, tail]
    ]
    const next = (where === "added" ? check : onPage).bind(undefined, [...list, [15, "15"]])
    const kept: [number, string][] = [
        [13, "13"],
        [wrong, tail]
    ]

    it("with its number, its row and its time, and only the next chapter is told", async () => {
        await keep(where, from, kept)
        for (let i = 0; i < 2; i++) {
            await act(list)
            const title = await latest(where)
            expect(title).toMatchObject({ latestChapterNumber: right, latestChapterAt: CAME_OUT })
            expect(await rowAt(tail)).toMatchObject([{ id: title.latestChapterId, sortKey: right }])
            expect([title.latestResetAt, title.progressResetAt]).toEqual([undefined, undefined])
        }
        expect(told).not.toHaveBeenCalled()
        for (let i = 0; i < 2; i++) {
            await next()
            expect(told).toHaveBeenCalledTimes(1)
            const title = await latest(where)
            expect([title.latestChapterNumber, title.latestWas]).toEqual([15, undefined])
            expect(title.latestChapterAt).toBeGreaterThan(CAME_OUT)
        }
    })

    it.each([
        ["in this version", undefined],
        ["in 0.35.3", IDS[from](where, wrong)]
    ])("behind a number typed %s: the number stays, and only the next chapter is told", async (_, id) => {
        await keep(where, from, kept)
        if (id) await db.manga.update(titleId(where), { latestChapterNumber: 60 })
        else await setChapterNumbers(titleId(where), { latestChapterNumber: 60 })
        for (let i = 0; i < 2; i++) await act(list)
        const title = await latest(where)
        expect(title).toMatchObject({ latestChapterNumber: 60, latestChapterAt: CAME_OUT })
        expect(await rowAt(tail)).toMatchObject([{ id: title.latestWas?.id ?? title.latestChapterId, sortKey: right }])
        expect(told).not.toHaveBeenCalled()
        for (let i = 0; i < 2; i++) await next()
        expect(told).toHaveBeenCalledTimes(1)
        expect(await latest(where)).toMatchObject({ latestChapterNumber: 60 })
    })
})

describe("the number that was wrong turns up as a chapter of its own", () => {
    const TITLED = "14-2-years-later"
    const list: Listed = [
        [13, "13"],
        [14, TITLED],
        [14.2, "14-part-2"]
    ]
    const kept: [number, string][] = [
        [13, "13"],
        [14.2, TITLED]
    ]

    it.each(["an update check", "the app reading the list", "the list on a page"])(
        "in %s: it is told once",
        async way => {
            const [where, act] = WAYS[way]!
            await keep(where, "a list", kept)
            for (let i = 0; i < 2; i++) await act(list)
            expect(told).toHaveBeenCalledTimes(1)
            const title = await latest(where)
            expect(title).toMatchObject({ latestChapterNumber: 14.2 })
            expect(await rowAt("14-part-2")).toMatchObject([{ id: title.latestChapterId }])
        }
    )
})

describe("a half kept as the whole chapter, told apart when the whole one is opened", () => {
    it("takes the latest along to its own row", async () => {
        await keep("not added", "a visit", [[14, "14-5.html"]])
        await asked("work:track-detected", "14.html")
        const title = await latest("not added")
        expect(title).toMatchObject({ latestChapterNumber: 14.5, latestChapterAt: CAME_OUT })
        expect(await rowAt("14-5.html")).toMatchObject([{ id: title.latestChapterId, sortKey: 14.5 }])
    })

    it("takes the end of the list along behind a typed number", async () => {
        await keep("not added", "a visit", [[14, "14-5.html"]])
        await setChapterNumbers(titleId("not added"), { latestChapterNumber: 60 })
        await asked("work:track-detected", "14.html")
        const title = await latest("not added")
        expect(title).toMatchObject({ latestChapterNumber: 60, latestWas: { number: 14.5, left: 60 } })
        expect(await rowAt("14-5.html")).toMatchObject([{ id: title.latestWas!.id }])
    })
})

describe("the chapter that the reader put the latest below", () => {
    it("is known again after its number was corrected, and is no news", async () => {
        await keep("added", "a list", [
            [13, "13"],
            [14, "14-part-2"]
        ])
        await setChapterNumbers(titleId("added"), { latestChapterNumber: 13 })
        for (let i = 0; i < 2; i++)
            await check([
                [13, "13"],
                [14.2, "14-part-2"]
            ])
        expect(told).not.toHaveBeenCalled()
        await check([
            [13, "13"],
            [14.2, "14-part-2"],
            [15, "15"]
        ])
        expect(told).toHaveBeenCalledTimes(1)
    })
})
