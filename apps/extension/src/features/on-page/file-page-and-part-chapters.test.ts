import "fake-indexeddb/auto"
import { draftProfileFromChapterPage, parseProfile } from "@amr/source-engine"
import { sourceRegistry } from "@amr/sources"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord } from "@amr/contracts"
import type { HandlerContext } from "../../background/handler-types"

vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
const settings = vi.hoisted(() => ({
    language: "en",
    autoAdd: true,
    markReadOnVisit: true,
    updateIntervalMinutes: 720,
    autoPauseDays: 0
}))
vi.mock("../../settings", async importOriginal => ({
    ...(await importOriginal<typeof import("../../settings")>()),
    getSettings: async () => settings
}))
vi.mock("../sources/site-approvals", () => ({
    approveSiteOrigins: vi.fn(),
    forgetSiteOrigins: vi.fn(),
    onSiteApprovalsChanged: () => () => {},
    holdsChosenAccess: async () => true
}))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))
const store = new Map<string, unknown>()
vi.stubGlobal("browser", {
    action: {
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
        setBadgeText: vi.fn().mockResolvedValue(undefined)
    },
    permissions: { contains: vi.fn(async () => true), getAll: vi.fn(async () => ({ origins: ["<all_urls>"] })) },
    alarms: { create: vi.fn(), clear: vi.fn() },
    runtime: { id: "x", getURL: (path: string) => `chrome-extension://x${path}` },
    storage: {
        local: {
            get: async (key?: string | string[]) => {
                const keys = key === undefined ? [...store.keys()] : ([] as string[]).concat(key)
                return Object.fromEntries(keys.filter(k => store.has(k)).map(k => [k, structuredClone(store.get(k))]))
            },
            set: async (items: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(items)) store.set(k, structuredClone(v))
            },
            remove: async (key: string | string[]) => {
                for (const k of ([] as string[]).concat(key)) store.delete(k)
            }
        }
    }
})
vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
        const response = new Response("", { status: 404 })
        Object.defineProperty(response, "url", { value: String(input) })
        return response
    })
)

const { notifyNewChapters } = await import("../updates/notifications")
const { db } = await import("../../core/db/database")
const { partsAmong, trackExternalChapter } = await import("../../core/repositories/chapters")
const { readerHandlers } = await import("./handlers")
const { captureChapter } = await import("./capture")
const { registerProfile } = await import("../sources/arch-sources")
const { clearSourceResponseCaches } = await import("../sources/sources")
const { _resetRefreshCooldownForTests } = await import("../updates/chapter-cache")

const ORIGIN = "https://reader.example"
const senderAt = (path: string) =>
    ({ sender: { tab: { url: ORIGIN + path }, url: ORIGIN + path } }) as unknown as HandlerContext

function addSiteFrom(path: string, storedChapterPattern?: string) {
    const draft = draftProfileFromChapterPage({
        url: ORIGIN + path,
        ogSiteName: "Reader Example",
        links: [],
        images: []
    })
    const profile = draft!.profile as { match: Record<string, unknown> }
    const match = { ...profile.match, ...(storedChapterPattern ? { chapter: storedChapterPattern } : {}) }
    const parsed = parseProfile({ ...profile, match })
    expect(parsed.ok && registerProfile(parsed.profile)).toBeTruthy()
}
const visit = (path: string) => captureChapter(ORIGIN + path)
const visitUnaddedSite = (path: string) =>
    readerHandlers["work:track-detected"]!({ type: "work:track-detected", url: ORIGIN + path }, senderAt(path))
const markRead = (path: string) =>
    readerHandlers["chapter:track"]!({ type: "chapter:track", url: ORIGIN + path }, senderAt(path))
const recordPageList = (path: string, paths: string[]) =>
    readerHandlers["work:record-chapter-list"]!(
        {
            type: "work:record-chapter-list",
            url: ORIGIN + path,
            items: paths.map(p => ({ url: ORIGIN + p, text: "Read" }))
        },
        senderAt(path)
    )
const { setChapterNumbers } = await import("../../core/repositories/titles")
const { applyUpdateCheckResult } = await import("../../core/repositories/library")
type Visited = { tracked: boolean; mangaId: string; chapterNumber: number | null }
const visitUnadded = async (path: string) => (await visitUnaddedSite(path)) as Visited
const rows = async () =>
    (await db.chapters.toArray())
        .sort((a, b) => a.sortKey - b.sortKey)
        .map(chapter => [chapter.sortKey, new URL(chapter.url).pathname])
const numbers = async () => (await db.chapters.toArray()).map(chapter => chapter.sortKey).sort((a, b) => a - b)

beforeEach(async () => {
    sourceRegistry.unregister("reader.example")
    await Promise.all(db.tables.map(table => table.clear()))
    _resetRefreshCooldownForTests()
    store.clear()
    clearSourceResponseCaches()
    settings.autoAdd = true
    settings.markReadOnVisit = true
    vi.mocked(notifyNewChapters).mockClear()
})

const SITE = "detected:reader.example"
const titles = async () =>
    (await db.manga.toArray()).map(title => `${title.sourceMangaId} read ${title.lastReadChapterNumber ?? "-"}`).sort()

