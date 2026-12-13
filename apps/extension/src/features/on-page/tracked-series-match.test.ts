import "fake-indexeddb/auto"
import { parseProfile } from "@amr/source-engine"
import { sourceRegistry } from "@amr/sources"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"

const notify = vi.hoisted(() => vi.fn())
vi.mock("../updates/notifications", () => ({ notifyNewChapters: notify }))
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

const { db } = await import("../../core/db/database")
const { readerHandlers } = await import("./handlers")
const { captureChapter } = await import("./capture")
const { registerProfile } = await import("../sources/arch-sources")
const { clearSourceResponseCaches } = await import("../sources/sources")
const { _resetRefreshCooldownForTests } = await import("../updates/chapter-cache")

const ctx: HandlerContext = { sender: {} as HandlerContext["sender"] }
const ORIGIN = "https://reader.example"
const pages = new Map<string, string>()
vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
        const url = new URL(String(input))
        const body = pages.get(url.pathname)
        const response = new Response(body ?? "", { status: body === undefined ? 404 : 200 })
        Object.defineProperty(response, "url", { value: url.toString() })
        return response
    })
)

beforeEach(async () => {
    sourceRegistry.unregister("reader.example")
    await Promise.all(db.tables.map(table => table.clear()))
    _resetRefreshCooldownForTests()
    store.clear()
    pages.clear()
    notify.mockClear()
    clearSourceResponseCaches()
})

type ProfileOver = { id?: string; host?: string; manga: string; chapter: string; template: string }
function addSite(o: ProfileOver) {
    const host = o.host ?? "reader.example"
    const parsed = parseProfile({
        profileFormat: 2,
        id: o.id ?? host,
        name: "Reader Example",
        engine: "generic",
        numberingKind: "chapter",
        origin: `https://${host}`,
        domains: [host],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${host}/*`],
        match: { manga: o.manga, chapter: o.chapter },
        series: { urlTemplate: o.template, titlePattern: "<title>(?<title>[^<]+)</title>" }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    if (!registerProfile(parsed.profile)) throw new Error("not registered")
}
const row = (over: Record<string, unknown>) =>
    ({
        title: "Quiet Garden",
        normalizedTitle: "quiet garden",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: "reader.example",
        ...over
    }) as never
const track = (url: string) => readerHandlers["chapter:track"]!({ type: "chapter:track", url } as never, ctx)
const view = async () =>
    Object.fromEntries((await db.manga.toArray()).map(m => [m.id, m.lastReadChapterNumber])) as Record<string, unknown>

beforeEach(() => {
    settings.autoAdd = true
    for (const s of sourceRegistry.list())
        if (s.manifest.id.includes("example")) sourceRegistry.unregister(s.manifest.id)
})

// The series page is /manga/<series>/ and its chapters sit at the root, /<series>-chapter-<n>/. The profile's
// chapter pattern has no series group, so the source's rule answers "no series" for a chapter address.
describe("a chapter address the source reads no series from", () => {
    beforeEach(async () => {
        addSite({
            manga: "^/manga/([^/]+)/?$",
            chapter: "^/[a-zA-Z0-9][a-zA-Z0-9._-]*chapter[a-zA-Z0-9._-]*/?$",
            template: "/manga/{slug}/"
        })
        await db.manga.put(
            row({
                id: "reader.example:manga:quiet-garden",
                sourceMangaId: "quiet-garden",
                mangaUrl: `${ORIGIN}/manga/quiet-garden/`,
                sourceUrl: `${ORIGIN}/quiet-garden-chapter-10/`,
                lastReadChapterNumber: 10,
                latestChapterNumber: 10,
                notes: "my note",
                rating: 5,
                categories: ["fav"]
            })
        )
    })
    const kept = async () => {
        const m = await db.manga.get("reader.example:manga:quiet-garden")
        return [await db.manga.count(), m?.lastReadChapterNumber, m?.notes, m?.rating, m?.addedAt]
    }
    it("a visit keeps the title when the page cannot be read", async () => {
        await captureChapter(`${ORIGIN}/quiet-garden-chapter-11/`)
        expect(await kept()).toEqual([1, 11, "my note", 5, 1])
    })
    it("a visit to an earlier chapter does not move the read position back", async () => {
        await captureChapter(`${ORIGIN}/quiet-garden-chapter-3/`)
        expect(await kept()).toEqual([1, 10, "my note", 5, 1])
    })
    it("Mark read keeps the title when the page cannot be read", async () => {
        await track(`${ORIGIN}/quiet-garden-chapter-11/`)
        expect(await kept()).toEqual([1, 11, "my note", 5, 1])
    })
    it("records the read with auto-add off", async () => {
        settings.autoAdd = false
        await captureChapter(`${ORIGIN}/quiet-garden-chapter-11/`)
        expect(await kept()).toEqual([1, 11, "my note", 5, 1])
    })
    it("finds an older title under another id", async () => {
        await db.manga.clear()
        await db.manga.put(
            row({
                id: "elsewhere.example:manga:qg",
                sourceMangaId: "quiet-garden",
                mangaUrl: `${ORIGIN}/manga/quiet-garden/`,
                sourceUrl: `${ORIGIN}/quiet-garden-chapter-10/`,
                lastReadChapterNumber: 10
            })
        )
        await captureChapter(`${ORIGIN}/quiet-garden-chapter-11/`)
        expect(await view()).toEqual({ "elsewhere.example:manga:qg": 11 })
    })
})

