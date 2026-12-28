import "fake-indexeddb/auto"
import { draftProfileFromChapterPage, parseProfile } from "@amr/source-engine"
import { sourceRegistry } from "@amr/sources"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"

const notifyNewChapters = vi.hoisted(() => vi.fn())
vi.mock("../updates/notifications", () => ({ notifyNewChapters }))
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

const { db } = await import("../../core/db/database")
const { readerHandlers } = await import("./handlers")
const { captureChapter } = await import("./capture")
const { registerProfile } = await import("../sources/arch-sources")
const { clearSourceResponseCaches, resolveChapterUrl } = await import("../sources/sources")
const { _resetRefreshCooldownForTests } = await import("../updates/chapter-cache")

const ORIGIN = "https://reader.example"
const senderAt = (path: string) =>
    ({ sender: { tab: { url: ORIGIN + path }, url: ORIGIN + path } }) as unknown as HandlerContext

function addSiteFrom(path: string, storedChapterPattern?: string, otherChapterShapes: string[] = []) {
    const draft = draftProfileFromChapterPage({
        url: ORIGIN + path,
        ogSiteName: "Reader Example",
        links: [],
        images: []
    })
    const profile = draft!.profile as { match: Record<string, unknown> }
    const match = { ...profile.match, ...(storedChapterPattern ? { chapter: storedChapterPattern } : {}) }
    const parsed = parseProfile({ ...profile, match })
    expect(parsed.ok && registerProfile(parsed.profile, otherChapterShapes)).toBeTruthy()
}
const visit = (path: string) => captureChapter(ORIGIN + path)
const visitUnaddedSite = (path: string, label?: string) =>
    readerHandlers["work:track-detected"]!(
        { type: "work:track-detected", url: ORIGIN + path, ...(label && { label }) },
        senderAt(path)
    )
const markRead = (path: string) =>
    readerHandlers["chapter:track"]!({ type: "chapter:track", url: ORIGIN + path }, senderAt(path))
const recordPageList = (path: string, paths: string[], labels: string[] = []) =>
    readerHandlers["work:record-chapter-list"]!(
        {
            type: "work:record-chapter-list",
            url: ORIGIN + path,
            items: paths.map((p, i) => ({ url: ORIGIN + p, text: labels[i] ?? "Read" }))
        },
        senderAt(path)
    )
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
    notifyNewChapters.mockClear()
    clearSourceResponseCaches()
    settings.autoAdd = true
})

const ENDINGS: [string, number][] = [
    ["14-2-years-later", 14],
    ["15-100-days-left", 15],
    ["9-10-minutes", 9],
    ["12-5-the-title", 12],
    ["12-5", 12.5],
    ["12.5", 12.5],
    ["12_5", 12.5],
    ["12.5-the-title", 12.5],
    ["12-5.html", 12.5],
    ["12-5-2024-01-05", 12.5],
    ["12-5-eng-li", 12.5],
    ["12-5-RAW", 12.5],
    ["12-5-hq", 12.5],
    ["12-5-extra", 12.5],
    ["12-5-bahasa-indonesia", 12.5],
    ["12-2024-01-05", 12]
]

describe.each(["/manga/demo-title/chapter-", "/manga/demo-title/demo-title-chapter-"])(
    "a site added from a titled chapter at %s",
    stem => {
        beforeEach(() => addSiteFrom(`${stem}11-the-big-fight`))

        it.each(ENDINGS)("%s is chapter %d for a visit", async (ending, number) => {
            await visit(stem + ending)
            expect(await numbers()).toEqual([number])
        })

        it.each(ENDINGS)("%s is chapter %d for Mark read", async (ending, number) => {
            await markRead(stem + ending)
            expect(await numbers()).toEqual([number])
        })

        it.each(ENDINGS)("%s is chapter %d in the page's own list", async (ending, number) => {
            await visit(`${stem}1-the-start`)
            await recordPageList(`${stem}1-the-start`, [stem + ending])
            expect(await numbers()).toEqual([1, number])
        })

        it.each(ENDINGS)("%s makes one row for a visit, Mark read and the list together", async (ending, number) => {
            await visit(stem + ending)
            await markRead(stem + ending)
            await recordPageList(stem + ending, [stem + ending])
            expect(await numbers()).toEqual([number])
        })
    }
)