// A title as an older version left it: its id, name and address, the chapters it holds and how far it was read.
async function stored(
    id: string,
    {
        name,
        series,
        chapters,
        source = SITE
    }: { name: string; series: string; chapters: [string, number][]; source?: string }
) {
    const mangaId = `${source}:manga:${id}`
    const last = chapters[chapters.length - 1]!
    const title = {
        id: mangaId,
        title: name,
        normalizedTitle: name.toLowerCase(),
        sourceId: source,
        sourceMangaId: id,
        sourceUrl: ORIGIN + last[0],
        mangaUrl: ORIGIN + series,
        authors: [],
        status: "unknown" as const,
        addedAt: 1,
        updatedAt: 1,
        latestChapterNumber: last[1],
        lastReadChapterNumber: last[1],
        lastReadChapterId: `${mangaId}:ext:ch-${last[1]}`
    }
    await db.manga.put(title)
    for (const [path, number] of chapters) {
        const chapterId = `${mangaId}:ext:ch-${number}`
        await db.chapters.put({
            id: chapterId,
            mangaId,
            sourceId: source,
            title: `Chapter ${number}`,
            url: ORIGIN + path,
            sortKey: number
        })
        await db.progress.put({ mangaId, chapterId, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 1 })
    }
    return title
}
describe("a page of a list or of a chapter", () => {
    it("is recorded nowhere", async () => {
        for (const path of [
            "/manga/page/2/",
            "/manga/lantern-keeper/12/page/2",
            "/manga/lantern-keeper/chapter-12.html/2"
        ]) {
            expect(await visitUnaddedSite(path)).toEqual({ supported: false })
        }
        addSiteFrom("/manga/lantern-keeper/12")
        await visit("/manga/lantern-keeper/12")
        await visit("/manga/page/2/")
        await markRead("/manga/page/3/")
        expect(await titles()).toEqual(["lantern-keeper read 12"])
    })
    it("nor on a site an older version stored", async () => {
        addSiteFrom("/manga/lantern-keeper/12", "^/manga/([^/]+)/(\\d{1,6}(?:[._-]\\d{1,6})?)/?$")
        await visit("/manga/page/2/")
        await markRead("/manga/page/3/")
        expect(await titles()).toEqual([])
    })
})

describe("a chapter in a .html file", () => {
    it.each(["/manga/lantern-keeper/chapter-12.html", "/lantern-keeper-chapter-12.html"])(
        "%s is tracked",
        async path => {
            expect(await visitUnadded(path)).toMatchObject({ tracked: true, chapterNumber: 12 })
            addSiteFrom(path)
            await visit(path.replace("12", "13"))
            expect(await titles()).toContain("lantern-keeper read 13")
        }
    )
})