describe("an older row whose stored address is a folder", () => {
    it.each([
        ["/comics/action/", "action", "visit"],
        ["/comics/action/", "action", "Mark read"],
        ["/manga/en/", "en", "Mark read"]
    ])("a second series does not land on it (%s, %s, %s)", async (folder, name, how) => {
        addSite({
            manga: `^${folder}([^/]+)/?$`,
            chapter: `^${folder}([^/]+)/chapter-([0-9]+)/?$`,
            template: `${folder}{slug}`
        })
        const id = `reader.example:manga:${name}`
        await db.manga.put(
            row({
                id,
                mangaUrl: `${ORIGIN}${folder}`,
                sourceUrl: `${ORIGIN}${folder}quiet-garden/chapter-10`,
                lastReadChapterNumber: 10
            })
        )
        await (how === "visit" ? captureChapter : track)(`${ORIGIN}${folder}iron-harbor/chapter-40`)
        expect(await view()).toEqual({ [id]: 10, "reader.example:manga:iron-harbor": 40 })
    })
})

describe("a library the old bug damaged", () => {
    const A = "reader.example:manga:quiet-garden"
    const at = (s: string, n: number) => `${ORIGIN}/novel/${s}/chapter-${n}`
    beforeEach(() =>
        addSite({
            manga: "^/novel/([^/]+)/?$",
            chapter: "^/novel/([^/]+)/chapter-([0-9]+)/?$",
            template: "/novel/{slug}"
        })
    )
    const series = async () => {
        const m = await db.manga.get(A)
        return [m?.sourceMangaId, m?.mangaUrl]
    }
    const own = ["quiet-garden", `${ORIGIN}/novel/quiet-garden`]

    it("reopening a chapter of the second series filed on the first title leaves the first on its series", async () => {
        await db.manga.put(
            row({
                id: A,
                sourceMangaId: "quiet-garden",
                mangaUrl: own[1],
                sourceUrl: at("quiet-garden", 10),
                lastReadChapterNumber: 40
            })
        )
        await db.chapters.put({
            id: `${A}:ext:ch-40`,
            mangaId: A,
            sourceId: "reader.example",
            title: "Chapter 40",
            url: at("iron-harbor", 40),
            sortKey: 40
        })
        await captureChapter(at("iron-harbor", 40))
        expect(await series()).toEqual(own)
    })

    it("the first series, opened again, lets go of the second series' latest link", async () => {
        await db.manga.put(
            row({
                id: A,
                sourceMangaId: "iron-harbor",
                mangaUrl: `${ORIGIN}/novel/iron-harbor`,
                sourceUrl: at("iron-harbor", 41),
                lastReadChapterNumber: 10
            })
        )
        settings.autoAdd = false
        await captureChapter(at("quiet-garden", 11))
        settings.autoAdd = true
        expect(await series()).toEqual(own)
        await captureChapter(at("iron-harbor", 45))
        expect(await series()).toEqual(own)
        expect(await view()).toEqual({ [A]: 11, "reader.example:manga:iron-harbor": 45 })
    })

    it("a title moved here is not passed over for another whose latest link names its series", async () => {
        await db.manga.put(
            row({
                id: "a.example:manga:q",
                sourceMangaId: "quiet-garden",
                mangaUrl: own[1],
                sourceUrl: at("iron-harbor", 41),
                lastReadChapterNumber: 10
            })
        )
        await db.manga.put(
            row({
                id: "b.example:manga:h",
                sourceMangaId: "iron-harbor",
                mangaUrl: `${ORIGIN}/novel/iron-harbor`,
                sourceUrl: at("iron-harbor", 44),
                lastReadChapterNumber: 44
            })
        )
        await captureChapter(at("iron-harbor", 45))
        expect(await view()).toEqual({ "a.example:manga:q": 10, "b.example:manga:h": 45 })
    })
    it("a title moved here is not passed over for a stale latest link on a /manga/<series> site", async () => {
        addSite({
            manga: "^/manga/([^/]+)/?$",
            chapter: "^/manga/([^/]+)/chapter-([0-9]+)/?$",
            template: "/manga/{slug}"
        })
        const m = (s: string, n?: number) => `${ORIGIN}/manga/${s}${n ? `/chapter-${n}` : ""}`
        await db.manga.put(
            row({
                id: "a.example:manga:q",
                sourceMangaId: "quiet-garden",
                mangaUrl: m("quiet-garden"),
                sourceUrl: m("iron-harbor", 41),
                lastReadChapterNumber: 10
            })
        )
        await db.manga.put(
            row({
                id: "b.example:manga:h",
                sourceMangaId: "iron-harbor",
                mangaUrl: m("iron-harbor"),
                sourceUrl: m("iron-harbor", 44),
                lastReadChapterNumber: 44
            })
        )
        await captureChapter(m("iron-harbor", 45))
        expect(await view()).toEqual({ "a.example:manga:q": 10, "b.example:manga:h": 45 })
    })
})

