import "fake-indexeddb/auto"
import { SourceRequestError } from "@amr/source-sdk"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { registerFakeSites } from "../../fake-sites"
import { db, type LibraryManga } from "../../core/db/database"
import { removeManga, switchMangaSource } from "../../core/repositories/library"
import { setManualTracking, setOnHold, setRating } from "../../core/repositories/titles"
import { changeBus } from "../../core/events"
import { invalidateAllViews } from "../../core/views/keyed-view"
import { groupUpdateProblems, countFixProblems, type UpdateStatusLike } from "../sources/fix-it-groups"

const { listMangaChapters } = vi.hoisted(() => ({ listMangaChapters: vi.fn() }))
vi.mock("../sources/arch-sources", () => ({
    isTrackingOnlySource: () => false,
    isProfileSource: () => true,
    isTabListSource: () => false,
    lacksSiteAccess: async () => false,
    rollBackHealedRecipe: vi.fn()
}))
vi.mock("../metadata", () => ({ resolveMetadata: vi.fn(async () => null) }))
vi.mock("../sources/sources", () => ({
    listMangaChapters,
    findMovedSeriesFor: vi.fn(async () => undefined),
    listChaptersForSource: vi.fn(),
    checkSourcePermission: vi.fn(),
    getMangaChapters: vi.fn(),
    resolveGenresFor: vi.fn(),
    resolveCoverFor: vi.fn(),
    searchManga: vi.fn(),
    chaptersForLanguage: <T>(chapters: T[]) => chapters
}))
vi.mock("../../background/handler-types", async importOriginal => ({
    ...(await importOriginal<typeof import("../../background/handler-types")>()),
    delay: async (ms: number) => void (clock += ms)
}))

let clock = 0
let store = new Map<string, unknown>()
let unregister = () => {}
beforeAll(() => {
    unregister = registerFakeSites("site-a", "site-b")
})
afterAll(() => unregister())

const chapters = (mangaId: string, sourceId: string, last: number) =>
    Array.from({ length: last }, (_, i) => ({
        id: `${sourceId}:chapter:demo:${i + 1}`,
        mangaId,
        sourceId,
        title: `Chapter ${i + 1}`,
        url: `https://${sourceId}.example/manga/demo/chapter-${i + 1}`,
        sortKey: i + 1
    }))

async function seed(id: string, title: string, slug: string) {
    await db.manga.put({
        id,
        title,
        normalizedTitle: title.toLowerCase(),
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: "site-a",
        sourceMangaId: slug,
        sourceUrl: `https://site-a.example/manga/${slug}/chapter-1`,
        latestChapterNumber: 5,
        latestChapterId: `site-a:chapter:${slug}:5`,
        lastReadChapterNumber: 5
    } as LibraryManga)
    await db.sourceLinks.put({
        mangaId: id,
        sourceId: "site-a",
        sourceMangaId: slug,
        url: `https://site-a.example/manga/${slug}`,
        addedAt: 1,
        updatedAt: 1
    })
}

// What the Sources badge and the Fix updates page show.
async function problems() {
    const { updatesSourcesHandlers } = await import("./handlers")
    const status = (await updatesSourcesHandlers["updates:get"]!({ type: "updates:get" } as never, {} as never)) as
        | (UpdateStatusLike & { failed: number })
        | null
    return {
        shown: countFixProblems(groupUpdateProblems(status)),
        failed: status?.failed,
        titles: (status?.errors ?? []).map(row => row.title)
    }
}
const stored = () => store.get("updateStatus") as UpdateStatusLike & { failed: number }
const DEMO = "site-a:manga:demo"
const NONE = { shown: 0, failed: 0, titles: [] }

afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