describe("a chapter published in parts", () => {
    const at = (chapter: string) => `/manga/lantern-keeper/chapter-${chapter}`
    it.each(["/manga/iron-harbor/chapter-4-the-gate", "/iron-harbor-chapter-4"])(
        "are two chapters on a site added from %s",
        async from => {
            addSiteFrom(from)
            const stem = from.startsWith("/manga") ? at("5-part-") : "/lantern-keeper-chapter-5-part-"
            await visit(`${stem}1`)
            await visit(`${stem}2`)
            expect(await numbers()).toEqual([5.1, 5.2])
            expect(await titles()).toEqual(["lantern-keeper read 5.2"])
        }
    )

    it("a reader at chapter 5 keeps that place, and a list does not add the part it already has", async () => {
        await stored("lantern-keeper", {
            name: "Lantern Keeper",
            series: "/manga/lantern-keeper",
            chapters: [
                [at("4"), 4],
                [at("5-part-1"), 5]
            ]
        })
        await recordPageList(at("5-part-1"), [at("5-part-1"), at("4"), at("3")])
        expect(vi.mocked(notifyNewChapters)).not.toHaveBeenCalled()
        expect(await rows()).toEqual([
            [3, at("3")],
            [4, at("4")],
            [5.1, at("5-part-1")]
        ])
        await visitUnadded(at("4"))
        expect(await titles()).toEqual(["lantern-keeper read 5.1"])
        await recordPageList(at("5-part-1"), [at("5-part-2"), at("5-part-1")])
        expect(vi.mocked(notifyNewChapters)).toHaveBeenCalledTimes(1)
        await visitUnadded(at("5-part-2"))
        expect(await titles()).toEqual(["lantern-keeper read 5.2"])
    })

    it("a part an earlier list filed under the whole number is not announced", async () => {
        const { id } = await stored("lantern-keeper", {
            name: "Lantern Keeper",
            series: "/manga/lantern-keeper",
            chapters: [[at("5-part-2"), 5]]
        })
        const listed = "detected:reader.example:chapter:lantern-keeper:5"
        const visitRow = (await db.chapters.toArray())[0]!
        await db.chapters.clear()
        await db.progress.clear()
        await db.chapters.put({ ...visitRow, id: listed, title: "Read" })
        await db.progress.put({
            mangaId: id,
            chapterId: listed,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 1
        })
        await db.manga.update(id, { lastReadChapterId: listed })
        await recordPageList(at("5-part-2"), [at("5-part-2"), at("5-part-1")])
        expect(vi.mocked(notifyNewChapters)).not.toHaveBeenCalled()
        expect(await numbers()).toEqual([5.1, 5.2])
        expect(await db.manga.get(id)).toMatchObject({ lastReadChapterNumber: 5.2, latestChapterNumber: 5.2 })
    })

    describe("on a site the reader added, listed by an older version", () => {
        const ID = "reader.example:manga:lantern-keeper"
        const rowId = (number: number) => `reader.example:chapter:lantern-keeper:${number}`
        const row = (path: string, number: number) => ({
            id: rowId(number),
            mangaId: ID,
            sourceId: "reader.example",
            title: `Ch.${number}`,
            url: ORIGIN + path,
            sortKey: number
        })
        const older = async (address = at("5-part-2")) => {
            addSiteFrom("/manga/iron-harbor/chapter-4-the-gate")
            const whole: [string, number][] = [
                [at("4"), 4],
                [address, 5]
            ]
            const name = { name: "Lantern Keeper", series: "/manga/lantern-keeper" }
            await stored("lantern-keeper", { ...name, chapters: whole, source: "reader.example" })
            const read = (await db.progress.toArray()).at(-1)!
            await Promise.all([db.chapters.clear(), db.progress.clear()])
            await db.chapters.bulkPut(whole.map(([path, number]) => row(path, number)))
            await db.progress.put({ ...read, chapterId: rowId(5) })
            await db.manga.update(ID, { lastReadChapterId: rowId(5), latestChapterId: rowId(5) })
        }
        const check = (listed: [string, number][]) => {
            const chapters = listed.map(([path, number]) => row(path, number))
            const before = { previousLatestChapterId: rowId(5), previousLatestChapterNumber: 5 }
            return applyUpdateCheckResult({
                mangaId: ID,
                chapters,
                latest: chapters[0],
                ...before,
                profileListed: true
            })
        }
        const parts: [string, number][] = [
            [at("5-part-2"), 5.2],
            [at("5-part-1"), 5.1],
            [at("4"), 4]
        ]
        const readTo = async () => (await db.manga.get(ID))!.lastReadChapterNumber

        it("an update check files the part once and reports nothing new", async () => {
            await older()
            expect(await check(parts)).toMatchObject({ advanced: false })
            expect(await numbers()).toEqual([4, 5.1, 5.2])
            expect(await db.manga.get(ID)).toMatchObject({
                lastReadChapterNumber: 5.2,
                lastReadChapterId: rowId(5.2),
                latestChapterNumber: 5.2
            })
            expect((await db.progress.toArray()).map(progress => progress.chapterId)).toEqual([rowId(5.2)])
        })

        it("and still reports the part after it", async () => {
            await older()
            expect(await check([[at("5-part-3"), 5.3], ...parts])).toMatchObject({ advanced: true })
            expect(await readTo()).toBe(5.2)
        })

        it.each([3, null])("nor moves a position set back to %s", async position => {
            await older()
            await setChapterNumbers(ID, { lastReadChapterNumber: position })
            await check(parts)
            expect(await readTo()).toBe(position ?? undefined)
        })

        const PART = at("5-part-2")
        const written = [
            [`${PART}/`, PART],
            [PART, `${PART}/`],
            [`${PART}?utm_source=x`, PART],
            [PART, `${PART}?utm_source=x`]
        ] as const

        it.each(written)("stored as %s and listed as %s, it is one chapter", async (address, listed) => {
            await older(address)
            const { advanced } = await check([[at("6"), 6], [listed, 5.2], ...parts.slice(1)])
            expect(advanced).toBe(true)
            expect(await numbers()).toEqual([4, 5.1, 5.2, 6])
            expect(await db.manga.get(ID)).toMatchObject({
                lastReadChapterNumber: 5.2,
                lastReadChapterId: rowId(5.2)
            })
            const siblings = await readerHandlers["chapter:siblings"]!(
                { type: "chapter:siblings", url: ORIGIN + listed },
                senderAt(listed)
            )
            expect(siblings).toMatchObject({ nextUrl: ORIGIN + at("6") })
        })

        it.each(written)("stored as %s and opened as %s, it is one chapter", async (address, opened) => {
            await older(address)
            await visit(opened)
            expect(await numbers()).toEqual([4, 5.2])
            expect(await readTo()).toBe(5.2)
        })

        const ids = ["9f8e7d6c5b4a39281706f5e4d3c2b1a0", "9f8e7d6c5b4a39281706f5e4d3c2b1a1"] as const
        it.each([
            ["an id in the query", `${PART}?id=${ids[0]}`, `${PART}?id=${ids[1]}`],
            ["an id in the series", ...ids.map(id => PART.replace("keeper", `keeper-${id}`))],
            ["an id after the part", ...ids.map(id => `${PART}-${id}`)],
            ["a numeric id", `${PART}/1048576001`, `${PART}/1048576002`],
            ["an id on one side", PART, `${PART}?id=${ids[0]}`],
            ["another series", PART, "/manga/iron-harbor/chapter-5-part-2"],
            ["another part", at("5-part-1"), PART]
        ] as [string, string, string][])(
            "two addresses that differ stay two chapters: %s",
            async (_name, address, listed) => {
                await older(address)
                await check([
                    [listed, 5.2],
                    [at("4"), 4]
                ])
                expect(await rows()).toEqual([
                    [4, at("4")],
                    [5, new URL(ORIGIN + address).pathname],
                    [5.2, new URL(ORIGIN + listed).pathname]
                ])
                expect(await readTo()).toBe(5)
                expect((await db.progress.toArray()).map(progress => progress.chapterId)).toEqual([rowId(5)])
            }
        )

        it.each([true, false])("opening the part again files it once, marking read: %s", async markReadOnVisit => {
            await older()
            settings.markReadOnVisit = markReadOnVisit
            await visit(at("5-part-2"))
            expect(await numbers()).toEqual([4, 5.2])
            expect(await readTo()).toBe(5.2)
        })
    })

    // An older version read "chapter-5-5.html" as chapter 5.
    describe("a half chapter in a page file, on a title whose old row 5 is that half", () => {
        const [HALF, WHOLE] = [at("5-5.html"), at("5.html")]
        const LIST: [string, number][] = [
            [at("6.html"), 6],
            [HALF, 5.5],
            [WHOLE, 5],
            [at("4.html"), 4]
        ]
        const read = async () => {
            const done = new Set((await db.progress.toArray()).filter(row => row.completed).map(row => row.chapterId))
            const chapters = (await db.chapters.toArray()).filter(row => done.has(row.id))
            return chapters.map(row => new URL(row.url).pathname).sort()
        }

        it.each([true, false])("a list files it as the half that was read, on an added site: %s", async added => {
            const { list, readTo } = await withPartAsFive(HALF, added, LIST)
            await list()
            expect(await rows()).toEqual(LIST.map(([path, number]) => [number, path]).reverse())
            expect(await read()).toEqual([HALF])
            expect(await readTo()).toBe(5.5)
        })

        it.each([
            ["before", [WHOLE, HALF]],
            ["after", [HALF, WHOLE]]
        ])("the whole chapter opened %s it stays a chapter of its own", async (_when, order) => {
            const { open, list, readTo } = await withPartAsFive(HALF, false, LIST)
            for (const path of order) await open(path)
            for (const step of [async () => {}, list]) {
                await step()
                expect(await read()).toEqual([HALF, WHOLE].sort())
                expect(await readTo()).toBe(5.5)
            }
            expect(await numbers()).toEqual([4, 5, 5.5, 6])
        })

        const WORDS = ["chap", "ch", "episode", "ep", "issue"]
        it.each(["", "/"].flatMap(slash => WORDS.map(word => [word, slash] as const)))(
            "the whole chapter opened leaves the half its mark where a site writes %s and ends in .html%s",
            async (word, slash) => {
                const [half, whole] = ["5-5.html", "5.html"].map(end => `/manga/lantern-keeper/${word}-${end}`)
                const chapters: [string, number][] = [[half! + slash, 5]]
                await stored("lantern-keeper", { name: "Lantern Keeper", series: "/manga/lantern-keeper", chapters })
                await visitUnadded(whole!)
                expect(await rows()).toEqual([
                    [5, whole],
                    [5.5, half! + slash]
                ])
                expect(await read()).toEqual([half! + slash, whole].sort())
                expect(await titles()).toEqual(["lantern-keeper read 5.5"])
            }
        )

        const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8]
        it.each(SEEDS.flatMap(seed => ["listed", "visited", "added"].map(kind => [kind, seed] as const)))(
            "keeps the mark, the history and the position in any order (%s row, seed %i)",
            async (kind, seed) => {
                let state = seed * 7919
                const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x80000000
                const { open, list, readTo } = await withPartAsFive(HALF, kind === "added", LIST, at("4.html"))
                if (kind === "visited") await asVisitRow(5)
                const steps = [WHOLE, WHOLE, HALF, "list", "list"]
                    .map(step => ({ step, at: random() }))
                    .sort((a, b) => a.at - b.at)
                    .map(({ step }) => step)
                const opened = [HALF]
                let position = await readTo()
                for (const step of steps) {
                    if (step === "list") await list()
                    else {
                        opened.push(step)
                        await open(step)
                    }
                    expect(await read(), steps.join(" ")).toEqual([...new Set(opened)].sort())
                    expect(await readTo(), steps.join(" ")).toBeGreaterThanOrEqual(position)
                    position = await readTo()
                }
                expect(await rows()).toEqual(LIST.map(([path, number]) => [number, path]).reverse())
                expect(position).toBe(5.5)
                const history = await db.historyEvents.toArray()
                const ids = (await db.chapters.toArray()).filter(row => row.sortKey % 5 < 1 && row.sortKey >= 5)
                expect(history.map(event => event.chapterId).sort()).toEqual(ids.flatMap(({ id }) => [id, id]).sort())
                expect(vi.mocked(notifyNewChapters).mock.calls.flat(2)).toEqual(
                    kind === "added" ? [] : expect.any(Array)
                )
            }
        )

        it("the whole chapter opened without reading leaves the half where it was read to", async () => {
            settings.markReadOnVisit = false
            const { open, readTo } = await withPartAsFive(HALF, false, LIST)
            await asVisitRow(5)
            await open(WHOLE)
            expect(await rows()).toEqual([
                [4, at("4.html")],
                [5, WHOLE],
                [5.5, HALF]
            ])
            expect(await read()).toEqual([HALF])
            expect(await readTo()).toBe(5.5)
        })

        it("a position set back moves to the chapter opened, not to the half read before", async () => {
            const { open, readTo } = await withPartAsFive(HALF, false, LIST)
            await asVisitRow(5)
            await setChapterNumbers(`${SITE}:manga:lantern-keeper`, { lastReadChapterNumber: 3 })
            await open(WHOLE)
            expect(await readTo()).toBe(5)
            expect(await read()).toEqual([HALF, WHOLE].sort())
        })

        it("the day of a date is no half chapter", async () => {
            const dated = at("5-2024-05-06.html")
            const { open } = await withPartAsFive(dated, false, [[WHOLE, 5], ...LIST.slice(3)])
            await open(WHOLE)
            expect(await numbers()).toEqual([4, 5])
        })
    })

    // The row of this number as a visit left it, on a title without a list.
    const asVisitRow = async (number: number) => {
        const listed = `${SITE}:chapter:lantern-keeper:${number}`
        const [chapter, progress] = await Promise.all([db.chapters.get(listed), db.progress.get(listed)])
        const id = `${chapter!.mangaId}:ext:ch-${number}`
        await Promise.all([db.chapters.delete(listed), db.progress.delete(listed)])
        await db.chapters.put({ ...chapter!, id, title: `Chapter ${number}` })
        await db.progress.put({ ...progress!, chapterId: id })
        await db.historyEvents.where("chapterId").equals(listed).modify({ chapterId: id })
        await db.manga.update(chapter!.mangaId, { lastReadChapterId: id, latestChapterId: id })
    }

    // A title whose row 5, from an older list, is one of the parts of that chapter.
    const withPartAsFive = async (part: string, added: boolean, list: [string, number][], from = at("4-the-road")) => {
        const source = added ? "reader.example" : SITE
        const id = `${source}:manga:lantern-keeper`
        const rowId = (number: number) => `${source}:chapter:lantern-keeper:${number}`
        const row = ([path, number]: [string, number]) => ({
            id: rowId(number),
            mangaId: id,
            sourceId: source,
            title: `Ch.${number}`,
            url: ORIGIN + path,
            sortKey: number
        })
        if (added) addSiteFrom(from)
        const held: [string, number][] = [list.at(-1)!, [part, 5]]
        const name = { name: "Lantern Keeper", series: "/manga/lantern-keeper" }
        await stored("lantern-keeper", { ...name, chapters: held, source })
        await Promise.all([db.chapters.clear(), db.progress.clear()])
        await db.chapters.bulkPut(held.map(row))
        const reading = { mangaId: id, chapterId: rowId(5) }
        await db.progress.put({ ...reading, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 1 })
        await db.historyEvents.bulkAdd([
            { ...reading, type: "started", occurredAt: 1 },
            { ...reading, type: "completed", occurredAt: 1 }
        ])
        await db.manga.update(id, { lastReadChapterId: rowId(5), latestChapterId: rowId(5) })
        const check = () =>
            applyUpdateCheckResult({
                mangaId: id,
                chapters: list.map(row),
                latest: row(list[0]!),
                previousLatestChapterId: rowId(5),
                previousLatestChapterNumber: 5,
                profileListed: true
            })
        const paths = list.map(([path]) => path)
        return {
            open: (path: string): Promise<unknown> => (added ? visit(path) : visitUnadded(path)),
            list: (): Promise<unknown> =>
                added ? check() : recordPageList(list.find(([, number]) => number === 5)![0], paths),
            readTo: async () => (await db.manga.get(id))!.lastReadChapterNumber!
        }
    }

    describe("beside the whole chapter, on a title whose old row 5 is one of the parts", () => {
        const GATE = at("5-the-gate")
        const PARTS = [at("5-part-1"), at("5-part-2")] as const
        const LIST: [string, number][] = [
            [at("6"), 6],
            [PARTS[1], 5.2],
            [PARTS[0], 5.1],
            [GATE, 5],
            [at("4"), 4]
        ]
        const older = (part: string, added = false) => withPartAsFive(part, added, LIST)
        // Each chapter read, with how many history entries it has.
        const read = async () => {
            const events = await db.historyEvents.toArray()
            const done = new Set((await db.progress.toArray()).filter(row => row.completed).map(row => row.chapterId))
            const chapters = (await db.chapters.toArray()).filter(row => done.has(row.id))
            const entries = (id: string) => events.filter(event => event.chapterId === id).length
            return Object.fromEntries(chapters.map(row => [new URL(row.url).pathname, entries(row.id)]))
        }

        it.each([
            [PARTS[0], 5.1, "before"],
            [PARTS[0], 5.1, "after"],
            [PARTS[1], 5.2, "before"],
            [PARTS[1], 5.2, "after"]
        ] as const)("%s is %d, and the whole chapter opened %s it stays too", async (part, number, when) => {
            const { open, list, readTo } = await older(part)
            for (const path of when === "before" ? [GATE, part] : [part, GATE]) await open(path)
            expect(await numbers()).toEqual([4, 5, number])
            await list()
            expect(await numbers()).toEqual([4, 5, 5.1, 5.2, 6])
            expect(await read()).toEqual({ [GATE]: 2, [part]: 2 })
            expect(await readTo()).toBe(number)
        })

        it.each(["?from=chapter-5-part-2", "#chapter-5-part-2", "?utm_source=5-part-2"])(
            "the whole chapter opened with the part behind its path (%s) stays too",
            async behind => {
                const { open, readTo } = await older(PARTS[1])
                for (const path of [`${GATE}${behind}`, PARTS[1]]) await open(path)
                expect(await numbers()).toEqual([4, 5, 5.2])
                expect(await read()).toEqual({ [GATE]: 2, [PARTS[1]]: 2 })
                expect(await readTo()).toBe(5.2)
            }
        )

        it.each([
            ["5-part-2?ref=latest", "5-part-2", 5.2, true],
            ["5-part-2#comments", "5-part-2", 5.2, true],
            ["5-part-2?style=paged", "5-part-2", 5.2, true],
            ["5-part-2?from=chapter-4", "5-part-2?ref=ch-6", 5.2, true],
            ["12-5-the-extra/3", "12-5-the-extra/1", 12.5, true],
            ["12-5.html?id=3", "12-5.html?ref=latest&id=3", 12.5, true],
            ["12-5.html?id=3", "12-5.html?id=4", 12.5, false],
            ["5", "5?from=chapter-5-part-2", 5.2, false],
            ["5-part-2?story=one", "5-part-2?story=two", 5.2, false],
            ["5-part-2?story=one", "5-part-2", 5.2, false],
            ["5-part-2?ref=13", "5-part-2?ref=14", 5.2, false],
            ["5-part-2#ch-13", "5-part-2#ch-14", 5.2, false]
        ])("a row at %s is the part listed at %s as %d: %s", (row, listed, number, same) => {
            const visit = { url: ORIGIN + at(row), sortKey: Math.trunc(number) }
            const part = { url: ORIGIN + at(listed), sortKey: number } as ChapterRecord
            expect(partsAmong([part])(visit)).toBe(same ? part : undefined)
        })

        it.each(["?ref=", "?from=ch-", "?from=ch-1&", "#a-", "/ch-1", "&style=a", "/"])(
            "a list of long addresses is compared quickly: %s",
            text => {
                const long = Array.from({ length: 500 }, (_, at) => ({
                    url: `${ORIGIN}/manga/demo/chapter-5-part-2-t${at}${text.repeat(1900 / text.length)}`,
                    sortKey: 5.2
                })) as ChapterRecord[]
                const started = process.cpuUsage()
                const partOf = partsAmong(long)
                for (const row of long) partOf({ ...row, sortKey: 5 })
                expect(process.cpuUsage(started).user / 1000).toBeLessThan(2000)
            }
        )

        it("stays too where the chapter is named behind the path", async () => {
            const at = (chapter: string) => `/read/lantern-keeper?chapter=${chapter}`
            const { id } = await stored("lantern-keeper", {
                name: "Lantern Keeper",
                series: "/manga/lantern-keeper",
                chapters: [[at("4"), 4]]
            })
            const part = { id: `${SITE}:chapter:lantern-keeper:5`, mangaId: id, sourceId: SITE, sortKey: 5 }
            await db.chapters.put({ ...part, title: "Ch.5", url: ORIGIN + at("5-part-2") })
            await trackExternalChapter({
                url: ORIGIN + at("5"),
                sourceId: SITE,
                number: 5,
                mangaInfo: { sourceMangaId: "lantern-keeper", mangaUrl: `${ORIGIN}/manga/lantern-keeper` }
            })
            expect((await db.chapters.toArray()).map(row => row.url).sort()).toEqual(
                ["4", "5", "5-part-2"].map(chapter => ORIGIN + at(chapter))
            )
        })

        it("a series with a part in its name keeps the whole chapter and the part", async () => {
            const series = "/manga/area-5-part-2"
            const chapters: [string, number][] = [[`${series}/episode-5-part-2`, 5]]
            const { id } = await stored("area-5-part-2", { name: "Area 5 Part 2", series, chapters })
            const listed = `${SITE}:chapter:area-5-part-2:5`
            const [chapter] = await db.chapters.toArray()
            const [progress] = await db.progress.toArray()
            await Promise.all([db.chapters.clear(), db.progress.clear()])
            await db.chapters.put({ ...chapter!, id: listed })
            await db.progress.put({ ...progress!, chapterId: listed })
            for (const page of ["episode-5", "episode-5-part-2", "episode-5"]) await visitUnadded(`${series}/${page}`)
            expect(await rows()).toEqual([
                [5, `${series}/episode-5`],
                [5.2, `${series}/episode-5-part-2`]
            ])
            expect((await db.manga.toArray()).map(title => title.id)).toEqual([id])
        })

        const SITES = [
            ["not added", false],
            ["added", true]
        ] as const
        it.each(SITES)("a list moves only the reading of the part, on a site %s", async (_name, added) => {
            const { open, list, readTo } = await older(PARTS[0], added)
            await list()
            expect(await rows()).toEqual([...LIST].reverse().map(([path, number]) => [number, path]))
            expect(await read()).toEqual({ [PARTS[0]]: 2 })
            await open(GATE)
            await list()
            expect(await numbers()).toEqual([4, 5, 5.1, 5.2, 6])
            expect(await read()).toEqual({ [GATE]: 2, [PARTS[0]]: 2 })
            expect(await readTo()).toBe(5.1)
        })

        it.each(SITES)("the whole chapter opened before a list stays read, on a site %s", async (_name, added) => {
            const { open, list, readTo } = await older(PARTS[0], added)
            await open(GATE)
            await list()
            await list()
            expect(await numbers()).toEqual([4, 5, 5.1, 5.2, 6])
            expect(await read()).toMatchObject({ [GATE]: 2 })
            expect(await readTo()).toBeGreaterThanOrEqual(5)
        })

        it.each([
            PARTS[0],
            `${PARTS[0]}/`,
            `${PARTS[0]}.html`,
            `${PARTS[0]}/1`,
            `${PARTS[0]}#top`,
            `${PARTS[0]}?style=list`,
            PARTS[0].replace("chapter-5-part", "Chapter-05-Part")
        ])("a part its source still numbers 5 is recorded on the row it has, opened as %s", async path => {
            await older(PARTS[0])
            const url = ORIGIN + path
            await trackExternalChapter({ url, sourceId: SITE, number: 5, numberFromSource: true })
            expect(await rows()).toEqual([
                [4, at("4")],
                [5, PARTS[0]]
            ])
        })

        const SHUFFLED = SITES.flatMap(([name, added]) =>
            [1, 2, 3, 4, 5, 6, 7, 8].map(seed => [name, seed, added] as const)
        )
        it.each(SHUFFLED)("nothing opened is lost in any order, on a site %s (seed %i)", async (_name, seed, added) => {
            let state = seed * 7919
            const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x80000000
            const { open, list, readTo } = await older(PARTS[seed % 2]!, added)
            const steps = [GATE, GATE, ...PARTS, "list", "list"]
                .map(step => ({ step, at: random() }))
                .sort((a, b) => a.at - b.at)
                .map(({ step }) => step)
            const opened: string[] = []
            let position = await readTo()
            for (const step of steps) {
                if (step === "list") await list()
                else {
                    opened.push(step)
                    await open(step)
                }
                expect(Object.keys(await read()), steps.join(" ")).toEqual(expect.arrayContaining(opened))
                expect(await readTo(), steps.join(" ")).toBeGreaterThanOrEqual(position)
                position = await readTo()
            }
            expect(await numbers()).toEqual([4, 5, 5.1, 5.2, 6])
            expect(position).toBe(5.2)
        })
    })

    describe("beside the whole chapter, whatever way the site writes its chapters", () => {
        const folder = "/manga/lantern-keeper"
        // The address of a chapter, whether the extension reads a part in it on a site that is not added (on an added one
        // it always does), and the address the site is added from.
        const SHAPES: [string, (chapter: string) => string, boolean, string][] = [
            ...["chapter-", "ch-", "chap-", "episode-", "ep-", "issue-"].map(
                (word): [string, (chapter: string) => string, boolean, string] => [
                    word,
                    chapter => `${folder}/${word}${chapter}`,
                    true,
                    "4-the-road"
                ]
            ),
            ["bare", chapter => `${folder}/${chapter}`, false, "4"],
            ["chapter/", chapter => `${folder}/chapter/${chapter}`, false, "4"],
            ["episode/", chapter => `${folder}/episode/${chapter}`, false, "4"],
            ["flat chapter-", chapter => `/lantern-keeper-chapter-${chapter}`, true, "4"],
            ["flat episode-", chapter => `/lantern-keeper-episode-${chapter}`, true, "4"],
            ["chapter-.html", chapter => `${folder}/chapter-${chapter}.html`, true, "4"],
            ["episode-.html", chapter => `${folder}/episode-${chapter}.html`, true, "4"],
            ["chapter-/1", chapter => `${folder}/chapter-${chapter}/1`, true, "4-the-road"],
            ["chapter//1.html", chapter => `${folder}/chapter/${chapter}/1.html`, false, "4"]
        ]
        const RUNS = SHAPES.flatMap(([name, make, detected, from]) =>
            [1, 2, 3, 4, 5, 6].flatMap(seed =>
                [false, true].map(added => ({ name, make, parts: detected || added, from: make(from), seed, added }))
            )
        )
        const readPaths = async () => {
            const done = new Set((await db.progress.toArray()).filter(row => row.completed).map(row => row.chapterId))
            return (await db.chapters.toArray()).filter(row => done.has(row.id)).map(row => new URL(row.url).pathname)
        }
        it.each(RUNS)(
            "$name keeps every chapter opened (added: $added, seed $seed)",
            async ({ make, parts, from, seed, added }) => {
                let state = seed * 104729
                const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x80000000
                const whole = make("5")
                const both = [make("5-part-1"), make("5-part-2")] as const
                const list: [string, number][] = [
                    [make("6"), 6],
                    [both[1], 5.2],
                    [both[0], 5.1],
                    [whole, 5],
                    [make("4"), 4]
                ]
                const title = await withPartAsFive(
                    both[seed % 2]!,
                    added,
                    parts ? list : list.filter(row => row[1] % 1 === 0),
                    from
                )
                const steps = [whole, whole, ...both, "list", "list"]
                    .map(step => ({ step, at: random() }))
                    .sort((a, b) => a.at - b.at)
                    .map(({ step }) => step)
                const opened: string[] = []
                let position = await title.readTo()
                for (const step of steps) {
                    if (step === "list") await title.list()
                    else {
                        const visited = (await title.open(step)) as { supported?: boolean; tracked?: boolean }
                        expect(visited.tracked ?? visited.supported, step).toBe(step === whole || parts)
                        if (step === whole || parts) opened.push(step)
                    }
                    expect(await readPaths(), steps.join(" ")).toEqual(expect.arrayContaining(opened))
                    expect(await title.readTo(), steps.join(" ")).toBeGreaterThanOrEqual(position)
                    position = await title.readTo()
                }
                expect(position).toBe(parts ? 5.2 : 5)
            }
        )
    })

    it.each([3, null])("a position set back to %s stays when a list is read", async position => {
        const { id } = await stored("lantern-keeper", {
            name: "Lantern Keeper",
            series: "/manga/lantern-keeper",
            chapters: [[at("5-part-2"), 5]]
        })
        await setChapterNumbers(id, { lastReadChapterNumber: position })
        await recordPageList(at("5-part-2"), [at("5-part-2"), at("5-part-1"), at("4"), at("3")])
        expect(await numbers()).toEqual([3, 4, 5.1, 5.2])
        expect((await db.manga.get(id))!.lastReadChapterNumber).toBe(position ?? undefined)
    })

    it("also where an earlier list gave the row", async () => {
        const { id } = await stored("lantern-keeper", {
            name: "Lantern Keeper",
            series: "/manga/lantern-keeper",
            chapters: [[at("5-part-2"), 5]]
        })
        const listed = "detected:reader.example:chapter:lantern-keeper:5"
        const [chapter] = await db.chapters.toArray()
        const [progress] = await db.progress.toArray()
        await Promise.all([db.chapters.clear(), db.progress.clear()])
        await db.chapters.put({ ...chapter!, id: listed, title: "Read" })
        await db.progress.put({ ...progress!, chapterId: listed })
        await setChapterNumbers(id, { lastReadChapterNumber: 3 })
        await recordPageList(at("5-part-2"), [at("5-part-2"), at("5-part-1"), at("4"), at("3")])
        expect((await db.manga.get(id))!.lastReadChapterNumber).toBe(3)
    })

    it("two parts read as the whole one, one from a list and one from a visit, are both read", async () => {
        const { id } = await stored("lantern-keeper", {
            name: "Lantern Keeper",
            series: "/manga/lantern-keeper",
            chapters: [[at("5-part-3"), 5]]
        })
        const listed = "detected:reader.example:chapter:lantern-keeper:5"
        const [[chapter], [progress]] = await Promise.all([db.chapters.toArray(), db.progress.toArray()])
        await db.chapters.put({ ...chapter!, id: listed, title: "Read", url: ORIGIN + at("5-part-2") })
        await db.progress.put({ ...progress!, chapterId: listed })
        await recordPageList(at("5-part-3"), [at("5-part-3"), at("5-part-2"), at("5-part-1")])
        expect(await numbers()).toEqual([5.1, 5.2, 5.3])
        expect((await db.manga.get(id))!.lastReadChapterNumber).toBe(5.3)
    })

    it("opening a part read before adds nothing to the history", async () => {
        const { id } = await stored("lantern-keeper", {
            name: "Lantern Keeper",
            series: "/manga/lantern-keeper",
            chapters: [[at("5-part-2"), 5]]
        })
        const event = { mangaId: id, chapterId: `${id}:ext:ch-5`, occurredAt: 1 }
        await db.historyEvents.bulkAdd([
            { ...event, type: "started" },
            { ...event, type: "completed" }
        ])
        await visitUnadded(at("5-part-2"))
        expect((await db.historyEvents.toArray()).map(({ type, chapterId }) => [type, chapterId])).toEqual([
            ["started", `${id}:ext:ch-5.2`],
            ["completed", `${id}:ext:ch-5.2`]
        ])
    })

    it("opening the part again files it as that part, with its reading", async () => {
        const { id } = await stored("lantern-keeper", {
            name: "Lantern Keeper",
            series: "/manga/lantern-keeper",
            chapters: [[at("5-part-2"), 5]]
        })
        settings.markReadOnVisit = false
        await visitUnadded(at("5-part-2"))
        expect(await rows()).toEqual([[5.2, at("5-part-2")]])
        expect(await db.manga.get(id)).toMatchObject({
            lastReadChapterNumber: 5.2,
            latestChapterNumber: 5.2,
            lastReadChapterId: `${id}:ext:ch-5.2`
        })
        expect((await db.progress.toArray()).map(row => [row.chapterId, row.completed])).toEqual([
            [`${id}:ext:ch-5.2`, true]
        ])
    })
})