describe.each(["/manga/demo-title/chapter-", "/demo-title-chapter-"])("a site that is not added, at %s", stem => {
    it.each(ENDINGS)("%s is chapter %d for a visit and the page's own list", async (ending, number) => {
        await visitUnaddedSite(stem + ending)
        await recordPageList(stem + ending, [stem + ending])
        expect(await numbers()).toEqual([number])
    })
})

describe("a titled half chapter on a site that is not added, which the page calls Chapter 6.5", () => {
    const LABELS = ["Chapter 5 - End of Days", "Chapter 6 - Homecoming", "Chapter 6.5 - Last Light"]
    const ENDINGS = ["5-end-of-days", "6-homecoming", "6-5-last-light"]
    const PATHS = ENDINGS.map(ending => `/manga/demo-title/chapter-${ending}`)
    const right = PATHS.map((path, i) => [[5, 6, 6.5][i], path, true])
    const read = async () => {
        const marks = new Set((await db.progress.toArray()).flatMap(row => (row.completed ? [row.chapterId] : [])))
        const found = (await db.chapters.toArray()).sort((a, b) => a.sortKey - b.sortKey)
        return found.map(({ id, url, sortKey }) => [sortKey, new URL(url).pathname, marks.has(id)])
    }
    const ORDERS = [
        [0, 1, 2],
        [2, 1, 0],
        [1, 2, 0],
        [2, 0, 1]
    ]

    it.each(ORDERS)("is read as itself where a list names it, opened in the order %i %i %i", async (...order) => {
        for (const i of order) {
            await visitUnaddedSite(PATHS[i]!)
            await recordPageList(PATHS[i]!, PATHS, LABELS)
        }
        expect(await read()).toEqual(right)
        expect((await db.manga.toArray())[0]!.lastReadChapterNumber).toBe(6.5)
    })

    it.each(ORDERS)("is read as itself where only its own page names it, in the order %i %i %i", async (...order) => {
        for (const i of order) await visitUnaddedSite(PATHS[i]!, `Demo Title ${LABELS[i]!}`)
        expect(await read()).toEqual(right)
        expect((await db.manga.toArray())[0]!.lastReadChapterNumber).toBe(6.5)
    })

    it.each(ORDERS)("is read as itself without a series folder, in the order %i %i %i", async (...order) => {
        const flat = ENDINGS.map(ending => `/demo-title-chapter-${ending}`)
        for (const i of order) await visitUnaddedSite(flat[i]!, `Demo Title ${LABELS[i]!}`)
        expect(await read()).toEqual(flat.map((path, i) => [[5, 6, 6.5][i], path, true]))
    })

    it.each([
        ["14-2-years-later", "Chapter 14 - 2 Years Later"],
        ["14-2-years-later", "Chapter 14.5"],
        ["14-2-years-later", "Chapter 2.5"],
        ["14-2024-01-05", "Chapter 14.2024"],
        ["14-105", "Chapter 14.105"]
    ])("%s stays the whole chapter under the label %s", async (ending, label) => {
        const path = `/manga/demo-title/chapter-${ending}`
        await visitUnaddedSite(path, label)
        await recordPageList(path, [path], [label])
        expect(await read()).toEqual([[14, path, true]])
    })
})