describe("the bundled source that keys a title by a query parameter", () => {
    const ep = (no: number, n: number) =>
        `https://www.webtoons.com/en/canvas/my-story/ep-${n}/viewer?title_no=${no}&episode_no=${n}`
    it("two series with one name under one folder", async () => {
        await captureChapter(ep(101, 3))
        await captureChapter(ep(202, 9))
        expect(await view()).toEqual({ "webtoons:manga:101": 3, "webtoons:manga:202": 9 })
    })
    it("a title without a series id is still found", async () => {
        await db.manga.put(
            row({
                id: "old:1",
                sourceId: "webtoons",
                mangaUrl: "https://www.webtoons.com/en/canvas/my-story/",
                sourceUrl: ep(101, 3),
                lastReadChapterNumber: 3
            })
        )
        await captureChapter(ep(101, 4))
        expect(await view()).toEqual({ "old:1": 4 })
    })
    it("a title with its list address is found", async () => {
        await db.manga.put(
            row({
                id: "old:1",
                sourceId: "webtoons",
                mangaUrl: "https://www.webtoons.com/en/canvas/my-story/list?title_no=101",
                sourceUrl: "https://www.webtoons.com/en/canvas/my-story/list?title_no=101",
                lastReadChapterNumber: 3
            })
        )
        await captureChapter(ep(101, 4))
        expect(await view()).toEqual({ "old:1": 4 })
    })
})

describe("two sites of which one is a subdomain of the other", () => {
    it.each([true, false])("a visit to the old one leaves the moved title on the new one (auto-add %s)", async auto => {
        const shape = {
            manga: "^/manga/([^/]+)/?$",
            chapter: "^/manga/([^/]+)/chapter-([0-9]+)/?$",
            template: "/manga/{slug}"
        }
        addSite(shape)
        addSite({ ...shape, host: "novels.reader.example" })
        const id = "reader.example:manga:quiet-garden"
        const there = "https://novels.reader.example/manga/quiet-garden-novel"
        await db.manga.put(
            row({
                id,
                sourceId: "novels.reader.example",
                sourceMangaId: "quiet-garden-novel",
                mangaUrl: there,
                sourceUrl: `${there}/chapter-10`,
                lastReadChapterNumber: 8
            })
        )
        settings.autoAdd = auto
        await captureChapter(`${ORIGIN}/manga/quiet-garden/chapter-9`)
        const m = await db.manga.get(id)
        expect([m?.lastReadChapterNumber, m?.sourceId, m?.mangaUrl, m?.sourceMangaId]).toEqual([
            9,
            "novels.reader.example",
            there,
            "quiet-garden-novel"
        ])
    })
})

describe("chapters under a folder, named by an id only", () => {
    it("a second unreadable chapter does not start the title over", async () => {
        addSite({ manga: "^/manga/([^/]+)/?$", chapter: "^/view/[0-9]+/?$", template: "/manga/{slug}" })
        await captureChapter(`${ORIGIN}/view/501`)
        const id = (await db.manga.toArray())[0]!.id
        await db.manga.update(id, { notes: "my note", rating: 4 } as never)
        await captureChapter(`${ORIGIN}/view/502`)
        const m = await db.manga.get(id)
        expect([await db.manga.count(), m?.notes, m?.rating]).toEqual([1, "my note", 4])
    })
})