beforeEach(async () => {
    await Promise.all(db.tables.map(table => table.clear()))
    invalidateAllViews()
    store = new Map<string, unknown>([["settings", { updateIntervalMinutes: 720, autoPauseDays: 0 }]])
    clock = Date.parse("2026-01-01T12:00:00Z")
    vi.spyOn(Date, "now").mockImplementation(() => clock)
    vi.stubGlobal("browser", {
        storage: {
            local: {
                get: async (key?: string | string[]) => {
                    const keys = key === undefined ? [...store.keys()] : ([] as string[]).concat(key)
                    return Object.fromEntries(
                        keys.filter(k => store.has(k)).map(k => [k, structuredClone(store.get(k))])
                    )
                },
                set: async (items: Record<string, unknown>) => {
                    for (const [k, v] of Object.entries(items)) store.set(k, structuredClone(v))
                },
                remove: async (key: string | string[]) => {
                    for (const k of ([] as string[]).concat(key)) store.delete(k)
                }
            }
        },
        runtime: { getManifest: () => ({ version: "1.0.0" }) }
    })
    await seed("site-a:manga:demo", "Demo Title", "demo")
    await seed("site-a:manga:fine", "Fine Title", "fine")
    listMangaChapters.mockImplementation(async (item: LibraryManga, link: { sourceId: string }) => {
        if (item.id === "site-a:manga:demo" && link.sourceId === "site-a") {
            throw new SourceRequestError("Request failed with status 404", 404)
        }
        return chapters(item.id, link.sourceId, 5).map(c => ({ ...c, id: c.id.replace("demo", item.sourceMangaId!) }))
    })
    const { checkUpdates } = await import("./handlers")
    await checkUpdates()
    expect(await problems()).toEqual({ shown: 1, failed: 1, titles: ["Demo Title"] })
})

function moveTo(sourceId: string, slug: string) {
    return switchMangaSource({
        mangaId: DEMO,
        sourceId,
        chapters: chapters(DEMO, sourceId, 9),
        mangaPatch: { sourceId, sourceMangaId: slug, latestChapterNumber: 9 },
        numberingUnreliable: false,
        sourceLink: {
            mangaId: DEMO,
            sourceId,
            sourceMangaId: slug,
            url: `https://${sourceId}.example/manga/${slug}`,
            addedAt: 1,
            updatedAt: clock
        }
    })
}

it("tells when a title was last checked, and null for one that never was", async () => {
    const { updatesSourcesHandlers } = await import("./handlers")
    const lastChecked = (mangaId: string) =>
        updatesSourcesHandlers["updates:last-checked"]!({ type: "updates:last-checked", mangaId } as never, {} as never)

    expect(await lastChecked("site-a:manga:fine")).toBe(clock)
    expect(await lastChecked("site-a:manga:new")).toBeNull()
})

describe("a title that failed, after the reader dealt with it", () => {
    it.each([
        ["moving it to another site", () => moveTo("site-b", "demo")],
        ["removing it", () => removeManga(DEMO)],
        ["putting it on hold", () => setOnHold(DEMO, true)],
        ["tracking it by hand", () => setManualTracking(DEMO, true)]
    ])("%s takes it off the problem list", async (_name, deal) => {
        await deal()
        expect(await problems()).toEqual(NONE)
        expect(stored()).toMatchObject({ failed: 0, errors: [], failedTitleIds: {}, failuresBySource: {} })
    })

    it("moving it to another page on the same site takes it off the list", async () => {
        const { watchSettledTitles } = await import("./handlers")
        const stop = watchSettledTitles()
        await moveTo("site-a", "demo-new")
        changeBus.flush()
        expect(await problems()).toEqual(NONE)
        stop()
    })

    it("an edit that does not touch how it is checked leaves the problem", async () => {
        const { watchSettledTitles } = await import("./handlers")
        const stop = watchSettledTitles()
        await setRating(DEMO, 4)
        changeBus.flush()
        expect(await problems()).toEqual({ shown: 1, failed: 1, titles: ["Demo Title"] })
        stop()
    })

    it("an open page hears it without asking", async () => {
        const { watchSettledTitles } = await import("./handlers")
        const stop = watchSettledTitles()
        await setOnHold(DEMO, true)
        changeBus.flush()
        await vi.waitFor(() => expect(stored().errors).toEqual([]), { timeout: 3000 })
        stop()
    })

    it("a check of another site does not bring it back", async () => {
        await removeManga(DEMO)
        const { checkUpdates } = await import("./handlers")
        await checkUpdates(["site-b"])
        expect(stored()).toMatchObject({ failed: 0, errors: [] })
    })
})