describe("a half chapter that was first seen without its name, on a site that is not added", () => {
    const at = (ending: string) => `/manga/demo-title/chapter-${ending}`
    const [HERE, PART, NEXT] = ["12-the-calm", "13-1-the-gate", "14-the-sea"].map(at) as [string, string, string]
    const WHOLE = at("13-homecoming")
    const NAMES = new Map([
        [HERE, "Chapter 12 - The Calm"],
        [PART, "Chapter 13.1 - The Gate"],
        [WHOLE, "Chapter 13 - Homecoming"],
        [NEXT, "Chapter 14 - The Sea"]
    ])
    const recordNames = (...paths: string[]) =>
        recordPageList(
            HERE,
            paths,
            paths.map(path => NAMES.get(path)!)
        )
    const read = async () => {
        const marks = new Set((await db.progress.toArray()).flatMap(row => (row.completed ? [row.chapterId] : [])))
        const found = (await db.chapters.toArray()).sort((a, b) => a.sortKey - b.sortKey)
        return found.map(({ id, sortKey }) => [sortKey, marks.has(id)])
    }
    const title = async () => (await db.manga.toArray())[0]!
    const WAYS = [PART, `${PART}/`, `${PART}?ref=latest`, `${PART}#comments`]

    it.each(WAYS)("%s opened, then named by the list: one chapter, read", async opened => {
        await visitUnaddedSite(HERE)
        await visitUnaddedSite(opened)
        await recordNames(HERE, PART, NEXT)
        expect(await read()).toEqual([
            [12, true],
            [13.1, true],
            [14, false]
        ])
        expect(await title()).toMatchObject({ lastReadChapterNumber: 13.1, latestChapterNumber: 14 })
    })

    it.each(WAYS)("%s listed without its name and read, then named: one chapter, read, not announced", async first => {
        await visitUnaddedSite(HERE)
        await recordPageList(HERE, [HERE, first], ["Chapter 12 - The Calm", "Latest"])
        await visitUnaddedSite(first)
        expect(await read()).toEqual([
            [12, true],
            [13, true]
        ])
        await recordNames(HERE, PART)
        expect(await read()).toEqual([
            [12, true],
            [13.1, true]
        ])
        expect(await title()).toMatchObject({ lastReadChapterNumber: 13.1, latestChapterNumber: 13.1 })
        expect((await db.historyEvents.toArray()).map(event => event.chapterId)).toContain(
            (await title()).lastReadChapterId
        )
        expect(notifyNewChapters).not.toHaveBeenCalled()
    })

    it.each(WAYS)("%s leaves a chapter 13 at a page of its own alone", async first => {
        await visitUnaddedSite(HERE)
        await visitUnaddedSite(WHOLE)
        await recordNames(HERE, WHOLE, PART)
        await visitUnaddedSite(first)
        expect(await read()).toEqual([
            [12, true],
            [13, true],
            [13.1, true]
        ])
        expect((await db.chapters.toArray()).find(({ sortKey }) => sortKey === 13)!.url).toBe(ORIGIN + WHOLE)
    })

    it("read at one address stays apart from a half that only a word behind it tells from it", async () => {
        const [one, two] = ["one", "two"].map(story => `${PART}?story=${story}`) as [string, string]
        await visitUnaddedSite(HERE)
        await visitUnaddedSite(one)
        await recordPageList(HERE, [HERE, two, NEXT], ["Chapter 12", "Chapter 13.1 - The Gate", "Chapter 14"])
        expect(await read()).toEqual([
            [12, true],
            [13, true],
            [13.1, false],
            [14, false]
        ])
        expect(await title()).toMatchObject({ lastReadChapterNumber: 13 })
    })
})

describe("the latest chapter of a title on a site that is not added", () => {
    const at = (ending: string) => `/manga/demo-title/chapter-${ending}`
    // Only the next chapter opened shows that the first was a part or a half, so that one moves on its visit.
    it.each([
        ["12-the-calm", ["13-2-the-gate", "13-1-the-gate"], 13.2],
        ["12-the-calm", ["13-1-the-gate", "13-2-the-gate"], 13.2],
        ["12-the-calm", ["13-3-the-gate", "13-2-the-gate", "13-1-the-gate"], 13.3],
        ["2-vf", ["4-5-vf", "3-vf"], 4.5]
    ])("%s listed, then %j opened: is the last of them, as is the one read", async (listed, opened, last) => {
        await visitUnaddedSite(at(listed))
        await recordPageList(at(listed), [at(listed)])
        for (const ending of opened) await visitUnaddedSite(at(ending))
        const [title] = await db.manga.toArray()
        expect(title).toMatchObject({ lastReadChapterNumber: last, latestChapterNumber: last })
        expect(await db.chapters.get(title!.latestChapterId!)).toMatchObject({ sortKey: last })
    })
})

describe("a flat site whose addresses all end in the same words", () => {
    const at = (number: string) => `/demo-title-chapter-${number}-bahasa-indonesia`
    const EACH = ["11", "12", "12-5", "13"].map(at)

    it.each(["12", "12-5"])("added from chapter %s: visits and the page's list agree", async from => {
        addSiteFrom(at(from))
        for (const path of EACH) await visit(path)
        await recordPageList(at("12"), EACH)
        expect(await rows()).toEqual([11, 12, 12.5, 13].map((number, i) => [number, EACH[i]]))
    })

    it.each(["12", "12-5"])("not added, seen first at chapter %s: visits and the page's list agree", async from => {
        await visitUnaddedSite(at(from))
        await recordPageList(at(from), EACH)
        await visitUnaddedSite(at("12-5"))
        expect(await rows()).toEqual([11, 12, 12.5, 13].map((number, i) => [number, EACH[i]]))
        expect((await db.manga.toArray())[0]!.lastReadChapterNumber).toBe(12.5)
    })
})