describe("titles whose stored series is written another way", () => {
    const shape = (f: string) => ({
        manga: `^${f}([^/]+)/?$`,
        chapter: `^${f}([^/]+)/chapter-([0-9]+)/?$`,
        template: `${f}{slug}`
    })
    const base = { lastReadChapterNumber: 10 }
    it.each([
        ["hash change", "quiet-garden-1a2b3c4d", "quiet-garden-9f8e7d6c"],
        ["case", "Quiet-Garden", "quiet-garden"],
        ["percent encoding", "%e3%81%82", "%E3%81%82"],
        ["raw stored", "あ-garden", "%E3%81%82-garden"]
    ])("%s", async (_n, stored, seen) => {
        for (const f of ["/manga/", "/novel/"]) {
            await db.manga.clear()
            await db.chapters.clear()
            addSite(shape(f))
            await db.manga.put(
                row({
                    ...base,
                    id: `reader.example:manga:${stored}`,
                    sourceMangaId: stored,
                    mangaUrl: `${ORIGIN}${f}${stored}`,
                    sourceUrl: `${ORIGIN}${f}${stored}/chapter-10`
                })
            )
            await captureChapter(`${ORIGIN}${f}${seen}/chapter-11`)
            expect(await view()).toEqual({ [`reader.example:manga:${stored}`]: 11 })
        }
    })
    it("site moved the series to a slug unlike the old, its list already names the new slug", async () => {
        addSite(shape("/novel/"))
        await db.manga.put(
            row({
                ...base,
                id: "reader.example:manga:old-name",
                sourceMangaId: "old-name",
                mangaUrl: `${ORIGIN}/novel/old-name`,
                sourceUrl: `${ORIGIN}/novel/new-name/chapter-12`
            })
        )
        await captureChapter(`${ORIGIN}/novel/new-name/chapter-13`)
        expect(await view()).toEqual({ "reader.example:manga:old-name": 13 })
    })
    it.each(["novel", "reader.example", undefined])("row named from a folder or host (%s)", async sid => {
        addSite(shape("/novel/"))
        await db.manga.put(
            row({
                ...base,
                id: "reader.example:manga:novel",
                ...(sid ? { sourceMangaId: sid } : {}),
                mangaUrl: `${ORIGIN}/manga/novel/`,
                sourceUrl: `${ORIGIN}/novel/quiet-garden/chapter-10`
            })
        )
        await captureChapter(`${ORIGIN}/novel/quiet-garden/chapter-11`)
        await captureChapter(`${ORIGIN}/novel/iron-harbor/chapter-40`)
        expect(await view()).toEqual({ "reader.example:manga:novel": 11, "reader.example:manga:iron-harbor": 40 })
    })
    it("imported row: id from the path's folder, series address only", async () => {
        addSite(shape("/novel/"))
        await db.manga.put(
            row({
                ...base,
                id: "reader.example:manga:novel",
                sourceMangaId: "novel",
                mangaUrl: `${ORIGIN}/novel/quiet-garden/`,
                sourceUrl: `${ORIGIN}/novel/quiet-garden/`
            })
        )
        await captureChapter(`${ORIGIN}/novel/quiet-garden/chapter-11`)
        expect(await view()).toEqual({ "reader.example:manga:novel": 11 })
    })
})

describe("a moved title, its old site's chapter page unreadable and its address naming no series", () => {
    it.each(["visit", "Mark read"])("%s keeps the title and its new site", async how => {
        addSite({
            manga: "^/manga/([^/]+)/?$",
            chapter: "^/[a-zA-Z0-9][a-zA-Z0-9._-]*chapter[a-zA-Z0-9._-]*/?$",
            template: "/manga/{slug}/"
        })
        const id = "reader.example:manga:quiet-garden"
        const there = "https://new.example/manga/qg"
        await db.manga.put(
            row({
                id,
                sourceId: "new.example",
                sourceMangaId: "qg",
                mangaUrl: there,
                sourceUrl: `${there}/chapter-10`,
                lastReadChapterNumber: 8,
                notes: "my note",
                rating: 5
            })
        )
        await (how === "visit" ? captureChapter : track)(`${ORIGIN}/quiet-garden-chapter-5/`)
        const m = await db.manga.get(id)
        expect([m?.sourceId, m?.mangaUrl, m?.lastReadChapterNumber, m?.notes, m?.rating]).toEqual([
            "new.example",
            there,
            8,
            "my note",
            5
        ])
    })
})
