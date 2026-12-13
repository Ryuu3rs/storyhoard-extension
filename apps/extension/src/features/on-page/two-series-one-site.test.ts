import "fake-indexeddb/auto"
import { draftProfileFromChapterPage, parseProfile } from "@amr/source-engine"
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

// Two different series on one site, whose addresses share the folders before the series name.
describe.each([
    "/manga/en/{}/chapter-",
    "/comics/action/{}/chapter-",
    "/en/{}/chapter-",
    "/en/manga/{}/chapter-",
    "/read/manga/{}/chapter-",
    "/novel/{}/chapter-",
    "/webtoon/{}/episode-",
    "/library/{}/",
    "/{}/chapter-",
    "/{}-chapter-",
    "/series/12/{}/chapter-"
])("two series at %s", shape => {
    const at = (slug: string, n: number) => `${ORIGIN}${shape.replace("{}", slug)}${n}`
    const A = "quiet-garden"
    const B = "iron-harbor"
    let added = false
    beforeEach(async () => {
        const draft = draftProfileFromChapterPage({
            url: at(A, 12),
            ogSiteName: "Reader Example",
            ogTitle: "Quiet Garden Chapter 12",
            links: [11, 13].map(n => ({ href: new URL(at(A, n)).pathname, text: `Chapter ${n}` })),
            images: []
        })
        const parsed = parseProfile(draft?.profile)
        added = parsed.ok && registerProfile(parsed.profile)
        settings.autoAdd = true
        if (added) await captureChapter(at(A, 10))
    })
    const rows = async () =>
        (await db.manga.toArray())
            .map(m => `${m.sourceMangaId} read ${m.lastReadChapterNumber ?? "?"} at ${new URL(m.mangaUrl!).pathname}`)
            .sort()

    it("auto-add on: opening the second series makes a second title", async ({ skip }) => {
        if (!added) skip("this address shape cannot be added")
        const before = await rows()
        await captureChapter(at(B, 40))
        const after = await rows()
        expect({ count: after.length, first: after.includes(before[0]!) }).toEqual({ count: 2, first: true })
    })
    it("auto-add off: opening a series that is not kept leaves the first one alone", async ({ skip }) => {
        if (!added) skip("this address shape cannot be added")
        const before = await rows()
        settings.autoAdd = false
        await captureChapter(at(B, 40))
        settings.autoAdd = true
        expect(await rows()).toEqual(before)
    })
    it("Mark read in the panel of the second series makes a second title", async ({ skip }) => {
        if (!added) skip("this address shape cannot be added")
        const before = await rows()
        await readerHandlers["chapter:track"]!({ type: "chapter:track", url: at(B, 40) } as never, ctx)
        const after = await rows()
        expect({ count: after.length, first: after.includes(before[0]!) }).toEqual({ count: 2, first: true })
    })
    it("a title moved to this site with Change source is found by its series, whatever its id", async ({ skip }) => {
        if (!added) skip("this address shape cannot be added")
        const first = (await db.manga.toArray())[0]!
        await db.manga.put({
            ...first,
            id: "elsewhere.example:manga:harbor",
            title: "Iron Harbor",
            normalizedTitle: "iron harbor",
            sourceMangaId: B,
            mangaUrl: first.mangaUrl!.replace(A, B),
            sourceUrl: at(B, 39),
            lastReadChapterNumber: 39
        })
        await captureChapter(at(B, 40))
        expect(await db.manga.count()).toBe(2)
        expect((await db.manga.get("elsewhere.example:manga:harbor"))?.lastReadChapterNumber).toBe(40)
        expect((await db.manga.get(first.id))?.lastReadChapterNumber).toBe(first.lastReadChapterNumber)
    })
})