// A title can start with a 2, so only a 5 behind the number of another page's chapter is a half.
describe.each([
    ["12-2-the-title", 12, []],
    ["12-5-the-title", 12.5, [[12.5, "/manga/demo-title/chapter-12-5-the-title"]]]
])("a plain chapter 12 beside %s, which is %d", (other, number, half) => {
    const at = (ending: string) => `/manga/demo-title/chapter-${ending}`
    const plain = [[11, at("11")], [12, at("12")], ...half]

    it.each([
        ["first", [other, "12", "11"]],
        ["last", ["12", other, "11"]]
    ])("keeps its own address when the other is listed %s", async (_, endings) => {
        addSiteFrom(at("1-the-start"))
        await visit(at("11"))
        await recordPageList(at("11"), endings.map(at))
        expect(await rows()).toEqual(plain)
    })

    it("keeps its own address when the other page is opened, by a visit or Mark read", async () => {
        addSiteFrom(at("1-the-start"))
        await visit(at("11"))
        await recordPageList(at("11"), [at("12"), at("11")])
        await visit(at(other))
        await markRead(at(other))
        expect(await rows()).toEqual(plain)
        expect((await db.manga.toArray())[0]!.lastReadChapterNumber).toBe(number)
    })

    it("takes its row back from the other page once it is listed", async () => {
        addSiteFrom(at("1-the-start"))
        await visit(at("11"))
        await visit(at(other))
        await recordPageList(at("11"), [at(other), at("12"), at("11")])
        expect(await rows()).toEqual(plain)
    })

    it("keeps its own address on a site that is not added", async () => {
        await visitUnaddedSite(at("11"))
        await visitUnaddedSite(at("12"))
        await visitUnaddedSite(at(other))
        expect(await rows()).toEqual(plain)
    })
})

describe("an address that does not use the word chapter", () => {
    const at = (number: string) => `/manga/demo-title/ch-${number}`

    it("gives Mark read the number a visit gives", async () => {
        addSiteFrom(at("12"))
        await markRead(at("13-5"))
        expect(await numbers()).toEqual([13.5])
    })

    it("gives Mark read that number on the site's other chapter shape too", async () => {
        addSiteFrom("/manga/demo-title/chapter-12", undefined, ["^/manga/([^/]+)/ch-(\\d{1,6}(?:[._-]\\d{1,6})?)/?$"])
        await markRead(at("13-5"))
        expect(await numbers()).toEqual([13.5])
    })

    const WORDS = ["chapter", "chap", "ch", "episode", "ep", "issue"]
    it.each(WORDS.flatMap(word => ["", "-the-gate"].map(ending => [word, ending] as const)))(
        "gives Mark read its number far past the known chapters: /%s-150%s",
        async (word, ending) => {
            const at = (number: number) => `/manga/demo-title/${word}-${number}${ending}`
            addSiteFrom(at(12))
            await visit(at(12))
            await markRead(at(150))
            expect(await rows()).toEqual([
                [12, at(12)],
                [150, at(150)]
            ])
        }
    )

    it("finds the open chapter by that number when its address is not the listed one", async () => {
        addSiteFrom(at("12-the-start"))
        await visit(at("12"))
        await recordPageList(at("12"), [at("12"), at("13-the-gate"), at("14")])
        const answer = await readerHandlers["chapter:siblings"]!(
            { type: "chapter:siblings", url: ORIGIN + at("13-the-old-gate") },
            senderAt(at("13-the-old-gate"))
        )
        expect(answer).toMatchObject({ prevUrl: ORIGIN + at("12"), nextUrl: ORIGIN + at("14") })
    })
})