describe("a site that counts its chapters from 1 in every volume", () => {
    it("keeps chapter 2 of both volumes, each with its reading", async () => {
        const read = ["/manga/demo/vol-2/2", "/manga/demo/vol-3/2"]
        for (const path of read) await visitUnadded(path)
        expect((await rows()).map(([, path]) => path).sort()).toEqual(read)
        expect((await db.progress.toArray()).map(row => row.completed)).toEqual([true, true])
        expect(await titles()).toEqual(["demo-vol-2 read 2", "demo-vol-3 read 2"])
    })
})

describe("the second version of a half chapter", () => {
    it("is still the half chapter", async () => {
        await visitUnadded("/manga/lantern-keeper/chapter-12-5-v-2")
        expect(await numbers()).toEqual([12.5])
    })
})

describe("moving to a news post inside the page", () => {
    it.each(["/news/chapter-1100", "/english/news/chapter-1100"])("%s shows no followed panel", async post => {
        addSiteFrom(post.startsWith("/english") ? "/english/demo-title/chapter-12" : "/demo-title/chapter-12")
        const ask = (path: string) =>
            readerHandlers["panel:resolve-mode"]!({ type: "panel:resolve-mode", url: ORIGIN + path }, senderAt(path))
        expect(await ask(post)).toBeNull()
        expect(await ask(post.replace("news", "demo-title"))).toMatchObject({ mode: "followed" })
        await visit(post)
        expect(await db.manga.count()).toBe(0)
    })
})

describe("a series whose name holds the chapter number", () => {
    const at = (chapter: string) => `/manga/2-5-dimension-demo/chapter-${chapter}`
    it("chapter 2 keeps its own address in a list and after the other page is opened", async () => {
        addSiteFrom("/manga/other-title/chapter-1-the-start")
        await visit(at("1"))
        await recordPageList(at("1"), [at("3"), at("2-5-the-title"), at("2"), at("1")])
        expect(await rows()).toContainEqual([2, at("2")])
        await visit(at("2-5-the-title"))
        expect(await rows()).toContainEqual([2, at("2")])
    })
})