describe("a post in a news or blog area", () => {
    const STORED_BY_0_35_3 = "^/([^/]+)/chapter-([0-9]{1,6}(?:[._-][0-9]{1,6})?)/?$"

    it.each([
        ["/demo-title/chapter-12-the-gate", undefined, "/news/chapter-1100-release-date-and-spoilers"],
        ["/demo-title/demo-title-chapter-12-the-gate", undefined, "/news/demo-title-chapter-1100-release-date"],
        ["/demo-title/demo-title-chapter-12-the-gate", undefined, "/blog/other-title-chapter-30-delayed"],
        ["/demo-title/chapter-12", STORED_BY_0_35_3, "/news/chapter-1100"],
        ["/demo-title/chapter-12", undefined, "/forum/chapter-30"],
        ["/demo-title/chapter-12-the-gate", undefined, "/help/chapter-3-will-not-load"]
    ])("site added from %s (stored pattern %s): %s records nothing", async (from, stored, post) => {
        addSiteFrom(from, stored)
        await visit(post)
        await markRead(post)
        expect(await readerHandlers["page:current"]!({ type: "page:current" }, senderAt(post))).toMatchObject({
            supported: false
        })
        settings.autoAdd = false
        await visit(post)
        expect(await db.manga.count()).toBe(0)
        expect(await db.chapters.count()).toBe(0)
    })

    it.each([
        ["/stories/demo-title/chapter-12", "/stories/help/chapter-3"],
        ["/komik/demo-title/chapter-12", "/komik/album/chapter-3"],
        ["/book/demo-title/chapter-12", "/book/lesson/chapter-3"],
        ["/projects/demo-title/chapter-12", "/projects/watch/chapter-3"],
        ["/demo-title/chapter-12", "/help/chapter-3"],
        ["/en/demo-title/chapter-12", "/en/album/chapter-3"],
        ["/demo-title/volume-2/chapter-12", "/lesson/volume-1/chapter-3"]
    ])("site added from %s: the series at %s is recorded", async (from, path) => {
        addSiteFrom(from)
        await visit(path)
        await markRead(path)
        expect(await numbers()).toEqual([3])
        expect(await readerHandlers["page:current"]!({ type: "page:current" }, senderAt(path))).toMatchObject({
            supported: true,
            pageType: "chapter"
        })
    })

    it.each(["/help", "/en/help"])("a series at %s that the library holds keeps working", async series => {
        const folder = series.slice(0, -"/help".length)
        addSiteFrom(`${folder}/demo-title/chapter-12`)
        const id = "reader.example:manga:help"
        const read = async () => (await db.manga.get(id))?.lastReadChapterNumber
        await db.manga.put({
            id,
            title: "Help",
            normalizedTitle: "help",
            sourceId: "reader.example",
            sourceMangaId: "help",
            sourceUrl: `${ORIGIN}${series}/chapter-2`,
            mangaUrl: ORIGIN + series,
            authors: [],
            status: "unknown",
            addedAt: 1,
            updatedAt: 1,
            lastReadChapterNumber: 2,
            latestChapterNumber: 5
        })
        await visit(`${series}/chapter-3`)
        expect(await read()).toBe(3)
        await markRead(`${series}/chapter-4`)
        expect(await read()).toBe(4)
        settings.autoAdd = false
        await visit(`${series}/chapter-5`)
        expect(await read()).toBe(5)
        expect((await resolveChapterUrl(`${ORIGIN}${series}/chapter-5`)).chapter.sortKey).toBe(5)
        await recordPageList(`${series}/chapter-5`, [`${series}/chapter-6`, `${series}/chapter-5`])
        expect((await db.manga.get(id))?.latestChapterNumber).toBe(6)
        expect(await db.manga.count()).toBe(1)
    })

    it.each(["/good-news/chapter-3-the-letter", "/news-from-the-front/chapter-3-the-letter"])(
        "a real series at %s is still recorded",
        async path => {
            addSiteFrom("/demo-title/chapter-12-the-gate")
            await visit(path)
            expect(await numbers()).toEqual([3])
        }
    )
})

describe("whether the library holds the title of the page", () => {
    const isHeld = async (path: string) =>
        await readerHandlers["page:current"]!({ type: "page:current" }, senderAt(path))

    it("is told to the popup for this series alone, on any of its chapters", async () => {
        addSiteFrom("/manga/demo-title/chapter-12")
        expect(await isHeld("/manga/demo-title/chapter-12")).not.toHaveProperty("inLibrary")
        await visit("/manga/demo-title/chapter-12")
        expect(await isHeld("/manga/demo-title/chapter-12")).toMatchObject({ inLibrary: true })
        expect(await isHeld("/manga/demo-title/chapter-13")).toMatchObject({ inLibrary: true })
        expect(await isHeld("/manga/demo-title-two/chapter-12")).not.toHaveProperty("inLibrary")
    })
})
