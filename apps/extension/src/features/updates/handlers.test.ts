import "fake-indexeddb/auto"
import type { ChapterRecord, MangaRecord, SourceLinkRecord } from "@amr/contracts"
import { SourceChallengeError, SourceError, SourceRequestError } from "@amr/source-sdk"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { registerFakeSites } from "../../fake-sites"
import { db, guardMangaOnCreate, guardMangaOnUpdate, trackTitles } from "../../core/db/database"
import { switchMangaSource } from "../../core/repositories/library"
import type { LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests, getProtected } from "../../core/protected-store"
import { recordChanges } from "../../test-support/change-recorder"
import { invalidateAllViews } from "../../core/views/keyed-view"
import { skipPauses } from "../../test-support/skip-pauses"

// The pause between two titles of one site in a check.
skipPauses(2000)
// Legacy libraries hold id-sized counts written before the guard existed; repair tests seed them with it off.
function pauseIdGuard(): void {
    db.manga.hook("creating").unsubscribe(guardMangaOnCreate)
    db.manga.hook("updating").unsubscribe(guardMangaOnUpdate)
}
function resumeIdGuard(): void {
    db.manga.hook("creating", guardMangaOnCreate)
    db.manga.hook("updating", guardMangaOnUpdate)
}

beforeEach(() => _resetProtectedStoreForTests())

const {
    listMangaChaptersMock,
    findMovedSeriesForMock,
    listChaptersForSourceMock,
    resolveGenresForMock,
    resolveCoverForMock,
    resolveMetadataMock,
    purgeStaleMangahubChapterRowsMock,
    trackingOnlyIds,
    profileIds,
    tabListIds,
    noAccessIds,
    accessHold,
    listChaptersViaRenderedTabMock,
    rollBackHealedRecipeMock
} = vi.hoisted(() => ({
    listMangaChaptersMock: vi.fn(),
    findMovedSeriesForMock: vi.fn(),
    listChaptersForSourceMock: vi.fn(),
    resolveGenresForMock: vi.fn(),
    resolveCoverForMock: vi.fn(),
    resolveMetadataMock: vi.fn(),
    purgeStaleMangahubChapterRowsMock: vi.fn(),
    trackingOnlyIds: new Set<string>(),
    profileIds: new Set<string>(),
    tabListIds: new Set<string>(),
    noAccessIds: new Set<string>(),
    // When set, each site-access answer is taken at the call and given only once the hold ends.
    accessHold: { hold: undefined as Promise<void> | undefined, started: undefined as (() => void) | undefined },
    listChaptersViaRenderedTabMock: vi.fn(),
    rollBackHealedRecipeMock: vi.fn()
}))

vi.mock("../sources/arch-sources", () => ({
    isTrackingOnlySource: (id: string) => trackingOnlyIds.has(id),
    isProfileSource: (id: string) => profileIds.has(id),
    isTabListSource: (id: string) => tabListIds.has(id),
    lacksSiteAccess: async (id: string) => {
        const answer = noAccessIds.has(id)
        accessHold.started?.()
        if (accessHold.hold) await accessHold.hold
        return answer
    },
    rollBackHealedRecipe: rollBackHealedRecipeMock
}))

vi.mock("../metadata", async importOriginal => ({
    ...(await importOriginal<typeof import("../metadata")>()),
    resolveMetadata: resolveMetadataMock
}))

vi.mock("../sources/sources", () => ({
    followedSourceForDetected: () => undefined,
    listMangaChapters: listMangaChaptersMock,
    findMovedSeriesFor: findMovedSeriesForMock,
    listChaptersForSource: listChaptersForSourceMock,
    checkSourcePermission: vi.fn(),
    getMangaChapters: vi.fn(),
    resolveGenresFor: resolveGenresForMock,
    resolveCoverFor: resolveCoverForMock,
    searchManga: vi.fn(),
    // Real pure implementation (mirrors sources.ts): keep untagged chapters, fall back
    // to the full list when nothing matches the preferred language.
    chaptersForLanguage: <T extends { language?: string | undefined }>(chapters: T[], language: string | undefined) => {
        if (!language) return chapters
        const matched = chapters.filter(c => !c.language || c.language === language)
        return matched.length > 0 ? matched : chapters
    }
}))

vi.mock("../library/covers", async importOriginal => ({
    ...(await importOriginal<typeof import("../library/covers")>()),
    fetchCoverBlob: vi.fn(async () => undefined)
}))

const changes = recordChanges()

const fakeClock = vi.hoisted(() => ({ active: false, now: 0, waits: [] as number[] }))

vi.mock("../../background/handler-types", async importOriginal => {
    const original = await importOriginal<typeof import("../../background/handler-types")>()
    return {
        ...original,
        delay: (ms: number) => {
            if (!fakeClock.active) return original.delay(ms)
            fakeClock.waits.push(ms)
            fakeClock.now += ms
            return Promise.resolve()
        }
    }
})

// Loaded here, where no test pays for it out of its own time limit.
beforeAll(() => import("./handlers").then(() => undefined), 60_000)

const ID_SIZED_CHAPTER_MIN = 100_000

vi.mock("./chapter-cache", () => ({
    purgeStaleMangahubChapterRows: purgeStaleMangahubChapterRowsMock,
    listChaptersViaRenderedTab: listChaptersViaRenderedTabMock,
    ID_SIZED_CHAPTER_MIN
}))

// Minimal in-memory stand-in for browser.storage.local - a plain Map-backed
// get/set/remove is enough for these tests; no existing helper covers this
// (settings.ts/background.ts use the real WXT-injected `browser` global at
// runtime, which vitest never provides).
function createStorageLocalStub() {
    const store = new Map<string, unknown>()
    return {
        store,
        get: vi.fn(async (key?: string | string[] | Record<string, unknown> | null) => {
            if (key == null) return Object.fromEntries(store)
            const keys = typeof key === "string" ? [key] : Array.isArray(key) ? key : Object.keys(key)
            const result: Record<string, unknown> = {}
            for (const k of keys) if (store.has(k)) result[k] = store.get(k)
            return result
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) store.set(k, v)
        }),
        remove: vi.fn(async (key: string | string[]) => {
            const keys = typeof key === "string" ? [key] : key
            for (const k of keys) store.delete(k)
        }),
        clear: vi.fn(async () => store.clear())
    }
}

let storageLocal: ReturnType<typeof createStorageLocalStub>

// The sites these tests use stand in for adapters the extension no longer bundles.
let unregisterFakeSites: () => void = () => {}
beforeAll(() => {
    unregisterFakeSites = registerFakeSites("mangahub", "kagane", "mangakatana")
})
afterAll(() => unregisterFakeSites())

beforeEach(async () => {
    await Promise.all([db.manga.clear(), db.sourceLinks.clear(), db.chapters.clear()])
    // The stores are seeded and cleared directly, with no change events, so the views start from scratch.
    invalidateAllViews()
    storageLocal = createStorageLocalStub()
    // @ts-expect-error -- test-only global shim; WXT injects the real `browser`
    // global at build time, but vitest runs modules directly with no polyfill.
    globalThis.browser = {
        storage: { local: storageLocal },
        runtime: { getManifest: () => ({ version: "1.0.0" }) }
    }
    listMangaChaptersMock.mockReset()
    findMovedSeriesForMock.mockReset()
    listChaptersForSourceMock.mockReset()
    resolveGenresForMock.mockReset()
    resolveCoverForMock.mockReset()
    resolveMetadataMock.mockReset()
    resolveMetadataMock.mockResolvedValue(null)
    changes.clear()
    purgeStaleMangahubChapterRowsMock.mockReset()
    trackingOnlyIds.clear()
    profileIds.clear()
    tabListIds.clear()
    noAccessIds.clear()
    accessHold.hold = undefined
    accessHold.started = undefined
    listChaptersViaRenderedTabMock.mockReset()
    rollBackHealedRecipeMock.mockReset()
})

afterEach(() => {
    vi.restoreAllMocks()
})

function makeManga(overrides: Partial<LibraryManga> = {}): LibraryManga {
    const id = overrides.id ?? `src:manga:${Math.random().toString(36).slice(2)}`
    const base: MangaRecord = {
        id,
        title: "Test Manga",
        normalizedTitle: "test manga",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1
    }
    return {
        ...base,
        sourceId: "mangadex",
        sourceUrl: "https://mangadex.org/chapter/1",
        ...overrides
    }
}

function makeLink(mangaId: string, sourceId = "mangadex"): SourceLinkRecord {
    return {
        mangaId,
        sourceId,
        sourceMangaId: "abc",
        url: "https://mangadex.org/title/abc",
        addedAt: 1,
        updatedAt: 1
    }
}

describe("checkUpdates", () => {
    it("skips manualTracking, onHold, and manga without a sourceLink", async () => {
        const { checkUpdates } = await import("./handlers")

        const manual = makeManga({ id: "m-manual", manualTracking: true })
        const onHold = makeManga({ id: "m-hold", onHold: true })
        const noLink = makeManga({ id: "m-nolink" })
        const normal = makeManga({ id: "m-normal" })

        await db.manga.bulkPut([manual, onHold, noLink, normal])
        await db.sourceLinks.bulkPut([makeLink(manual.id), makeLink(onHold.id), makeLink(normal.id)])
        // Intentionally no sourceLink for noLink.

        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
        expect(listMangaChaptersMock.mock.calls[0]?.[0]?.id).toBe("m-normal")
    })

    it("checks a synced title that arrived without a link, and keeps the rebuilt link", async () => {
        const { checkUpdates } = await import("./handlers")
        const synced = makeManga({
            id: "m-synced",
            title: "Synced Title",
            sourceMangaId: "abc",
            sourceUrl: "https://mangadex.org/title/abc",
            mangaUrl: "https://mangadex.org/title/abc"
        })
        await db.manga.put(synced)
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
        expect(listMangaChaptersMock.mock.calls[0]?.[1]).toMatchObject({
            mangaId: "m-synced",
            sourceId: "mangadex",
            sourceMangaId: "abc",
            url: "https://mangadex.org/title/abc"
        })
        expect(await db.sourceLinks.get("m-synced")).toMatchObject({ sourceMangaId: "abc", title: "Synced Title" })
        const status = storageLocal.store.get("updateStatus") as { needsRelink?: Record<string, number> }
        expect(status.needsRelink ?? {}).toEqual({})
    })

    describe("a series whose address answers 404", () => {
        const OLD_ID = "mangadex:manga:old-name"
        const NEW_ID = "mangadex:manga:new-name"
        const failure = () => new SourceRequestError("Request failed with status 404", 404)
        const seedTitle = async () => {
            await db.manga.put(makeManga({ id: OLD_ID, latestChapterNumber: 5, lastReadChapterNumber: 5 }))
            await db.sourceLinks.put(makeLink(OLD_ID))
        }

        it("follows it to its new address and counts the title as checked", async () => {
            const { checkUpdates } = await import("./handlers")
            await seedTitle()
            findMovedSeriesForMock.mockResolvedValue({
                sourceMangaId: "new-name",
                mangaUrl: "https://mangadex.org/title/new-name",
                title: "New Name"
            })
            listMangaChaptersMock.mockRejectedValueOnce(failure()).mockResolvedValueOnce([
                {
                    id: "mangadex:chapter:6",
                    mangaId: NEW_ID,
                    sourceId: "mangadex",
                    title: "Chapter 6",
                    url: "https://mangadex.org/chapter/6",
                    sortKey: 6,
                    language: "en"
                }
            ])

            await checkUpdates()

            const status = storageLocal.store.get("updateStatus") as {
                checked: number
                updated: number
                failed: number
            }
            expect(status).toMatchObject({ checked: 1, updated: 1, failed: 0 })
            expect(await db.manga.get(OLD_ID)).toBeUndefined()
            const moved = await db.manga.get(NEW_ID)
            expect(moved).toMatchObject({ title: "New Name", latestChapterNumber: 6, lastReadChapterNumber: 5 })
            expect(await db.chapters.where("mangaId").equals(NEW_ID).count()).toBe(1)
        })

        it("still reports the failure when the site says nothing about a move", async () => {
            const { checkUpdates } = await import("./handlers")
            await seedTitle()
            findMovedSeriesForMock.mockResolvedValue(null)
            listMangaChaptersMock.mockRejectedValue(failure())

            await checkUpdates()

            const status = storageLocal.store.get("updateStatus") as { failed: number }
            expect(status.failed).toBe(1)
            expect(await db.manga.get(OLD_ID)).toBeDefined()
        })

        it("does not go looking for a move on any other error", async () => {
            const { checkUpdates } = await import("./handlers")
            await seedTitle()
            listMangaChaptersMock.mockRejectedValue(new SourceRequestError("down", 503))

            await checkUpdates()

            expect(findMovedSeriesForMock).not.toHaveBeenCalled()
        })
    })

    it("records the actual title (not just a count) for a title that needs relinking", async () => {
        const { checkUpdates } = await import("./handlers")
        const noLink = makeManga({ id: "m-nolink", title: "Orphan Title", sourceId: "retired.example" })
        await db.manga.bulkPut([noLink])
        // Intentionally no sourceLink: this is a needs-relink candidate.
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as {
            needsRelink?: Record<string, number>
            relinkTitles?: Array<{ mangaId: string; title: string; sourceId: string }>
        }
        expect(status.needsRelink).toEqual({ "retired.example": 1 })
        expect(status.relinkTitles).toEqual([
            { mangaId: "m-nolink", title: "Orphan Title", sourceId: "retired.example", reason: "no-link" }
        ])
    })

    it("lists a title on a site the user has not turned back on as needing its site, without reading the site", async () => {
        const { checkUpdates } = await import("./handlers")
        const offSite = makeManga({ id: "m-off", title: "Off Site Title", sourceId: "mangadex" })
        await db.manga.bulkPut([offSite])
        await db.sourceLinks.put(makeLink(offSite.id, "mangadex"))
        noAccessIds.add("mangadex")

        await checkUpdates()

        expect(listMangaChaptersMock).not.toHaveBeenCalled()
        const status = storageLocal.store.get("updateStatus") as {
            failed: number
            relinkTitles?: Array<{ mangaId: string; reason?: string }>
        }
        expect(status.failed).toBe(0)
        expect(status.relinkTitles).toEqual([
            expect.objectContaining({ mangaId: "m-off", sourceId: "mangadex", reason: "site-off" })
        ])
    })

    it("never checks a detected title: no source stands behind it, so it is not a relink case either", async () => {
        const { checkUpdates } = await import("./handlers")
        const detected = makeManga({ id: "detected:site.example:manga:x", sourceId: "detected:site.example" })
        const normal = makeManga({ id: "m-normal" })
        await db.manga.bulkPut([detected, normal])
        await db.sourceLinks.bulkPut([makeLink(detected.id, "detected:site.example"), makeLink(normal.id)])
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
        expect(listMangaChaptersMock.mock.calls[0]?.[0]?.id).toBe("m-normal")
        const status = storageLocal.store.get("updateStatus") as { needsRelink?: Record<string, number> }
        expect(status.needsRelink ?? {}).toEqual({})
    })

    it("writes an update-check run summary to the diagnostic log (not only on failure)", async () => {
        const { checkUpdates } = await import("./handlers")
        await db.logs.clear()

        const normal = makeManga({ id: "m-run" })
        await db.manga.bulkPut([normal])
        await db.sourceLinks.bulkPut([makeLink(normal.id)])
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        const logs = await db.logs.toArray()
        const run = logs.find(l => l.scope === "update-check" && l.level === "info" && /^run /.test(l.message))
        expect(run).toBeDefined()
        expect(run?.message).toContain("checked 1")
    })
})

describe("checkUpdates cold start", () => {
    afterEach(async () => {
        const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
        await beginUserSourcesInit(async () => undefined)
    })

    it("does not read or bucket the library until the added sources are registered", async () => {
        const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
        const { checkUpdates } = await import("./handlers")
        const normal = makeManga({ id: "m-added" })
        await db.manga.bulkPut([normal])
        await db.sourceLinks.bulkPut([makeLink(normal.id)])
        listMangaChaptersMock.mockResolvedValue([])
        const readLibrary = vi.spyOn(db.manga, "toArray")

        let release!: () => void
        void beginUserSourcesInit(() => new Promise<void>(resolve => (release = resolve)))

        const pending = checkUpdates()
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(readLibrary).not.toHaveBeenCalled()
        expect(listMangaChaptersMock).not.toHaveBeenCalled()

        release()
        await pending
        expect(readLibrary).toHaveBeenCalled()
        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
    })
})

describe("checkUpdates per-title error handling", () => {
    // A non-bot-block-shaped failure (plain network/parse error, or a status this
    // codebase's isBotBlocked() doesn't recognize) must still go through the
    // ordinary failed+errors bookkeeping - only the bot-blocked branch (see the
    // "checkUpdates bot-block suppression" describe block below) is suppressed.
    it("records an ordinary per-title failure without aborting the rest of the run", async () => {
        const { checkUpdates } = await import("./handlers")

        const broken = makeManga({ id: "m-broken", sourceId: "mangadex" })
        const normal = makeManga({ id: "m-normal" })
        await db.manga.bulkPut([broken, normal])
        await db.sourceLinks.bulkPut([makeLink(broken.id, "mangadex"), makeLink(normal.id)])

        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
            if (item.id === "m-broken") throw new Error("Request failed with status 500")
            return []
        })

        await checkUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(2)
        const status = storageLocal.store.get("updateStatus") as {
            failed: number
            checked: number
            errors: Array<{ mangaId: string; title: string; message: string }>
        }
        expect(status.failed).toBe(1)
        // Both titles were attempted, so both count toward `checked` (the success and
        // the hard failure). Only bot-block skips stay out of `checked` - see the
        // "bot-block suppression" block below.
        expect(status.checked).toBe(2)
        expect(status.errors).toContainEqual(
            expect.objectContaining({ mangaId: "m-broken", message: "Request failed with status 500" })
        )
        expect(status).toMatchObject({ failuresBySource: { mangadex: 1 } })
    })
})

// Fix 9: kagane.ts's listChapters() now propagates a Cloudflare-blocked series-page
// fetch as a real SourceRequestError instead of swallowing it to []. The routine
// background checkUpdates loop has no tab-fallback (unlike library:switch's manual
// path), so treating that as an ordinary per-title failure surfaced a persistent,
// unactionable "failed to update" row for every kagane-linked title on every check.
// isBotBlocked() gates this on the error shape (403/502/503 status, or a "blocked"
// message), not on sourceId - it's a bot-block detector, not a kagane-specific one.
describe("checkUpdates bot-block suppression (Fix 9)", () => {
    it("does not count a bot-blocked title as failed, still advances checked/done for the rest of the run, and records exactly one skipped-source tally", async () => {
        const { checkUpdates } = await import("./handlers")

        const blocked = makeManga({ id: "m-blocked", sourceId: "kagane" })
        const normal = makeManga({ id: "m-normal", sourceId: "mangadex" })
        await db.manga.bulkPut([blocked, normal])
        await db.sourceLinks.bulkPut([makeLink(blocked.id, "kagane"), makeLink(normal.id, "mangadex")])

        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
            if (item.id === "m-blocked") throw new SourceRequestError("Request failed with status 403", 403)
            return []
        })

        await checkUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(2)
        const status = storageLocal.store.get("updateStatus") as {
            checked: number
            failed: number
            errors: Array<{ mangaId: string; title: string; message: string }>
            skippedSources: Record<string, number>
        }
        // The blocked title is neither counted as failed nor given its own errors
        // entry - only the normal title counts toward `checked`.
        expect(status.failed).toBe(0)
        expect(status.checked).toBe(1)
        expect(status.errors.filter(e => e.mangaId === "m-blocked")).toHaveLength(0)
        // Bot-block skips live in skippedSources, NOT in the failure rows - so the
        // failure list stays clean and the log/UI can label them as an expected skip.
        expect(status.errors.filter(e => e.mangaId === "")).toHaveLength(0)
        expect(status.skippedSources.kagane).toBe(1)

        const finalProgress = storageLocal.store.get("updateProgress") as { done: number }
        expect(finalProgress.done).toBe(2)
    })

    it("does not suppress a non-bot-block error even when it comes from the same source as a blocked title", async () => {
        const { checkUpdates } = await import("./handlers")

        // The broken title sorts first: once the source refuses, its later titles are skipped for the run.
        const blocked = makeManga({ id: "m-z-blocked", sourceId: "kagane" })
        const genuinelyBroken = makeManga({ id: "m-broken", sourceId: "kagane" })
        await db.manga.bulkPut([blocked, genuinelyBroken])
        await db.sourceLinks.bulkPut([makeLink(blocked.id, "kagane"), makeLink(genuinelyBroken.id, "kagane")])

        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
            if (item.id === "m-z-blocked") throw new SourceRequestError("Request failed with status 403", 403)
            throw new Error("totally unrelated failure")
        })

        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as {
            failed: number
            errors: Array<{ mangaId: string; title: string; message: string }>
            skippedSources: Record<string, number>
        }
        expect(status.failed).toBe(1)
        expect(status.errors).toContainEqual(
            expect.objectContaining({ mangaId: "m-broken", message: "totally unrelated failure" })
        )
        // The genuine failure is a failure row; the bot-blocked sibling is a skip.
        expect(status.errors.filter(e => e.mangaId === "")).toHaveLength(0)
        expect(status.skippedSources.kagane).toBe(1)
    })
})

describe("checkUpdates bot challenges", () => {
    type VerifyRow = { origin: string; sourceId: string; count: number; openUrl: string; sampleTitle: string }
    type Status = {
        checked: number
        failed: number
        errors: unknown[]
        skippedSources: Record<string, number>
        needsVerify: VerifyRow[]
        causesBySource: Record<string, Record<string, number>>
    }
    const status = () => storageLocal.store.get("updateStatus") as Status
    const challenge = (origin = "https://api.reader.example") => new SourceChallengeError(origin, 403)

    it("buckets a challenge by the origin that sent it, with a link from the first affected title", async () => {
        const { checkUpdates } = await import("./handlers")
        const one = makeManga({ id: "m-1", title: "First", sourceId: "mangadex" })
        const two = makeManga({ id: "m-2", title: "Second", sourceId: "mangadex" })
        await db.manga.bulkPut([one, two])
        await db.sourceLinks.bulkPut([
            { ...makeLink(one.id, "mangadex"), url: "https://reader.example/title/one" },
            { ...makeLink(two.id, "mangadex"), url: "https://reader.example/title/two" }
        ])
        listMangaChaptersMock.mockRejectedValue(challenge())

        await checkUpdates()

        expect(status().needsVerify).toEqual([
            {
                origin: "https://api.reader.example",
                sourceId: "mangadex",
                count: 2,
                openUrl: "https://reader.example/title/one",
                sampleTitle: "First",
                titleIds: { mangadex: ["m-1", "m-2"] }
            }
        ])
        expect(status().skippedSources).toEqual({})
        expect(status().failed).toBe(0)
        expect(status().errors).toEqual([])
        expect(status().causesBySource).toEqual({ mangadex: { challenge: 2 } })
    })

    it("stops asking a site after its first challenge, and still counts and checks everything else", async () => {
        const { checkUpdates } = await import("./handlers")
        const titles = ["m-1", "m-2", "m-3"].map(id => makeManga({ id, title: id, sourceId: "mangadex" }))
        const other = makeManga({ id: "m-4", title: "Other", sourceId: "kagane" })
        await db.manga.bulkPut([...titles, other])
        await db.sourceLinks.bulkPut([
            ...titles.map(title => makeLink(title.id, "mangadex")),
            makeLink(other.id, "kagane")
        ])
        listMangaChaptersMock.mockImplementation(async (item: { sourceId: string }) => {
            if (item.sourceId === "mangadex") throw challenge()
            return []
        })

        await checkUpdates()

        const asked = listMangaChaptersMock.mock.calls.map(call => (call[0] as { sourceId: string }).sourceId)
        expect(asked.filter(id => id === "mangadex")).toHaveLength(1)
        expect(asked.filter(id => id === "kagane")).toHaveLength(1)
        expect(status().needsVerify[0]!.count).toBe(3)
        expect(status().causesBySource.mangadex).toEqual({ challenge: 3 })
    })

    it("makes the site eligible for the session setting, which stays off", async () => {
        const { checkUpdates } = await import("./handlers")
        const one = makeManga({ id: "m-1", title: "First", sourceId: "mangadex" })
        await db.manga.put(one)
        await db.sourceLinks.put(makeLink(one.id, "mangadex"))
        listMangaChaptersMock.mockRejectedValue(challenge())

        await checkUpdates()

        const stored = (await getProtected("siteSessions")) as { seen: object; enabled: object }
        expect(Object.keys(stored.seen)).toEqual(["https://api.reader.example"])
        expect(stored.enabled).toEqual({})
    })

    it("sees a challenge an adapter swallowed, rather than reporting nothing new", async () => {
        const { checkUpdates } = await import("./handlers")
        const one = makeManga({ id: "m-1", sourceId: "mangadex" })
        await db.manga.put(one)
        await db.sourceLinks.put(makeLink(one.id, "mangadex"))
        listMangaChaptersMock.mockImplementation(async (_item, _link, _language, check) => {
            check.onChallenge(challenge())
            return []
        })

        await checkUpdates()

        expect(status().needsVerify).toHaveLength(1)
        expect(status().checked).toBe(0)
    })

    it("sees a challenge an adapter rewrapped as an ordinary error", async () => {
        const { checkUpdates } = await import("./handlers")
        const one = makeManga({ id: "m-1", sourceId: "mangadex" })
        await db.manga.put(one)
        await db.sourceLinks.put(makeLink(one.id, "mangadex"))
        listMangaChaptersMock.mockImplementation(async (_item, _link, _language, check) => {
            check.onChallenge(challenge())
            throw new Error("could not parse the list")
        })

        await checkUpdates()

        expect(status().needsVerify).toHaveLength(1)
        expect(status().failed).toBe(0)
    })

    it("keeps real chapters when only a later page was challenged", async () => {
        const { checkUpdates } = await import("./handlers")
        const one = makeManga({ id: "m-1", sourceId: "mangadex" })
        await db.manga.put(one)
        await db.sourceLinks.put(makeLink(one.id, "mangadex"))
        listMangaChaptersMock.mockImplementation(async (_item, _link, _language, check) => {
            check.onChallenge(challenge())
            return [
                {
                    id: "mangadex:chapter:abc:1",
                    mangaId: "m-1",
                    sourceId: "mangadex",
                    sourceChapterId: "1",
                    title: "Chapter 1",
                    url: "https://reader.example/chapter/1",
                    sortKey: 1
                }
            ]
        })

        await checkUpdates()

        expect(status().needsVerify).toEqual([])
        expect(status().checked).toBe(1)
    })

    it("lets a tab-list source try its tab first, and prompts only when the tab is challenged too", async () => {
        const { checkUpdates } = await import("./handlers")
        tabListIds.add("mangadex")
        const one = makeManga({ id: "m-1", sourceId: "mangadex" })
        await db.manga.put(one)
        await db.sourceLinks.put(makeLink(one.id, "mangadex"))
        listMangaChaptersMock.mockRejectedValue(challenge())
        listChaptersViaRenderedTabMock.mockResolvedValueOnce([
            {
                id: "mangadex:chapter:abc:1",
                mangaId: "m-1",
                sourceId: "mangadex",
                sourceChapterId: "1",
                title: "Chapter 1",
                url: "https://reader.example/chapter/1",
                sortKey: 1
            }
        ])

        await checkUpdates()
        expect(listChaptersViaRenderedTabMock).toHaveBeenCalledTimes(1)
        expect(status().needsVerify).toEqual([])
        expect(status().checked).toBe(1)

        listChaptersViaRenderedTabMock.mockRejectedValueOnce(challenge("https://reader.example"))
        await checkUpdates()
        expect(status().needsVerify.map(row => row.origin)).toEqual(["https://reader.example"])
    })

    it("leaves a plain 403 in the skipped bucket with its status as the cause", async () => {
        const { checkUpdates } = await import("./handlers")
        const one = makeManga({ id: "m-1", sourceId: "mangadex" })
        await db.manga.put(one)
        await db.sourceLinks.put(makeLink(one.id, "mangadex"))
        listMangaChaptersMock.mockRejectedValue(new SourceRequestError("Request failed with status 403", 403))

        await checkUpdates()

        expect(status().needsVerify).toEqual([])
        expect(status().skippedSources).toEqual({ mangadex: 1 })
        expect(status().causesBySource).toEqual({ mangadex: { "http-403": 1 } })
    })

    it("tallies failures and empty lists by cause across titles", async () => {
        const { checkUpdates } = await import("./handlers")
        profileIds.add("mangadex")
        const titles = ["a", "b", "c", "d"].map(id =>
            makeManga({ id: `m-${id}`, sourceId: "mangadex", latestChapterId: "mangadex:chapter:x:1" })
        )
        await db.manga.bulkPut(titles)
        await db.sourceLinks.bulkPut(titles.map(t => makeLink(t.id, "mangadex")))
        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
            if (item.id === "m-a") throw new SourceRequestError("Request failed with status 500", 500)
            if (item.id === "m-b") throw new SourceRequestError("Request timed out after 15000ms")
            if (item.id === "m-c") throw new SourceError("invalid-response", "Response was not valid JSON")
            return []
        })

        await checkUpdates()

        expect(status().causesBySource).toEqual({ mangadex: { "http-500": 1, timeout: 1, parse: 1, empty: 1 } })
    })

    it("falls back to the site origin when the title's link is not a web address", async () => {
        const { checkUpdates } = await import("./handlers")
        const one = makeManga({ id: "m-1", sourceId: "mangadex" })
        await db.manga.put(one)
        await db.sourceLinks.put({ ...makeLink(one.id, "mangadex"), url: "javascript:alert(1)" })
        listMangaChaptersMock.mockRejectedValue(challenge("https://reader.example"))

        await checkUpdates()

        expect(status().needsVerify[0]?.openUrl).toBe("https://reader.example")
    })
})

describe("checkUpdates storage writes", () => {
    it("does not write updateStatus for a scoped (sourceId) check but does for a full check", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-1", sourceId: "mangadex" })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates(["mangadex"])
        expect(storageLocal.store.has("updateStatus")).toBe(false)

        await checkUpdates()
        expect(storageLocal.store.has("updateStatus")).toBe(true)
    })
})

describe("checkUpdates check-time saves", () => {
    const writes: { at: number; ids: string[] }[] = []

    beforeEach(() => {
        writes.length = 0
        fakeClock.active = true
        fakeClock.now = Date.parse("2026-01-01T12:00:00Z")
        vi.spyOn(Date, "now").mockImplementation(() => fakeClock.now)
        const set = storageLocal.set.getMockImplementation()!
        storageLocal.set.mockImplementation(async items => {
            const map = items["updateLastChecked"] as Record<string, number> | undefined
            if (map) writes.push({ at: fakeClock.now, ids: Object.keys(map).sort() })
            await set(items)
        })
    })
    afterEach(() => {
        fakeClock.active = false
    })

    const seed = async (count: number) => {
        const ids: string[] = []
        for (let i = 0; i < count; i++) {
            const manga = makeManga({ id: `t-${String(i).padStart(2, "0")}` })
            await db.manga.put(manga)
            await db.sourceLinks.put(makeLink(manga.id))
            ids.push(manga.id)
        }
        return ids
    }
    const stored = () => storageLocal.store.get("updateLastChecked") as Record<string, number> | undefined

    it("saves once at the end of a short run, with every title in it", async () => {
        const { checkUpdates } = await import("./handlers")
        const ids = await seed(15)
        listMangaChaptersMock.mockImplementation(async () => {
            fakeClock.now += 1_000
            return []
        })

        await checkUpdates()

        expect(writes).toHaveLength(1)
        expect(Object.keys(stored() ?? {}).sort()).toEqual(ids)
    })

    it("saves once a minute during a run of slow titles and loses nothing at its end", async () => {
        const { checkUpdates } = await import("./handlers")
        const ids = await seed(30)
        listMangaChaptersMock.mockImplementation(async () => {
            fakeClock.now += 5_000
            return []
        })

        await checkUpdates()

        const midRun = writes.slice(0, -1)
        expect(midRun.length).toBeGreaterThan(0)
        let previous = Date.parse("2026-01-01T12:00:00Z")
        for (const write of midRun) {
            expect(write.at - previous).toBeGreaterThanOrEqual(60_000)
            previous = write.at
        }
        expect(writes.at(-1)!.ids).toEqual(ids)
        for (const id of ids) expect(stored()?.[id]).toBeGreaterThan(0)
    })

    it("loses at most the last 20 titles when the worker dies within a minute", async () => {
        const { checkUpdates } = await import("./handlers")
        const ids = await seed(30)
        let calls = 0
        // What the last save held while a title is being asked is what is left if the worker dies there.
        let left: string[] = []
        listMangaChaptersMock.mockImplementation(async () => {
            if (++calls === 26) left = writes.at(-1)?.ids ?? []
            fakeClock.now += 200
            return []
        })

        await checkUpdates()

        expect(left).toEqual(ids.slice(0, 20))
    })

    it("keeps saving once a minute after the clock moves back during the run", async () => {
        const { checkUpdates } = await import("./handlers")
        const ids = await seed(10)
        let calls = 0
        let left: string[] = []
        listMangaChaptersMock.mockImplementation(async () => {
            calls += 1
            if (calls === 1) fakeClock.now -= 60 * 60_000
            if (calls === 10) left = writes.at(-1)?.ids ?? []
            fakeClock.now += 30_000
            return []
        })

        await checkUpdates()

        expect(left.length).toBeGreaterThanOrEqual(7)
        expect(Object.keys(stored() ?? {}).sort()).toEqual(ids)
    })

    it("saves a site's first refusal, and asks it for no other title", async () => {
        const { checkUpdates } = await import("./handlers")
        await seed(15)
        listMangaChaptersMock.mockRejectedValue(new SourceRequestError("Request failed with status 429", 429))

        await checkUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
        expect(Object.keys((storageLocal.store.get("updateHostBackoff") as object | undefined) ?? {})).toEqual([
            "mangadex.org",
            "source:mangadex"
        ])
        expect(writes).toHaveLength(2)
    })

    it("saves every title checked before an abort", async () => {
        const { checkUpdates, abortLongRunningTasks } = await import("./handlers")
        const ids = await seed(10)
        let calls = 0
        listMangaChaptersMock.mockImplementation(async () => {
            fakeClock.now += 1_000
            if (++calls === 4) abortLongRunningTasks()
            return []
        })

        await checkUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(4)
        expect(Object.keys(stored() ?? {}).sort()).toEqual(ids.slice(0, 3))
    })

    it("saves every title checked before an unexpected throw ends the run", async () => {
        const { checkUpdates } = await import("./handlers")
        const ids = await seed(10)
        listMangaChaptersMock.mockImplementation(async () => {
            fakeClock.now += 1_000
            return []
        })
        const get = db.sourceLinks.get.bind(db.sourceLinks)
        vi.spyOn(db.sourceLinks, "get").mockImplementation(((key: string) =>
            key === ids[5] ? Promise.reject(new Error("storage went away")) : get(key)) as typeof db.sourceLinks.get)
        vi.spyOn(console, "error").mockImplementation(() => {})

        await checkUpdates()

        expect(Object.keys(stored() ?? {}).sort()).toEqual(ids.slice(0, 5))
    })
})

describe("checkUpdates change reports", () => {
    it("reports the chapters of every title a run advanced", async () => {
        const { checkUpdates } = await import("./handlers")
        const ids = Array.from({ length: 5 }, (_, i) => `adv-${i}`)
        for (const id of ids) {
            await db.manga.put(makeManga({ id, latestChapterId: `${id}:1`, latestChapterNumber: 1 }))
            await db.sourceLinks.put(makeLink(id))
        }
        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) =>
            [1, 2].map(n => ({
                id: `${item.id}:${n}`,
                mangaId: item.id,
                sourceId: "mangadex",
                title: `${n}`,
                url: `https://x/${n}`,
                sortKey: n
            }))
        )

        await checkUpdates()

        expect(changes.of("chapters")?.titleIds?.slice().sort()).toEqual([...ids].sort())
        expect(changes.of("manga")?.ids?.slice().sort()).toEqual([...ids].sort())
    })

    it("reports the chapters and the title whose latest chapter changed", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-1", latestChapterId: "old-chapter" })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        const chapters: ChapterRecord[] = [
            {
                id: "old-chapter",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Ch 1",
                url: "https://x/1",
                sortKey: 1
            },
            {
                id: "new-chapter",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Ch 2",
                url: "https://x/2",
                sortKey: 2
            }
        ]
        listMangaChaptersMock.mockResolvedValue(chapters)

        await checkUpdates()

        expect(changes.of("chapters")?.titleIds).toEqual([manga.id])
        expect(changes.of("manga")?.ids).toEqual([manga.id])
    })

    it("reports nothing for a title whose stored chapters and latest chapter did not change", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-1", latestChapterId: "only-chapter" })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        const chapters: ChapterRecord[] = [
            {
                id: "only-chapter",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Ch 1",
                url: "https://x/1",
                sortKey: 1
            }
        ]
        await db.chapters.bulkPut(chapters)
        listMangaChaptersMock.mockResolvedValue(chapters)

        changes.clear()
        await checkUpdates()

        expect(changes.events()).toEqual([])
    })
})

describe("checkUpdates latestChapterNumber advance gate", () => {
    it("re-points a foreign latestChapterId without counting it as updated when the number did not advance", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-1", latestChapterId: "webtoons:ch22", latestChapterNumber: 22 })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        const chapters: ChapterRecord[] = [
            {
                id: "mangadex:ch20",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapter 20",
                url: "https://mangadex.org/chapter/20",
                sortKey: 20
            }
        ]
        listMangaChaptersMock.mockResolvedValue(chapters)

        await checkUpdates()

        const updatedManga = await db.manga.get(manga.id)
        expect(updatedManga?.latestChapterId).toBe("mangadex:ch20")
        expect(updatedManga?.latestChapterNumber).toBe(20)
        // Not counted as an update, but the re-pointed title still changed, so it is reported.
        expect(changes.of("manga")?.ids).toEqual([manga.id])
        const status = storageLocal.store.get("updateStatus") as { updated: number }
        expect(status.updated).toBe(0)
    })

    it("counts and reports when the id changed and the number advanced", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-1", latestChapterId: "old", latestChapterNumber: 20 })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        const chapters: ChapterRecord[] = [
            {
                id: "new",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapter 21",
                url: "https://mangadex.org/chapter/21",
                sortKey: 21
            }
        ]
        listMangaChaptersMock.mockResolvedValue(chapters)

        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as { updated: number }
        expect(status.updated).toBe(1)
        expect(changes.of("chapters")?.titleIds).toEqual([manga.id])
    })

    it("counts the chapters after the first one past a bogus chapter the list took down", async () => {
        const { checkUpdates } = await import("./handlers")
        const id = "mangadex:manga:hw"
        const at = (n: number): ChapterRecord => ({
            id: `${id}:chapter:${n}`,
            mangaId: id,
            sourceId: "mangadex",
            title: `Chapter ${n}`,
            url: `https://mangadex.org/chapter/hw-${n}`,
            sortKey: n
        })
        const upTo = (n: number) => Array.from({ length: n }, (_, i) => at(i + 1))
        await db.manga.put(makeManga({ id, latestChapterId: at(50).id, latestChapterNumber: 50 }))
        await db.sourceLinks.put(makeLink(id))
        await db.chapters.bulkPut(upTo(50))
        const updatedAfter = async (listed: ChapterRecord[]) => {
            listMangaChaptersMock.mockResolvedValue(listed)
            await checkUpdates()
            return {
                updated: (storageLocal.store.get("updateStatus") as { updated: number }).updated,
                latest: (await db.manga.get(id))?.latestChapterNumber
            }
        }
        expect(await updatedAfter([...upTo(50), at(1000)])).toEqual({ updated: 1, latest: 1000 })
        expect(await updatedAfter(upTo(50))).toEqual({ updated: 0, latest: 50 })
        expect(await updatedAfter(upTo(51))).toEqual({ updated: 1, latest: 51 })
        expect(await updatedAfter(upTo(52))).toEqual({ updated: 1, latest: 52 })
    })

    it("keeps counting an id change whose latest has a non-finite sortKey", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-1", latestChapterId: "old", latestChapterNumber: 20 })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        // IndexedDB keys (chapters is indexed on sortKey) can't be NaN, so use
        // Infinity to get a realistic non-finite sortKey - Number.isFinite(Infinity)
        // is false, which is what the guard actually checks.
        const chapters: ChapterRecord[] = [
            {
                id: "new",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapter ?",
                url: "https://mangadex.org/chapter/new",
                sortKey: Infinity
            }
        ]
        listMangaChaptersMock.mockResolvedValue(chapters)

        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as { updated: number }
        expect(status.updated).toBe(1)
        const updatedManga = await db.manga.get(manga.id)
        expect(updatedManga?.latestChapterId).toBe("new")
        expect(updatedManga?.latestChapterNumber).toBe(20)
    })
})

// Bug: the update check announced new chapters, and counted them, for chapters in a
// language other than the user's preferred one. listMangaChapters passes the preferred
// language to the adapter, but a multi-language source (e.g. MangaDex) tags each chapter
// and returns all of them; checkUpdates then picked `latest` from the full list. The fix
// computes `latest` from chaptersForLanguage(chapters, language) while still persisting
// the full list so switching the preferred language later re-exposes the others.
describe("checkUpdates preferred-language gate", () => {
    it("does not advance/notify/count a new chapter that is in a non-preferred language", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-1", latestChapterId: "en-20", latestChapterNumber: 20 })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        // Preferred language defaults to "en". A higher French chapter arrives alongside
        // the current English latest; it must not be treated as an update.
        const chapters: ChapterRecord[] = [
            {
                id: "en-20",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapter 20",
                url: "https://mangadex.org/chapter/en-20",
                sortKey: 20,
                language: "en"
            },
            {
                id: "fr-21",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapitre 21",
                url: "https://mangadex.org/chapter/fr-21",
                sortKey: 21,
                language: "fr"
            }
        ]
        listMangaChaptersMock.mockResolvedValue(chapters)

        await checkUpdates()

        const updated = await db.manga.get(manga.id)
        expect(updated?.latestChapterId).toBe("en-20")
        expect(updated?.latestChapterNumber).toBe(20)
        // The title did not change; only its stored chapter list did.
        expect(changes.of("manga")).toBeUndefined()
        expect(changes.of("chapters")?.titleIds).toEqual([manga.id])
        const status = storageLocal.store.get("updateStatus") as { updated: number }
        expect(status.updated).toBe(0)
        // The French chapter is still persisted so switching the preferred language to "fr"
        // later re-exposes it - only update DETECTION is language-scoped, not storage.
        expect(await db.chapters.get("fr-21")).toBeDefined()
    })

    it("still detects an advance when the new chapter is in the preferred language", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-1", latestChapterId: "en-20", latestChapterNumber: 20 })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        const chapters: ChapterRecord[] = [
            {
                id: "en-21",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapter 21",
                url: "https://mangadex.org/chapter/en-21",
                sortKey: 21,
                language: "en"
            },
            {
                id: "fr-99",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapitre 99",
                url: "https://mangadex.org/chapter/fr-99",
                sortKey: 99,
                language: "fr"
            }
        ]
        listMangaChaptersMock.mockResolvedValue(chapters)

        await checkUpdates()

        const updated = await db.manga.get(manga.id)
        // The en chapter 21 is the preferred-language latest; the fr 99 is ignored for the badge.
        expect(updated?.latestChapterId).toBe("en-21")
        expect(updated?.latestChapterNumber).toBe(21)
        const status = storageLocal.store.get("updateStatus") as { updated: number }
        expect(status.updated).toBe(1)
    })

    it("falls back to the full list for a title translated only in another language (never stranded)", async () => {
        const { checkUpdates } = await import("./handlers")

        // Preferred "en", but this title exists only in French. chaptersForLanguage falls
        // back to the full list, so the user still gets update detection rather than a
        // title frozen forever.
        const manga = makeManga({ id: "m-1", latestChapterId: "fr-20", latestChapterNumber: 20 })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        const chapters: ChapterRecord[] = [
            {
                id: "fr-20",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapitre 20",
                url: "https://mangadex.org/chapter/fr-20",
                sortKey: 20,
                language: "fr"
            },
            {
                id: "fr-21",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapitre 21",
                url: "https://mangadex.org/chapter/fr-21",
                sortKey: 21,
                language: "fr"
            }
        ]
        listMangaChaptersMock.mockResolvedValue(chapters)

        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as { updated: number }
        expect(status.updated).toBe(1)
        expect((await db.manga.get(manga.id))?.latestChapterNumber).toBe(21)
    })

    // A site took down a title's English chapters, so it now lists every language. Someone following it in
    // English must not be told about, or counted, chapters in other languages.
    const frenchOnly = (mangaId: string): ChapterRecord[] =>
        [30, 31].map(n => ({
            id: `fr-${n}`,
            mangaId,
            sourceId: "mangadex",
            title: `Chapitre ${n}`,
            url: `https://mangadex.org/chapter/fr-${n}`,
            sortKey: n,
            language: "fr"
        }))

    it("does not count other languages when the preferred-language chapters were taken down", async () => {
        const { checkUpdates } = await import("./handlers")
        const manga = makeManga({ id: "m-gone", latestChapterId: "en-20", latestChapterNumber: 20 })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        await db.chapters.put({
            id: "en-20",
            mangaId: manga.id,
            sourceId: "mangadex",
            title: "Chapter 20",
            url: "https://mangadex.org/chapter/en-20",
            sortKey: 20,
            language: "en"
        })
        listMangaChaptersMock.mockResolvedValue(frenchOnly(manga.id))

        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as { updated: number }
        expect(status.updated).toBe(0)
        expect((await db.manga.get(manga.id))?.latestChapterNumber).toBe(20)
    })

    it("brings back down a count other languages already raised", async () => {
        const { checkUpdates } = await import("./handlers")
        const manga = makeManga({ id: "m-raised", latestChapterId: "fr-31", latestChapterNumber: 31 })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        await db.chapters.put({
            id: "en-20",
            mangaId: manga.id,
            sourceId: "mangadex",
            title: "Chapter 20",
            url: "https://mangadex.org/chapter/en-20",
            sortKey: 20,
            language: "en"
        })
        listMangaChaptersMock.mockResolvedValue(frenchOnly(manga.id))

        await checkUpdates()

        const after = await db.manga.get(manga.id)
        expect(after?.latestChapterNumber).toBe(20)
        expect(after?.latestChapterId).toBe("en-20")
        const status = storageLocal.store.get("updateStatus") as { updated: number }
        expect(status.updated).toBe(0)
    })
})

// Regression test for the UNNUMBERED_SORT_KEY (Infinity) leak class, site 4 (wrong
// latest pointer): the reduce that picks `latest` used to key purely on `>`, so a
// single unnumbered chapter (sortKey: Infinity) always won and became
// latestChapterId/sourceUrl - pointing the manga at a chapter with no real number, even
// though a genuinely numbered, higher chapter was fetched in the same batch.
describe("checkUpdates unnumbered-chapter guard (Infinity leak class, site 4)", () => {
    it("points latestChapterId/sourceUrl at the highest NUMBERED chapter, ignoring an unnumbered one fetched alongside it", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-1", latestChapterId: "old", latestChapterNumber: 5 })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        const chapters: ChapterRecord[] = [
            {
                id: "ch-6",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapter 6",
                url: "https://mangadex.org/chapter/6",
                sortKey: 6
            },
            {
                id: "ch-extra",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Extra",
                url: "https://mangadex.org/chapter/extra",
                sortKey: Number.POSITIVE_INFINITY
            }
        ]
        listMangaChaptersMock.mockResolvedValue(chapters)

        await checkUpdates()

        const updated = await db.manga.get(manga.id)
        expect(updated?.latestChapterId).toBe("ch-6")
        expect(updated?.sourceUrl).toBe("https://mangadex.org/chapter/6")
        expect(updated?.latestChapterNumber).toBe(6)
    })
})

describe("checkUpdates MangaHub junk-row purge wiring", () => {
    it("calls the shared purge helper for a mangahub title after a successful chapter-list fetch", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-mangahub", sourceId: "mangahub" })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id, "mangahub"))
        const chapters: ChapterRecord[] = [
            {
                id: "mangahub:chapter:some-series:1",
                mangaId: manga.id,
                sourceId: "mangahub",
                title: "Chapter 1",
                url: "https://mangahub.io/chapter/some-series/chapter-1",
                sortKey: 1
            }
        ]
        listMangaChaptersMock.mockResolvedValue(chapters)

        await checkUpdates()

        expect(purgeStaleMangahubChapterRowsMock).toHaveBeenCalledTimes(1)
        expect(purgeStaleMangahubChapterRowsMock).toHaveBeenCalledWith(
            manga.id,
            new Set(["mangahub:chapter:some-series:1"])
        )
    })

    it("does not call the purge helper for a non-mangahub title", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-mangadex", sourceId: "mangadex" })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id, "mangadex"))
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        expect(purgeStaleMangahubChapterRowsMock).not.toHaveBeenCalled()
    })
})

describe("repairMangahubChapterNumbers one-shot poisoned-library sweep", () => {
    beforeEach(pauseIdGuard)
    afterEach(resumeIdGuard)

    it("corrects a poisoned mangahub manga's latestChapterNumber even when manualTracking/onHold would make checkUpdates skip it", async () => {
        const { repairMangahubChapterNumbers } = await import("./handlers")

        const poisoned = makeManga({
            id: "mangahub:manga:some-series",
            sourceId: "mangahub",
            sourceMangaId: "some-series",
            mangaUrl: "https://mangahub.io/manga/some-series",
            latestChapterNumber: 2650711,
            latestChapterId: "mangahub:chapter:some-series:2650711",
            manualTracking: true,
            onHold: true
        })
        await db.manga.put(poisoned)
        const freshChapters: ChapterRecord[] = [
            {
                id: "mangahub:chapter:some-series:1",
                mangaId: poisoned.id,
                sourceId: "mangahub",
                title: "Chapter 1",
                url: "https://mangahub.io/chapter/some-series/chapter-1",
                sortKey: 1
            },
            {
                id: "mangahub:chapter:some-series:2",
                mangaId: poisoned.id,
                sourceId: "mangahub",
                title: "Chapter 2",
                url: "https://mangahub.io/chapter/some-series/chapter-2",
                sortKey: 2
            }
        ]
        listChaptersForSourceMock.mockResolvedValue(freshChapters)

        await repairMangahubChapterNumbers()

        expect(listChaptersForSourceMock).toHaveBeenCalledTimes(1)
        const updated = await db.manga.get(poisoned.id)
        expect(updated?.latestChapterNumber).toBe(2)
        expect(updated?.latestChapterId).toBe("mangahub:chapter:some-series:2")
        // manualTracking/onHold are untouched by the repair - only the poisoned numbers are.
        expect(updated?.manualTracking).toBe(true)
        expect(updated?.onHold).toBe(true)
        expect(purgeStaleMangahubChapterRowsMock).toHaveBeenCalledWith(
            poisoned.id,
            new Set(["mangahub:chapter:some-series:1", "mangahub:chapter:some-series:2"])
        )
    })

    it("ignores non-mangahub and non-poisoned manga", async () => {
        const { repairMangahubChapterNumbers } = await import("./handlers")

        const healthy = makeManga({
            id: "mangahub:manga:healthy",
            sourceId: "mangahub",
            sourceMangaId: "healthy",
            mangaUrl: "https://mangahub.io/manga/healthy",
            latestChapterNumber: 42
        })
        const otherSourcePoisoned = makeManga({
            id: "other:manga:weird",
            sourceId: "mangadex",
            sourceMangaId: "weird",
            mangaUrl: "https://mangadex.org/title/weird",
            latestChapterNumber: 2_000_000
        })
        await db.manga.bulkPut([healthy, otherSourcePoisoned])

        await repairMangahubChapterNumbers()

        expect(listChaptersForSourceMock).not.toHaveBeenCalled()
    })

    it("sets the one-time completion flag and does not re-fetch on a second invocation", async () => {
        const { repairMangahubChapterNumbers } = await import("./handlers")

        const poisoned = makeManga({
            id: "mangahub:manga:some-series",
            sourceId: "mangahub",
            sourceMangaId: "some-series",
            mangaUrl: "https://mangahub.io/manga/some-series",
            latestChapterNumber: 2650711
        })
        await db.manga.put(poisoned)
        listChaptersForSourceMock.mockResolvedValue([
            {
                id: "mangahub:chapter:some-series:1",
                mangaId: poisoned.id,
                sourceId: "mangahub",
                title: "Chapter 1",
                url: "https://mangahub.io/chapter/some-series/chapter-1",
                sortKey: 1
            }
        ])

        await repairMangahubChapterNumbers()
        expect(listChaptersForSourceMock).toHaveBeenCalledTimes(1)
        expect(storageLocal.store.get("chapterIdRepairDone5")).toBe(true)

        listChaptersForSourceMock.mockClear()
        await repairMangahubChapterNumbers()

        expect(listChaptersForSourceMock).not.toHaveBeenCalled()
    })

    it("locally heals the poisoned number even when the fetch fails (Cloudflare block)", async () => {
        const { repairMangahubChapterNumbers } = await import("./handlers")

        const poisoned = makeManga({
            id: "mangahub:manga:some-series",
            sourceId: "mangahub",
            sourceMangaId: "some-series",
            mangaUrl: "https://mangahub.io/manga/some-series",
            latestChapterNumber: 2650711
        })
        await db.manga.put(poisoned)
        // A real chapter row plus a poisoned internal-id row cached locally.
        await db.chapters.bulkPut([
            {
                id: "mangahub:chapter:some-series:105",
                mangaId: poisoned.id,
                sourceId: "mangahub",
                title: "Chapter 105",
                url: "https://mangahub.io/chapter/some-series/chapter-105",
                sortKey: 105
            },
            {
                id: "mangahub:chapter:some-series:2650711",
                mangaId: poisoned.id,
                sourceId: "mangahub",
                title: "External chapter",
                url: "https://mangahub.io/chapter/some-series/chapter-2650711",
                sortKey: 2650711
            }
        ])
        listChaptersForSourceMock.mockRejectedValue(new Error("cloudflare 403"))

        await expect(repairMangahubChapterNumbers()).resolves.toBeUndefined()

        expect(storageLocal.store.get("chapterIdRepairDone5")).toBe(true)
        // The local clamp heals the badge from the highest real row and deletes the poison,
        // with no network at all.
        const healed = await db.manga.get(poisoned.id)
        expect(healed?.latestChapterNumber).toBe(105)
        const remaining = await db.chapters.where("mangaId").equals(poisoned.id).toArray()
        expect(remaining.every(c => c.sortKey < 100_000)).toBe(true)
    })

    // Fix 4: guard against writing a freshly-fetched chapter list back to a manga a
    // concurrent library:remove/merge deleted while the network fetch was in flight.
    it("does not write the fetched chapters back when the manga is deleted during the fetch (race guard)", async () => {
        const { repairMangahubChapterNumbers } = await import("./handlers")

        const poisoned = makeManga({
            id: "mangahub:manga:some-series",
            sourceId: "mangahub",
            sourceMangaId: "some-series",
            mangaUrl: "https://mangahub.io/manga/some-series",
            latestChapterNumber: 2650711
        })
        await db.manga.put(poisoned)
        const freshChapters: ChapterRecord[] = [
            {
                id: "mangahub:chapter:some-series:1",
                mangaId: poisoned.id,
                sourceId: "mangahub",
                title: "Chapter 1",
                url: "https://mangahub.io/chapter/some-series/chapter-1",
                sortKey: 1
            }
        ]
        // Simulate a concurrent library:remove landing exactly while the network
        // fetch is in flight - by the time the fetch resolves, the manga row is gone.
        listChaptersForSourceMock.mockImplementation(async () => {
            await db.manga.delete(poisoned.id)
            return freshChapters
        })

        await repairMangahubChapterNumbers()

        expect(await db.chapters.count()).toBe(0)
        expect(purgeStaleMangahubChapterRowsMock).not.toHaveBeenCalled()
        // The local clamp healed + reported while the manga still existed (before the
        // concurrent delete); the network repair below correctly writes nothing to the gone row.
        expect(changes.of("manga")?.ids).toEqual([poisoned.id])
        expect(await db.manga.get(poisoned.id)).toBeUndefined()
        // The sweep still completes and sets the flag - a race on one title doesn't
        // abort the rest of the (empty, in this case) loop.
        expect(storageLocal.store.get("chapterIdRepairDone5")).toBe(true)
    })

    it("runs the same sweep when a page asks through the updates:repair-chapter-numbers message", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")
        const handler = updatesSourcesHandlers["updates:repair-chapter-numbers"]
        expect(handler).toBeDefined()

        const poisoned = makeManga({
            id: "demo:manga:night-walker",
            sourceId: "demo",
            sourceMangaId: "night-walker",
            mangaUrl: "https://reader.example.invalid/series/night-walker",
            latestChapterNumber: 2650711
        })
        await db.manga.put(poisoned)
        await db.chapters.bulkPut([
            {
                id: "demo:chapter:night-walker:105",
                mangaId: poisoned.id,
                sourceId: "demo",
                title: "Chapter 105",
                url: "https://reader.example.invalid/night-walker/105",
                sortKey: 105
            },
            {
                id: "demo:chapter:night-walker:2650711",
                mangaId: poisoned.id,
                sourceId: "demo",
                title: "External chapter",
                url: "https://reader.example.invalid/night-walker/2650711",
                sortKey: 2650711
            }
        ])

        await expect(
            handler!({ type: "updates:repair-chapter-numbers" }, { sender: { url: "chrome-extension://ext/app.html" } })
        ).resolves.toBeUndefined()

        expect(storageLocal.store.get("chapterIdRepairDone5")).toBe(true)
        expect((await db.manga.get(poisoned.id))?.latestChapterNumber).toBe(105)
        expect(await db.chapters.get("demo:chapter:night-walker:2650711")).toBeUndefined()
        // Only the one site whose chapter list can hold internal ids is fetched again; this title heals locally.
        expect(listChaptersForSourceMock).not.toHaveBeenCalled()
    })
})

// Same unnumbered-chapter guard as checkUpdates (Infinity leak class, site 4) - this
// reduce is a separate copy of the identical bug, not the one called out by line
// number in the spec, but it's the exact same pattern in the same file.
describe("repairMangahubChapterNumbers unnumbered-chapter guard (Infinity leak class, site 4)", () => {
    beforeEach(pauseIdGuard)
    afterEach(resumeIdGuard)

    it("repairs latestChapterId to the highest NUMBERED chapter, ignoring an unnumbered one fetched alongside it", async () => {
        const { repairMangahubChapterNumbers } = await import("./handlers")

        const poisoned = makeManga({
            id: "mangahub:manga:some-series",
            sourceId: "mangahub",
            sourceMangaId: "some-series",
            mangaUrl: "https://mangahub.io/manga/some-series",
            latestChapterNumber: 2650711,
            latestChapterId: "mangahub:chapter:some-series:2650711"
        })
        await db.manga.put(poisoned)
        const freshChapters: ChapterRecord[] = [
            {
                id: "mangahub:chapter:some-series:1",
                mangaId: poisoned.id,
                sourceId: "mangahub",
                title: "Chapter 1",
                url: "https://mangahub.io/chapter/some-series/chapter-1",
                sortKey: 1
            },
            {
                id: "mangahub:chapter:some-series:extra",
                mangaId: poisoned.id,
                sourceId: "mangahub",
                title: "Extra",
                url: "https://mangahub.io/chapter/some-series/chapter-extra",
                sortKey: Number.POSITIVE_INFINITY
            }
        ]
        listChaptersForSourceMock.mockResolvedValue(freshChapters)

        await repairMangahubChapterNumbers()

        const updated = await db.manga.get(poisoned.id)
        expect(updated?.latestChapterId).toBe("mangahub:chapter:some-series:1")
        expect(updated?.latestChapterNumber).toBe(1)
    })
})

// Fix 8: the completion flag used to be set in a finally attached to one try that
// wrapped BOTH the initial poisoned-titles query AND the per-title loop, so a
// transient failure on the initial query alone (before any title was examined)
// permanently set the flag with no retry path. The query and the loop now have
// separate try blocks - only a run where the loop itself actually executed (even
// if every title in it failed) sets the flag.
describe("repairMangahubChapterNumbers initial-query failure (Fix 8)", () => {
    beforeEach(pauseIdGuard)
    afterEach(resumeIdGuard)

    it("does not set the completion flag when the initial poisoned-titles query fails, and retries the query on the next call", async () => {
        const { repairMangahubChapterNumbers } = await import("./handlers")

        const whereSpy = vi.spyOn(db.manga, "filter").mockImplementationOnce(() => {
            throw new Error("query exploded")
        })

        await expect(repairMangahubChapterNumbers()).resolves.toBeUndefined()

        expect(storageLocal.store.get("chapterIdRepairDone5")).toBeUndefined()
        expect(listChaptersForSourceMock).not.toHaveBeenCalled()
        whereSpy.mockRestore()

        // A second call must attempt the query again (not early-return because a
        // flag was wrongly set) and, this time succeeding, actually run the sweep.
        const poisoned = makeManga({
            id: "mangahub:manga:some-series",
            sourceId: "mangahub",
            sourceMangaId: "some-series",
            mangaUrl: "https://mangahub.io/manga/some-series",
            latestChapterNumber: 2650711
        })
        await db.manga.put(poisoned)
        listChaptersForSourceMock.mockResolvedValue([
            {
                id: "mangahub:chapter:some-series:1",
                mangaId: poisoned.id,
                sourceId: "mangahub",
                title: "Chapter 1",
                url: "https://mangahub.io/chapter/some-series/chapter-1",
                sortKey: 1
            }
        ])

        await repairMangahubChapterNumbers()

        expect(listChaptersForSourceMock).toHaveBeenCalledTimes(1)
        expect(storageLocal.store.get("chapterIdRepairDone5")).toBe(true)
    })
})

describe("backfillMangaGenres change reports", () => {
    it("reports each title whose genres it filled", async () => {
        const { backfillMangaGenres } = await import("./handlers")

        const mangaA = makeManga({ id: "m-a", mangaUrl: "https://mangadex.org/title/a" })
        const mangaB = makeManga({ id: "m-b", mangaUrl: "https://mangadex.org/title/b" })
        await db.manga.bulkPut([mangaA, mangaB])
        resolveGenresForMock.mockResolvedValue(["Action"])

        await backfillMangaGenres()

        expect(changes.of("manga")?.ids?.slice().sort()).toEqual(["m-a", "m-b"])
    })

    it("reports nothing when nothing needed backfilling", async () => {
        const { backfillMangaGenres } = await import("./handlers")

        await backfillMangaGenres()

        expect(changes.events()).toEqual([])
    })

    it("fills an unknown publication status from the metadata provider", async () => {
        const { backfillMangaGenres } = await import("./handlers")

        // A non-MangaDex title with genres + cover already present, only status unknown.
        const m = makeManga({
            id: "m-status",
            title: "Solo Leveling",
            sourceId: "mangakatana",
            status: "unknown",
            genres: ["Action"],
            coverUrl: "https://cdn/cover.jpg"
        })
        await db.manga.put(m)
        resolveMetadataMock.mockResolvedValue({ anilistId: 105398, title: "Solo Leveling", status: "completed" })

        await backfillMangaGenres()

        const stored = await db.manga.get("m-status")
        expect(stored?.status).toBe("completed")
        expect(stored?.anilistId).toBe(105398)
        expect(stored?.metadataUpdatedAt).toBeGreaterThan(0)
    })

    it("does not flip an ongoing title to finished (or rebind anilistId) on a wrong-title fuzzy match", async () => {
        const { backfillMangaGenres } = await import("./handlers")

        // Already correctly bound + genuinely ongoing. AniList's fuzzy search returns a
        // DIFFERENT, finished series - no title check would mis-file it as completed and
        // clobber the good anilistId, later pushing progress to the wrong entry.
        const m = makeManga({
            id: "m-fuzzy",
            title: "My Obscure Webtoon",
            normalizedTitle: "my obscure webtoon",
            sourceId: "mangakatana",
            status: "ongoing",
            genres: ["Action"],
            coverUrl: "https://cdn/cover.jpg",
            anilistId: 111
        })
        await db.manga.put(m)
        resolveMetadataMock.mockResolvedValue({
            anilistId: 999,
            title: "Completely Different Finished Series",
            status: "completed"
        })

        await backfillMangaGenres()

        const stored = await db.manga.get("m-fuzzy")
        expect(stored?.status).toBe("ongoing")
        expect(stored?.anilistId).toBe(111)
    })

    it("upgrades an ongoing title to the catalog's finished status so it can reach Completed (S1)", async () => {
        const { backfillMangaGenres } = await import("./handlers")

        // Genres + cover already present, status still "ongoing" from add-time; the series
        // has since finished upstream.
        const m = makeManga({
            id: "m-finished",
            title: "Finished Upstream",
            sourceId: "mangakatana",
            status: "ongoing",
            genres: ["Action"],
            coverUrl: "https://cdn/cover.jpg"
        })
        await db.manga.put(m)
        resolveMetadataMock.mockResolvedValue({ title: "Finished Upstream", status: "completed" })

        await backfillMangaGenres()

        expect((await db.manga.get("m-finished"))?.status).toBe("completed")
    })

    it("does not downgrade an ongoing title when the catalog still reports ongoing (S1)", async () => {
        const { backfillMangaGenres } = await import("./handlers")

        const m = makeManga({
            id: "m-still-ongoing",
            sourceId: "mangakatana",
            status: "ongoing",
            genres: ["Action"],
            coverUrl: "https://cdn/cover.jpg"
        })
        await db.manga.put(m)
        resolveMetadataMock.mockResolvedValue({ status: "ongoing" })

        await backfillMangaGenres()

        expect((await db.manga.get("m-still-ongoing"))?.status).toBe("ongoing")
    })

    it("fetches a catalog cover from an official source through the site's cover route and stores the original", async () => {
        const { backfillMangaGenres } = await import("./handlers")
        const { fetchCoverBlob } = await import("../library/covers")
        const official = "https://uploads.mangadex.org/covers/abc/def.jpg"

        const m = makeManga({ id: "m-proxied", sourceId: "reader-example", status: "ongoing", genres: ["Action"] })
        await db.manga.put(m)
        resolveMetadataMock.mockResolvedValue({ status: "ongoing", coverUrl: official })
        vi.mocked(fetchCoverBlob).mockClear()

        await backfillMangaGenres()

        expect((await db.manga.get("m-proxied"))?.coverUrl).toBe(official)
        expect(fetchCoverBlob).toHaveBeenCalledWith(`https://weeb.ltd/api/cover?u=${encodeURIComponent(official)}`)
        expect(fetchCoverBlob).not.toHaveBeenCalledWith(official)
    })

    it("stamps metadataUpdatedAt on a no-match so it is not re-queried next run", async () => {
        const { backfillMangaGenres } = await import("./handlers")

        const m = makeManga({ id: "m-nomatch", status: "unknown", genres: ["Action"], coverUrl: "https://cdn/c.jpg" })
        await db.manga.put(m)
        resolveMetadataMock.mockResolvedValue(null)

        await backfillMangaGenres()

        const stored = await db.manga.get("m-nomatch")
        expect(stored?.status).toBe("unknown")
        expect(stored?.metadataUpdatedAt).toBeGreaterThan(0)
    })
})

describe("checkUpdates progress writes", () => {
    it("writes incremental updateProgress and marks it done when the loop finishes", async () => {
        const { checkUpdates } = await import("./handlers")

        const mangaA = makeManga({ id: "m-a", title: "Manga A" })
        const mangaB = makeManga({ id: "m-b", title: "Manga B" })
        await db.manga.bulkPut([mangaA, mangaB])
        await db.sourceLinks.bulkPut([makeLink(mangaA.id), makeLink(mangaB.id)])
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        const finalProgress = storageLocal.store.get("updateProgress") as {
            running: boolean
            done: number
            total: number
        }
        expect(finalProgress.running).toBe(false)
        expect(finalProgress.done).toBe(2)
        expect(finalProgress.total).toBe(2)
    })

    it("records a failure state instead of throwing when loading the library fails", async () => {
        const { checkUpdates } = await import("./handlers")

        vi.spyOn(db.manga, "toArray").mockRejectedValueOnce(new Error("db exploded"))

        await expect(checkUpdates()).resolves.toBeUndefined()

        const finalProgress = storageLocal.store.get("updateProgress") as { running: boolean }
        expect(finalProgress.running).toBe(false)
        const status = storageLocal.store.get("updateStatus") as {
            errors: Array<{ message: string }>
        }
        expect(status.errors[0]?.message).toBe("db exploded")
    })
})

describe("updates:check handler", () => {
    it("acks immediately without awaiting the full check, and reports alreadyRunning on a concurrent call", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")

        const manga = makeManga({ id: "m-1" })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))

        let resolveFirst: (() => void) | undefined
        listMangaChaptersMock.mockImplementation(
            () =>
                new Promise(resolve => {
                    resolveFirst = () => resolve([])
                })
        )

        const handler = updatesSourcesHandlers["updates:check"]
        if (!handler) throw new Error("handler missing")

        const ack = (await handler({ type: "updates:check" }, { sender: {} })) as { started: boolean }
        expect(ack.started).toBe(true)

        await vi.waitFor(() => expect(listMangaChaptersMock).toHaveBeenCalledTimes(1))

        const secondAck = (await handler({ type: "updates:check" }, { sender: {} })) as {
            started: boolean
            alreadyRunning?: boolean
        }
        expect(secondAck.started).toBe(false)
        expect(secondAck.alreadyRunning).toBe(true)

        resolveFirst?.()
        await vi.waitFor(() => expect(storageLocal.store.get("updateStatus")).toBeTruthy())
    })

    it("re-checks every site named in one message (fix-it Retry now and Turn on)", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")
        const handler = updatesSourcesHandlers["updates:check"]
        if (!handler) throw new Error("handler missing")
        await db.manga.put(makeManga({ id: "md-title" }))
        await db.sourceLinks.put(makeLink("md-title"))
        await db.manga.put(makeManga({ id: "kg-title", sourceId: "kagane" }))
        await db.sourceLinks.put({ ...makeLink("kg-title", "kagane"), url: "https://kagane.example/title/kg-title" })
        await db.manga.put(makeManga({ id: "other-title", sourceId: "mangakatana" }))
        await db.sourceLinks.put({ ...makeLink("other-title", "mangakatana"), url: "https://katana.example/t/other" })

        let releaseFirst: () => void = () => {}
        const held = new Promise<[]>(resolve => (releaseFirst = () => resolve([])))
        listMangaChaptersMock.mockImplementation((item: LibraryManga) =>
            item.id === "md-title" ? held : Promise.resolve([])
        )

        const askedSoFar = () => listMangaChaptersMock.mock.calls.map(call => (call[0] as LibraryManga).id)
        const first = await handler({ type: "updates:check", sourceIds: ["mangadex", "kagane"] }, { sender: {} })
        expect(first).toEqual({ started: true })
        await vi.waitFor(() => expect(askedSoFar()).toContain("md-title"))
        const second = await handler({ type: "updates:check", sourceIds: ["mangakatana"] }, { sender: {} })
        expect(second, "a request while a check runs is refused, so the page can say so").toEqual({
            started: false,
            alreadyRunning: true
        })

        releaseFirst()
        await vi.waitFor(
            () =>
                expect((storageLocal.store.get("updateProgress") as { running: boolean } | undefined)?.running).toBe(
                    false
                ),
            { timeout: 5000 }
        )

        const asked = askedSoFar()
        expect(asked, "the second source was never re-checked").toContain("kg-title")
        expect(asked).toContain("md-title")
        expect(asked).not.toContain("other-title")
    })
})

describe("updates:check handler stale-progress self-healing", () => {
    it("clears a stuck updateProgress from a crashed check and proceeds with a new check", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")

        const manga = makeManga({ id: "m-1" })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        listMangaChaptersMock.mockResolvedValue([])

        // Simulate a service worker that was killed mid-loop on a previous check:
        // running: true with a startedAt well past the staleness threshold, and
        // nothing left to ever flip it back to false.
        const staleStartedAt = Date.now() - 20 * 60 * 1000
        await storageLocal.set({
            updateProgress: { running: true, done: 0, total: 0, startedAt: staleStartedAt }
        })

        const handler = updatesSourcesHandlers["updates:check"]
        if (!handler) throw new Error("handler missing")

        const ack = (await handler({ type: "updates:check" }, { sender: {} })) as {
            started: boolean
            alreadyRunning?: boolean
        }

        expect(ack.started).toBe(true)
        expect(ack.alreadyRunning).toBeUndefined()

        await vi.waitFor(() => expect(listMangaChaptersMock).toHaveBeenCalledTimes(1))
        await vi.waitFor(
            () => {
                const progress = storageLocal.store.get("updateProgress") as { running: boolean; startedAt: number }
                expect(progress.running).toBe(false)
            },
            { timeout: 2000 }
        )
    })

    it("treats a recent running updateProgress as still active and reports alreadyRunning", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")

        // Well within the staleness threshold - a check plausibly still in progress.
        const recentStartedAt = Date.now() - 30 * 1000
        await storageLocal.set({
            updateProgress: { running: true, done: 0, total: 5, startedAt: recentStartedAt }
        })

        const handler = updatesSourcesHandlers["updates:check"]
        if (!handler) throw new Error("handler missing")

        const ack = (await handler({ type: "updates:check" }, { sender: {} })) as {
            started: boolean
            alreadyRunning?: boolean
        }

        expect(ack.started).toBe(false)
        expect(ack.alreadyRunning).toBe(true)
        // The recent progress record must be left untouched, not overwritten.
        expect(listMangaChaptersMock).not.toHaveBeenCalled()
        const progress = storageLocal.store.get("updateProgress") as { running: boolean; startedAt: number }
        expect(progress.running).toBe(true)
        expect(progress.startedAt).toBe(recentStartedAt)
    })
})

describe("clearStaleUpdateProgress (startup/install proactive recovery)", () => {
    it("flips a persisted running: true to false, regardless of age", async () => {
        const { clearStaleUpdateProgress } = await import("./handlers")
        // Even a RECENT running record is stale at startup: the in-memory guard is
        // false in a fresh worker, so nothing is actually running to belong to it. A
        // check that crashed the extension mid-update bricked the UI on exactly this.
        await storageLocal.set({
            updateProgress: { running: true, done: 3, total: 10, startedAt: Date.now() - 5000 }
        })

        await clearStaleUpdateProgress()

        const progress = storageLocal.store.get("updateProgress") as { running: boolean; done: number; total: number }
        expect(progress.running).toBe(false)
        // Display fields are preserved so the UI can still show the last known counts.
        expect(progress.done).toBe(3)
        expect(progress.total).toBe(10)
    })

    it("is a no-op when there is no progress record or it is already not running", async () => {
        const { clearStaleUpdateProgress } = await import("./handlers")
        await clearStaleUpdateProgress()
        expect(storageLocal.store.get("updateProgress")).toBeUndefined()

        await storageLocal.set({ updateProgress: { running: false, done: 1, total: 1, startedAt: 1 } })
        storageLocal.set.mockClear()
        await clearStaleUpdateProgress()
        expect(storageLocal.set).not.toHaveBeenCalled()
    })

    it("does not resurrect a stale snapshot over a check that completed during its read (TOCTOU)", async () => {
        const { checkUpdates, clearStaleUpdateProgress } = await import("./handlers")

        // Genuinely stale record from a crashed prior check.
        await storageLocal.set({ updateProgress: { running: true, done: 3, total: 10, startedAt: 111 } })

        // Gate the FIRST get() so a whole checkUpdates cycle runs to completion before
        // clearStaleUpdateProgress proceeds past its await - the real race is the read
        // being issued before a fresh check starts but resolving after it finishes.
        const originalGet = storageLocal.get.getMockImplementation()!
        let release!: () => void
        const gate = new Promise<void>(r => (release = r))
        storageLocal.get.mockImplementationOnce(async (...args: unknown[]) => {
            await gate
            return originalGet(...(args as [string]))
        })

        const clearPromise = clearStaleUpdateProgress()
        await checkUpdates() // empty library -> writes a fresh {running:false, done:0, total:0, startedAt:T1}
        release()
        await clearPromise

        const progress = storageLocal.store.get("updateProgress") as { done: number; total: number; startedAt: number }
        // Must reflect the fresh check, not the stale done:3/total:10/startedAt:111 snapshot.
        expect(progress.done).toBe(0)
        expect(progress.total).toBe(0)
        expect(progress.startedAt).not.toBe(111)
    })
})

describe("abortLongRunningTasks covers backfillMangaGenres", () => {
    it("stops the genre backfill loop at the next title", async () => {
        const { backfillMangaGenres, abortLongRunningTasks } = await import("./handlers")

        for (let i = 0; i < 4; i++) {
            await db.manga.put(makeManga({ id: `g-${i}`, mangaUrl: `https://example.test/${i}`, genres: [] }))
        }
        // Abort while the first title is resolving - the loop must break before the rest.
        resolveGenresForMock.mockImplementation(async () => {
            abortLongRunningTasks()
            return []
        })

        await backfillMangaGenres()

        expect(resolveGenresForMock).toHaveBeenCalledTimes(1)
    })

    it("says that the pass and a check still run until they have ended", async () => {
        const { backfillMangaGenres, checkUpdates, abortLongRunningTasks } = await import("./handlers")
        await db.manga.put(makeManga({ id: "g-0", mangaUrl: "https://example.test/0", genres: [] }))
        await db.sourceLinks.put(makeLink("g-0"))
        const running: boolean[] = []
        resolveGenresForMock.mockImplementation(async () => {
            running.push(abortLongRunningTasks())
            return []
        })
        listMangaChaptersMock.mockImplementation(async () => {
            running.push(abortLongRunningTasks())
            return []
        })
        await backfillMangaGenres()
        expect(abortLongRunningTasks()).toBe(false)
        await checkUpdates()
        expect(abortLongRunningTasks()).toBe(false)
        expect(running).toEqual([true, true])
    })

    it("does not run the cover fetch for a title whose genre fetch triggered the abort", async () => {
        const { backfillMangaGenres, abortLongRunningTasks } = await import("./handlers")

        // Missing BOTH genres and cover, so both branches would otherwise run for this title.
        await db.manga.put(makeManga({ id: "g-both", mangaUrl: "https://example.test/x", genres: [] }))
        resolveGenresForMock.mockImplementation(async () => {
            abortLongRunningTasks()
            return []
        })
        resolveCoverForMock.mockResolvedValue("https://example.test/cover.jpg")

        await backfillMangaGenres()

        expect(resolveGenresForMock).toHaveBeenCalledTimes(1)
        expect(resolveCoverForMock).not.toHaveBeenCalled()
    })
})

describe("backfillMangaGenres on a site that answers 429", () => {
    it("asks that site for no other title, and goes on with the other sites", async () => {
        const { backfillMangaGenres } = await import("./handlers")
        const genreless = (id: string, sourceId: string) =>
            makeManga({ id, sourceId, mangaUrl: `https://${sourceId}.test/${id}`, genres: [] })
        await db.manga.bulkPut([genreless("a1", "busy"), genreless("a2", "busy"), genreless("b1", "calm")])
        const asked: string[] = []
        resolveGenresForMock.mockImplementation(async (source, check) => {
            asked.push(source.sourceId)
            if (source.sourceId === "busy")
                check?.onRateLimit?.(new SourceRequestError("Request failed with status 429", 429))
            return []
        })

        await backfillMangaGenres()

        expect(asked).toEqual(["busy", "calm"])
    })
})

describe("checkUpdates concurrency guard", () => {
    it("a second concurrent call returns immediately instead of running the loop twice", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-1" })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))

        let resolveFirst: (() => void) | undefined
        listMangaChaptersMock.mockImplementation(
            () =>
                new Promise(resolve => {
                    resolveFirst = () => resolve([])
                })
        )

        const first = checkUpdates()
        // Let the first call reach the in-flight fetch before starting the second.
        // Poll rather than a fixed tick - how many microtasks the DB reads take
        // before reaching listMangaChapters varies (much slower under coverage
        // instrumentation), so a single setTimeout(0) is not reliably enough.
        await vi.waitFor(() => expect(listMangaChaptersMock).toHaveBeenCalledTimes(1))

        const second = checkUpdates()
        const secondResult = await second
        expect(secondResult).toBeUndefined()
        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)

        resolveFirst?.()
        await first
    })

    it("two scheduled runs started in the same tick (period and continuation alarms) check a title once", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        storageLocal.store.set("settings", { updateIntervalMinutes: 5, autoPauseDays: 0 })
        await db.manga.put(makeManga({ id: "m-1" }))
        await db.sourceLinks.put(makeLink("m-1"))
        listMangaChaptersMock.mockResolvedValue([])

        await Promise.all([checkScheduledUpdates(), checkScheduledUpdates()])

        expect(listMangaChaptersMock, "the same title was fetched by two overlapping runs").toHaveBeenCalledTimes(1)
    })

    it("a manual Check now landing in the same tick as an alarm run does not start a second loop", async () => {
        const { checkScheduledUpdates, checkUpdates } = await import("./handlers")
        storageLocal.store.set("settings", { updateIntervalMinutes: 5, autoPauseDays: 0 })
        await db.manga.put(makeManga({ id: "m-1" }))
        await db.sourceLinks.put(makeLink("m-1"))
        listMangaChaptersMock.mockResolvedValue([])

        await Promise.all([checkScheduledUpdates(), checkUpdates()])

        expect(listMangaChaptersMock, "alarm run and manual run both fetched the title").toHaveBeenCalledTimes(1)
    })

    it("releases the guard when a scheduled run ends before it starts because checks are off", async () => {
        const { checkScheduledUpdates, checkUpdates } = await import("./handlers")
        await db.manga.put(makeManga({ id: "m-1" }))
        await db.sourceLinks.put(makeLink("m-1"))
        listMangaChaptersMock.mockResolvedValue([])
        storageLocal.store.set("settings", { updateIntervalMinutes: 0 })
        await checkScheduledUpdates()
        expect(listMangaChaptersMock).not.toHaveBeenCalled()

        await checkUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
    })

    it("abortLongRunningTasks stops the loop at the next title instead of finishing the library", async () => {
        const { checkUpdates, abortLongRunningTasks } = await import("./handlers")

        for (let i = 0; i < 4; i++) {
            const manga = makeManga({ id: `m-${i}` })
            await db.manga.put(manga)
            await db.sourceLinks.put(makeLink(manga.id))
        }

        // Abort as soon as the first title is being processed - the loop must break
        // before reaching the remaining three, never running the whole library.
        listMangaChaptersMock.mockImplementation(async () => {
            abortLongRunningTasks()
            return []
        })

        await checkUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
        const progress = storageLocal.store.get("updateProgress") as { running: boolean }
        expect(progress.running).toBe(false)
    })

    it("an aborted check does not publish its partial counts as the library-wide status", async () => {
        const { checkUpdates, abortLongRunningTasks } = await import("./handlers")

        for (let i = 0; i < 4; i++) {
            const manga = makeManga({ id: `m-${i}` })
            await db.manga.put(manga)
            await db.sourceLinks.put(makeLink(manga.id))
        }
        // A previous completed check's status must survive an abort untouched, rather
        // than being overwritten with a 1-of-4 partial run shown as freshly finished.
        await storageLocal.set({
            updateStatus: { checked: 4, updated: 0, failed: 0, checkedAt: 111, errors: [] }
        })

        listMangaChaptersMock.mockImplementation(async () => {
            abortLongRunningTasks()
            return []
        })
        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as { checked: number; checkedAt: number }
        expect(status.checked).toBe(4)
        expect(status.checkedAt).toBe(111)
        const progress = storageLocal.store.get("updateProgress") as { running: boolean }
        expect(progress.running).toBe(false)
    })
})

describe("checkUpdates source change during a check", () => {
    const chapter = (sourceId: string, n: number, host: string): ChapterRecord => ({
        id: `${sourceId}:chapter:${n}`,
        mangaId: "t-1",
        sourceId,
        title: `Chapter ${n}`,
        url: `https://${host}/t-1/chapter-${n}`,
        sortKey: n
    })

    it("keeps only the new source's chapters and its latest chapter after the old fetch returns", async () => {
        const { checkUpdates } = await import("./handlers")
        const oldChapters = [1, 2, 3].map(n => chapter("mangadex", n, "mangadex.org"))
        await db.manga.put(
            makeManga({
                id: "t-1",
                sourceUrl: oldChapters[2]!.url,
                latestChapterId: oldChapters[2]!.id,
                latestChapterNumber: 3
            })
        )
        await db.chapters.bulkPut(oldChapters)
        const oldLink: SourceLinkRecord = { ...makeLink("t-1"), sourceMangaId: "old" }
        await db.sourceLinks.put(oldLink)

        let answerOldFetch: (chapters: ChapterRecord[]) => void = () => {}
        listMangaChaptersMock.mockImplementation(() => new Promise(resolve => (answerOldFetch = resolve)))

        const run = checkUpdates()
        await vi.waitFor(() => expect(listMangaChaptersMock).toHaveBeenCalledTimes(1))

        // The user picks a new source for the title (Change source dialog, or fix-it "Find again").
        const newChapters = [1, 2, 3, 4, 5].map(n => chapter("kagane", n, "kagane.example"))
        await switchMangaSource({
            mangaId: "t-1",
            sourceId: "kagane",
            chapters: newChapters,
            mangaPatch: {
                sourceId: "kagane",
                sourceMangaId: "new",
                mangaUrl: "https://kagane.example/t-1",
                sourceUrl: newChapters[4]!.url,
                latestChapterId: newChapters[4]!.id,
                latestChapterNumber: 5
            },
            numberingUnreliable: false,
            sourceLink: { ...oldLink, sourceId: "kagane", sourceMangaId: "new", url: "https://kagane.example/t-1" }
        })

        // The old site answers late, with one chapter it gained in the meantime.
        changes.clear()
        answerOldFetch([...oldChapters, chapter("mangadex", 6, "mangadex.org")])
        await run

        const rows = await db.chapters.where("mangaId").equals("t-1").toArray()
        const title = await db.manga.get("t-1")
        expect.soft(title?.sourceUrl, "the title points back at the old site").toBe(newChapters[4]!.url)
        expect.soft(title?.latestChapterId, "latest chapter re-pointed at the old site").toBe(newChapters[4]!.id)
        expect(
            rows.filter(row => row.sourceId !== "kagane").map(row => row.id),
            "the old source's chapter rows came back after the source change"
        ).toEqual([])
        expect(title?.sourceId).toBe("kagane")
        const status = storageLocal.store.get("updateStatus") as { updated: number }
        expect(status.updated, "the old site's chapter 6 was counted as a new chapter").toBe(0)
        expect(changes.events(), "the late answer from the old site changed something").toEqual([])
    })
})

describe("updates:new-chapters handler", () => {
    it("returns chapters newer than lastReadChapterNumber, falling back to the last 3", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")

        const manga = makeManga({ id: "m-1", lastReadChapterNumber: 3 })
        await db.manga.put(manga)

        const chapters: ChapterRecord[] = [1, 2, 3, 4, 5].map(n => ({
            id: `ch-${n}`,
            mangaId: manga.id,
            sourceId: "mangadex",
            title: `Chapter ${n}`,
            url: `https://mangadex.org/chapter/${n}`,
            sortKey: n
        }))
        await db.chapters.bulkPut(chapters)

        const handler = updatesSourcesHandlers["updates:new-chapters"]
        if (!handler) throw new Error("handler missing")
        const result = (await handler({ type: "updates:new-chapters", mangaId: manga.id }, { sender: {} })) as Array<{
            sortKey: number
        }>

        expect(result.map(c => c.sortKey)).toEqual([4, 5])
    })

    it("excludes chapters in a non-preferred language from the new-chapters list", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")

        const manga = makeManga({ id: "m-lang", lastReadChapterNumber: 20 })
        await db.manga.put(manga)
        // Preferred language defaults to "en". A French chapter 21 sits between the read
        // position and the English chapter 22; only the English 22 is genuinely "new".
        const chapters: ChapterRecord[] = [
            {
                id: "en-20",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapter 20",
                url: "https://x/en-20",
                sortKey: 20,
                language: "en"
            },
            {
                id: "fr-21",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapitre 21",
                url: "https://x/fr-21",
                sortKey: 21,
                language: "fr"
            },
            {
                id: "en-22",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapter 22",
                url: "https://x/en-22",
                sortKey: 22,
                language: "en"
            }
        ]
        await db.chapters.bulkPut(chapters)

        const handler = updatesSourcesHandlers["updates:new-chapters"]
        if (!handler) throw new Error("handler missing")
        const result = (await handler({ type: "updates:new-chapters", mangaId: manga.id }, { sender: {} })) as Array<{
            sortKey: number
        }>

        expect(result.map(c => c.sortKey)).toEqual([22])
    })

    it("falls back to the last 3 chapters when none are newer than lastReadChapterNumber", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")

        const manga = makeManga({ id: "m-2", lastReadChapterNumber: 10 })
        await db.manga.put(manga)

        const chapters: ChapterRecord[] = [1, 2, 3, 4, 5].map(n => ({
            id: `ch2-${n}`,
            mangaId: manga.id,
            sourceId: "mangadex",
            title: `Chapter ${n}`,
            url: `https://mangadex.org/chapter/${n}`,
            sortKey: n
        }))
        await db.chapters.bulkPut(chapters)

        const handler = updatesSourcesHandlers["updates:new-chapters"]
        if (!handler) throw new Error("handler missing")
        const result = (await handler({ type: "updates:new-chapters", mangaId: manga.id }, { sender: {} })) as Array<{
            sortKey: number
        }>

        expect(result.map(c => c.sortKey)).toEqual([3, 4, 5])
    })

    // Regression test for the UNNUMBERED_SORT_KEY (Infinity) leak class, site 3
    // (permanent phantom updates): `sortKey > sinceKey` is always true for an
    // unnumbered chapter (Infinity > sinceKey), so it used to be reported as a "new"
    // chapter on every single update check, forever.
    it("never reports an unnumbered (Infinity sortKey) chapter as newer-than-lastRead, even though Infinity beats any real chapter number", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")

        const manga = makeManga({ id: "m-3", lastReadChapterNumber: 1 })
        await db.manga.put(manga)

        const chapters: ChapterRecord[] = [
            {
                id: "ch3-1",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapter 1",
                url: "https://mangadex.org/chapter/1",
                sortKey: 1
            },
            {
                id: "ch3-2",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapter 2",
                url: "https://mangadex.org/chapter/2",
                sortKey: 2
            },
            {
                id: "ch3-3",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Chapter 3",
                url: "https://mangadex.org/chapter/3",
                sortKey: 3
            },
            {
                id: "ch3-extra",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Extra",
                url: "https://mangadex.org/chapter/extra",
                sortKey: Number.POSITIVE_INFINITY
            }
        ]
        await db.chapters.bulkPut(chapters)

        const handler = updatesSourcesHandlers["updates:new-chapters"]
        if (!handler) throw new Error("handler missing")
        const result = (await handler({ type: "updates:new-chapters", mangaId: manga.id }, { sender: {} })) as Array<{
            id: string
        }>

        expect(result.map(c => c.id)).toEqual(["ch3-2", "ch3-3"])
    })
})

describe("checkExtensionUpdate", () => {
    it("clears a stale extensionUpdate value before fetching fresh data when forced", async () => {
        const { checkExtensionUpdate } = await import("./handlers")

        await storageLocal.set({
            extensionUpdate: {
                available: false,
                latestVersion: "0.1.0",
                releaseUrl: "https://example.com/old",
                checkedAt: 1
            }
        })

        // available now also requires the installable artifact for this build to be present
        // (Chrome: the -chrome.zip, attached at release). Include it so this stale-clear test
        // exercises the normal "newer + artifact present" path.
        vi.stubEnv("BROWSER", "chrome")
        const fetchMock = vi.fn(async () => ({
            ok: true,
            json: async () => ({
                tag_name: "v2.0.0",
                html_url: "https://github.com/Ryuu3rs/storyhoard-extension/releases/tag/v2.0.0",
                assets: [{ name: "storyhoard-2.0.0-chrome.zip", browser_download_url: "https://x/cr.zip" }]
            })
        }))
        vi.stubGlobal("fetch", fetchMock)

        await checkExtensionUpdate(true)

        expect(storageLocal.remove).toHaveBeenCalledWith("extensionUpdate")
        const stored = storageLocal.store.get("extensionUpdate") as { latestVersion: string; available: boolean }
        expect(stored.latestVersion).toBe("2.0.0")
        expect(stored.available).toBe(true)

        vi.unstubAllEnvs()
        vi.unstubAllGlobals()
    })
})

// Bug 8: the per-title db.sourceLinks.get(item.id) and writeProgress(item.title) sit
// OUTSIDE the per-title try, and checkUpdates' outer finally only reset the in-memory
// updateCheckRunning guard - not the PERSISTED updateProgress. A transient IndexedDB
// rejection there left updateProgress.running: true, blocking every future updates:check
// with alreadyRunning until the 15-minute stale timeout.
describe("checkUpdates mid-loop throw leaves persisted progress not-running (Bug 8)", () => {
    it("resets updateProgress.running to false when db.sourceLinks.get rejects mid-loop", async () => {
        const { checkUpdates } = await import("./handlers")

        const manga = makeManga({ id: "m-1" })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))

        vi.spyOn(db.sourceLinks, "get").mockRejectedValueOnce(new Error("idb exploded"))

        await expect(checkUpdates()).resolves.toBeUndefined()

        const progress = storageLocal.store.get("updateProgress") as { running: boolean }
        expect(progress.running).toBe(false)
    })
})

// Versions up to 0.35.3 stored this value when an update arrived and then checked nothing until the browser restarted.
describe("a value left by an older version that waited for its update", () => {
    beforeEach(async () => {
        storageLocal.store.set("extensionUpdatePending", true)
        await db.manga.put(makeManga({ id: "m-1", mangaUrl: "https://reader.example/title/a", genres: [] }))
        await db.sourceLinks.put(makeLink("m-1"))
        listMangaChaptersMock.mockResolvedValue([])
        resolveGenresForMock.mockResolvedValue(["Action"])
    })

    it("stops neither the scheduled check nor the one asked for", async () => {
        const { checkScheduledUpdates, updatesSourcesHandlers } = await import("./handlers")

        await checkScheduledUpdates()
        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)

        expect(await updatesSourcesHandlers["updates:check"]!({ type: "updates:check" }, { sender: {} })).toEqual({
            started: true
        })
        await vi.waitFor(() => expect(listMangaChaptersMock).toHaveBeenCalledTimes(2))
    })

    it("does not stop the pass that fills in genres", async () => {
        const { backfillMangaGenres } = await import("./handlers")
        await backfillMangaGenres()
        expect(resolveGenresForMock).toHaveBeenCalledTimes(1)
    })
})

describe("checkUpdates profile-source honesty", () => {
    it("does not count a tracking-only profile title as checked; it gets its own tally and no fetch", async () => {
        const { checkUpdates } = await import("./handlers")
        trackingOnlyIds.add("kagane")
        const tracked = makeManga({ id: "m-tracked", sourceId: "kagane" })
        const normal = makeManga({ id: "m-normal", sourceId: "mangadex" })
        await db.manga.bulkPut([tracked, normal])
        await db.sourceLinks.bulkPut([makeLink(tracked.id, "kagane"), makeLink(normal.id, "mangadex")])
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
        const status = storageLocal.store.get("updateStatus") as {
            checked: number
            failed: number
            trackingOnly: Record<string, number>
        }
        expect(status.checked).toBe(1)
        expect(status.failed).toBe(0)
        expect(status.trackingOnly).toEqual({ kagane: 1 })
        expect((storageLocal.store.get("updateProgress") as { done: number }).done).toBe(2)
    })

    it("records an empty chapter list from a profile source, whether or not the title had a chapter yet", async () => {
        const { checkUpdates } = await import("./handlers")
        profileIds.add("kagane")
        const had = makeManga({ id: "m-had", sourceId: "kagane", latestChapterId: "kagane:chapter:x:3" })
        const fresh = makeManga({ id: "m-fresh", sourceId: "kagane" })
        await db.manga.bulkPut([had, fresh])
        await db.sourceLinks.bulkPut([makeLink(had.id, "kagane"), makeLink(fresh.id, "kagane")])
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as {
            checked: number
            updated: number
            emptyLists: Record<string, number>
        }
        expect(status.emptyLists).toEqual({ kagane: 2 })
        expect(status.checked).toBe(0)
        expect(status.updated).toBe(0)
        expect((storageLocal.store.get("updateProgress") as { done: number }).done).toBe(2)
    })

    it("counts a list that stops below the title's latest chapter and keeps that latest", async () => {
        const { checkUpdates } = await import("./handlers")
        profileIds.add("kagane")
        const title = makeManga({
            id: "m-short",
            sourceId: "kagane",
            latestChapterId: "kagane:chapter:x:50",
            latestChapterNumber: 50
        })
        await db.manga.put(title)
        await db.sourceLinks.put(makeLink(title.id, "kagane"))
        listMangaChaptersMock.mockResolvedValue([
            {
                id: "kagane:chapter:x:20",
                mangaId: title.id,
                sourceId: "kagane",
                title: "Ch.20",
                url: "https://site.example/x/chapter-20",
                sortKey: 20
            }
        ])

        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as {
            updated: number
            shortLists: Record<string, number>
        }
        expect(status.shortLists).toEqual({ kagane: 1 })
        expect(status.updated).toBe(0)
        expect(await db.manga.get(title.id)).toMatchObject({
            latestChapterNumber: 50,
            latestChapterId: "kagane:chapter:x:50"
        })
    })

    it("leaves a bundled source as it was: no folding, a list can correct the latest down, no baseline", async () => {
        const { checkUpdates } = await import("./handlers")
        const title = makeManga({
            id: "m-bundled",
            sourceId: "mangadex",
            latestChapterId: "m-bundled:ext:ch-50",
            latestChapterNumber: 50
        })
        await db.manga.put(title)
        await db.sourceLinks.put(makeLink(title.id))
        const visit = {
            id: "m-bundled:ext:ch-50",
            mangaId: title.id,
            sourceId: "mangadex",
            title: "Chapter 50",
            url: "https://mangadex.org/chapter/50",
            sortKey: 50
        }
        await db.chapters.put(visit)
        const listed = { ...visit, id: "mangadex:chapter:x:20", title: "Ch.20", sortKey: 20 }
        listMangaChaptersMock.mockResolvedValue([listed])

        await checkUpdates()

        expect(await db.chapters.get(visit.id)).toBeDefined()
        expect(await db.manga.get(title.id)).toMatchObject({
            latestChapterNumber: 20,
            latestChapterId: listed.id
        })
        const status = storageLocal.store.get("updateStatus") as { shortLists: object }
        expect(status.shortLists).toEqual({})

        const unset = makeManga({ id: "m-unset", sourceId: "mangadex" })
        await db.manga.put(unset)
        await db.sourceLinks.put(makeLink(unset.id))
        listMangaChaptersMock.mockResolvedValue([
            { ...listed, id: "mangadex:chapter:y:3", mangaId: unset.id, sortKey: 3 }
        ])
        await db.manga.delete(title.id)
        await db.sourceLinks.delete(title.id)

        await checkUpdates()

        expect((storageLocal.store.get("updateStatus") as { updated: number }).updated).toBe(1)
    })

    it("does not flag an empty list from a bundled (non-profile) source", async () => {
        const { checkUpdates } = await import("./handlers")
        const had = makeManga({ id: "m-had", sourceId: "mangadex", latestChapterId: "x" })
        await db.manga.put(had)
        await db.sourceLinks.put(makeLink(had.id))
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as { checked: number; emptyLists: object }
        expect(status.emptyLists).toEqual({})
        expect(status.checked).toBe(1)
    })
})

describe("checkUpdates profile-source health", () => {
    let unregister: () => void = () => {}
    beforeAll(() => {
        unregister = registerFakeSites("lists-site")
    })
    afterAll(() => unregister())
    const health = () =>
        (storageLocal.store.get("profileHealth") ?? {}) as Record<string, { state: string; badRuns: number }>
    const seedSite = async () => {
        profileIds.add("lists-site")
        for (const id of ["m-1", "m-2"]) {
            await db.manga.put(makeManga({ id, sourceId: "lists-site" }))
            await db.sourceLinks.put(makeLink(id, "lists-site"))
        }
    }

    it("one run of empty lists is not enough to call a site degraded", async () => {
        const { checkUpdates } = await import("./handlers")
        await seedSite()
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        expect(health()["lists-site"]).toMatchObject({ state: "healthy", badRuns: 1 })
    })

    it("two runs of empty lists in a row mark it degraded", async () => {
        const { checkUpdates } = await import("./handlers")
        await seedSite()
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()
        await checkUpdates()

        expect(health()["lists-site"]).toMatchObject({ state: "degraded", badRuns: 2 })
        expect(rollBackHealedRecipeMock).not.toHaveBeenCalled()
    })

    it("keeps a bundled source out of it", async () => {
        const { checkUpdates } = await import("./handlers")
        await db.manga.put(makeManga({ id: "m-b" }))
        await db.sourceLinks.put(makeLink("m-b"))
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()
        await checkUpdates()

        expect(health()).toEqual({})
    })

    it("undoes a heal that goes bad within three runs", async () => {
        const { checkUpdates } = await import("./handlers")
        await seedSite()
        storageLocal.store.set("profileHealth", {
            "lists-site": {
                state: "healthy",
                badRuns: 0,
                lastRunAt: 1,
                heal: { at: 1, ok: true },
                healedAt: 1,
                runsSinceHeal: 0
            }
        })
        listMangaChaptersMock.mockResolvedValue([])
        rollBackHealedRecipeMock.mockResolvedValue(true)

        await checkUpdates()
        await checkUpdates()

        expect(rollBackHealedRecipeMock).toHaveBeenCalledWith("lists-site")
        expect(health()["lists-site"]).toMatchObject({ state: "degraded", heal: { ok: true, rolledBack: true } })
        expect(health()["lists-site"]).not.toHaveProperty("runsSinceHeal")
    })
})

describe("checkUpdates scheduled tab-render sources", () => {
    const chapterRow = (n: number): ChapterRecord => ({
        id: `kagane:chapter:abc:${n}`,
        mangaId: "m-tab",
        sourceId: "kagane",
        title: `Ch.${n}`,
        url: `https://kagane.org/series/abc/chapter-${n}`,
        sortKey: n
    })

    async function trackedTabTitle(): Promise<void> {
        profileIds.add("kagane")
        tabListIds.add("kagane")
        const title = makeManga({
            id: "m-tab",
            sourceId: "kagane",
            latestChapterId: "kagane:chapter:abc:3",
            latestChapterNumber: 3
        })
        await db.manga.put(title)
        await db.sourceLinks.put(makeLink(title.id, "kagane"))
    }

    it("renders the page in a tab when the plain fetch comes back empty, and counts a new chapter", async () => {
        const { checkUpdates } = await import("./handlers")
        await trackedTabTitle()
        listMangaChaptersMock.mockResolvedValue([])
        listChaptersViaRenderedTabMock.mockResolvedValue([chapterRow(3), chapterRow(4)])

        await checkUpdates()

        expect(listChaptersViaRenderedTabMock).toHaveBeenCalledTimes(1)
        expect(listChaptersViaRenderedTabMock.mock.calls[0]?.[2]).toBe("abc")
        const status = storageLocal.store.get("updateStatus") as { checked: number; updated: number }
        expect(status.updated).toBe(1)
        expect(status.checked).toBe(1)
        expect((await db.manga.get("m-tab"))?.latestChapterNumber).toBe(4)
    })

    it("leaves a title that waits for its render out of what is done, without calling it a failure or an empty list", async () => {
        const { checkUpdates } = await import("./handlers")
        await trackedTabTitle()
        listMangaChaptersMock.mockResolvedValue([])
        listChaptersViaRenderedTabMock.mockResolvedValue(undefined)

        await checkUpdates()

        expect(listChaptersViaRenderedTabMock).toHaveBeenCalledTimes(1)
        const status = storageLocal.store.get("updateStatus") as {
            checked: number
            failed: number
            updated: number
            emptyLists: object
        }
        expect(status).toMatchObject({ checked: 0, failed: 0, updated: 0, emptyLists: {} })
        expect(storageLocal.store.get("updateProgress")).toMatchObject({ done: 0, total: 1 })
        expect((await db.manga.get("m-tab"))?.latestChapterNumber).toBe(3)
    })

    it("does not render when the plain fetch already lists chapters", async () => {
        const { checkUpdates } = await import("./handlers")
        await trackedTabTitle()
        listMangaChaptersMock.mockResolvedValue([chapterRow(3)])

        await checkUpdates()

        expect(listChaptersViaRenderedTabMock).not.toHaveBeenCalled()
    })

    it("reports a render that lists nothing as an empty list, like any profile source", async () => {
        const { checkUpdates } = await import("./handlers")
        await trackedTabTitle()
        listMangaChaptersMock.mockResolvedValue([])
        listChaptersViaRenderedTabMock.mockResolvedValue([])

        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as { emptyLists: Record<string, number> }
        expect(status.emptyLists).toEqual({ kagane: 1 })
    })

    it("never renders for a profile source that is not on the tab list source", async () => {
        const { checkUpdates } = await import("./handlers")
        profileIds.add("kagane")
        const title = makeManga({ id: "m-fetch", sourceId: "kagane", latestChapterId: "kagane:chapter:abc:3" })
        await db.manga.put(title)
        await db.sourceLinks.put(makeLink(title.id, "kagane"))
        listMangaChaptersMock.mockResolvedValue([])

        await checkUpdates()

        expect(listChaptersViaRenderedTabMock).not.toHaveBeenCalled()
    })

    it("leaves an on-visit (tracking-only) source alone in the background: no fetch and no render", async () => {
        const { checkUpdates } = await import("./handlers")
        profileIds.add("kagane")
        trackingOnlyIds.add("kagane")
        const title = makeManga({ id: "m-visit", sourceId: "kagane" })
        await db.manga.put(title)
        await db.sourceLinks.put(makeLink(title.id, "kagane"))

        await checkUpdates()

        expect(listMangaChaptersMock).not.toHaveBeenCalled()
        expect(listChaptersViaRenderedTabMock).not.toHaveBeenCalled()
        const status = storageLocal.store.get("updateStatus") as { trackingOnly: Record<string, number> }
        expect(status.trackingOnly).toEqual({ kagane: 1 })
    })
})

describe("checkExtensionUpdate signed-artifact gate", () => {
    function stubRelease(assets: Array<{ name: string; browser_download_url: string }>) {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => ({
                ok: true,
                json: async () => ({
                    tag_name: "v2.0.0",
                    html_url: "https://github.com/x/releases/v2.0.0",
                    assets
                })
            }))
        )
    }

    afterEach(() => {
        vi.unstubAllEnvs()
        vi.unstubAllGlobals()
    })

    function stubAmo(answer: unknown, ok = true) {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => ({ ok, status: ok ? 200 : 503, json: async () => answer }))
        )
    }

    it("Firefox: asks AMO, never GitHub, and stores the public version with the listing link", async () => {
        const { checkExtensionUpdate } = await import("./handlers")
        vi.stubEnv("BROWSER", "firefox")
        stubAmo({ current_version: { version: "2.0.0", reviewed: "2026-11-26T15:23:32Z" } })

        await checkExtensionUpdate(true)

        const calls = vi.mocked(fetch).mock.calls.map(call => String(call[0]))
        expect(calls).toHaveLength(1)
        expect(calls[0]).toMatch(/^https:\/\/addons\.mozilla\.org\/api\/v5\/addons\/addon\//)
        expect(calls.some(url => url.includes("github"))).toBe(false)
        const u = storageLocal.store.get("extensionUpdate") as Record<string, unknown>
        expect(u).toMatchObject({
            store: "amo",
            available: true,
            latestVersion: "2.0.0",
            publishedAt: Date.parse("2026-11-26T15:23:32Z"),
            releaseUrl: "https://addons.mozilla.org/firefox/addon/storyhoard/"
        })
        expect(u).not.toHaveProperty("downloadUrl")
    })

    it("Firefox for Android: links the Android listing", async () => {
        const { checkExtensionUpdate } = await import("./handlers")
        vi.stubEnv("BROWSER", "firefox")
        const runtime = (globalThis as unknown as { browser: { runtime: Record<string, unknown> } }).browser.runtime
        runtime.getPlatformInfo = async () => ({ os: "android" })
        stubAmo({ current_version: { version: "2.0.0", reviewed: "2026-11-26T15:23:32Z" } })

        await checkExtensionUpdate(true)

        expect((storageLocal.store.get("extensionUpdate") as { releaseUrl: string }).releaseUrl).toBe(
            "https://addons.mozilla.org/android/addon/storyhoard/"
        )
    })

    it("Firefox: the same version on AMO is not an update", async () => {
        const { checkExtensionUpdate } = await import("./handlers")
        vi.stubEnv("BROWSER", "firefox")
        const installed = browser.runtime.getManifest().version
        stubAmo({ current_version: { version: installed, reviewed: "2026-11-26T15:23:32Z" } })

        await checkExtensionUpdate(true)

        expect((storageLocal.store.get("extensionUpdate") as { available: boolean }).available).toBe(false)
    })

    it("Firefox: a broken or failed AMO answer stores nothing and backs off", async () => {
        const { checkExtensionUpdate } = await import("./handlers")
        vi.stubEnv("BROWSER", "firefox")
        stubAmo({ current_version: { version: "<script>", reviewed: "nope" } })
        await checkExtensionUpdate(true)
        expect(storageLocal.store.get("extensionUpdate")).toBeUndefined()
        expect(typeof storageLocal.store.get("extensionUpdateFailedAt")).toBe("number")

        storageLocal.store.delete("extensionUpdateFailedAt")
        stubAmo({}, false)
        await checkExtensionUpdate(true)
        expect(storageLocal.store.get("extensionUpdate")).toBeUndefined()
        expect(typeof storageLocal.store.get("extensionUpdateFailedAt")).toBe("number")
    })

    it("Firefox: the download handler stays off (AMO is the only install path)", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")
        vi.stubEnv("BROWSER", "firefox")
        await storageLocal.set({
            extensionUpdate: { available: true, downloadUrl: "https://github.com/x/ff.xpi", downloadName: "ff.xpi" }
        })
        const handler = updatesSourcesHandlers["extension-update:download"]
        if (!handler) throw new Error("handler missing")
        const result = await handler({ type: "extension-update:download" }, { sender: {} })
        expect(result).toEqual({ started: false, filename: "" })
    })

    it("Chrome Web Store install: never asks GitHub (the store's update_url updates it)", async () => {
        const { checkExtensionUpdate } = await import("./handlers")
        vi.stubEnv("BROWSER", "chrome")
        stubRelease([{ name: "storyhoard-2.0.0-chrome.zip", browser_download_url: "https://x/cr.zip" }])
        const getManifest = vi
            .spyOn((globalThis as unknown as { browser: typeof browser }).browser.runtime, "getManifest")
            .mockReturnValue({
                version: "1.0.0",
                update_url: "https://clients2.google.com/service/update2/crx"
            } as never)

        await checkExtensionUpdate(true)

        expect(fetch).not.toHaveBeenCalled()
        expect(storageLocal.store.get("extensionUpdate")).toBeUndefined()
        getManifest.mockRestore()
    })

    it("Chrome: surfaces the update from the -chrome.zip at release time (no signing gate)", async () => {
        const { checkExtensionUpdate } = await import("./handlers")
        vi.stubEnv("BROWSER", "chrome")
        stubRelease([{ name: "storyhoard-2.0.0-chrome.zip", browser_download_url: "https://x/cr.zip" }])

        await checkExtensionUpdate(true)

        const u = storageLocal.store.get("extensionUpdate") as { available: boolean; downloadUrl: string }
        expect(u.available).toBe(true)
        expect(u.downloadUrl).toBe("https://x/cr.zip")
    })
})
describe("checkExtensionUpdate failure backoff", () => {
    afterEach(() => {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
    })

    async function checkThatNeverHearsBack(): Promise<{ timeoutMs: number[]; url: string }> {
        const { checkExtensionUpdate } = await import("./handlers")
        const controller = new AbortController()
        const timeoutMs: number[] = []
        const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
            timeoutMs.push(ms)
            return controller.signal
        })
        const fetchMock = vi.fn(
            (_url: string, init?: RequestInit) =>
                new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")))
                })
        )
        vi.stubGlobal("fetch", fetchMock)

        const check = checkExtensionUpdate(true)
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
        controller.abort()
        await check
        timeout.mockRestore()

        expect(typeof storageLocal.store.get("extensionUpdateFailedAt")).toBe("number")
        return { timeoutMs, url: String(fetchMock.mock.calls[0]?.[0]) }
    }

    it("Firefox: gives up on an AMO answer that never comes and backs off", async () => {
        vi.stubEnv("BROWSER", "firefox")
        const { timeoutMs, url } = await checkThatNeverHearsBack()
        expect(url).toMatch(/^https:\/\/addons\.mozilla\.org\/api\/v5\//)
        expect(timeoutMs).toEqual([15_000])
    })

    it("gives up on a GitHub answer that never comes and backs off", async () => {
        vi.stubEnv("BROWSER", "chrome")
        const { timeoutMs, url } = await checkThatNeverHearsBack()
        expect(url).toContain("github")
        expect(timeoutMs).toEqual([15_000])
    })

    it("does not ask GitHub again on the next unforced check after a rate-limited answer", async () => {
        const { checkExtensionUpdate } = await import("./handlers")
        const fetchMock = vi.fn(async () => ({
            ok: false,
            status: 403,
            json: async () => ({})
        }))
        vi.stubGlobal("fetch", fetchMock)

        await checkExtensionUpdate()
        await checkExtensionUpdate()

        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("does not ask GitHub again on the next unforced check after a network error", async () => {
        const { checkExtensionUpdate } = await import("./handlers")
        const fetchMock = vi.fn(async () => {
            throw new TypeError("Failed to fetch")
        })
        vi.stubGlobal("fetch", fetchMock)

        await checkExtensionUpdate()
        await checkExtensionUpdate()

        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("tries again once the failure backoff has passed, and a forced check always asks", async () => {
        const { checkExtensionUpdate } = await import("./handlers")
        let now = 1_000_000_000_000
        vi.spyOn(Date, "now").mockImplementation(() => now)
        const fetchMock = vi.fn(async () => ({
            ok: false,
            status: 503,
            json: async () => ({})
        }))
        vi.stubGlobal("fetch", fetchMock)

        await checkExtensionUpdate()
        await checkExtensionUpdate(true)
        expect(fetchMock).toHaveBeenCalledTimes(2)

        now += 61 * 60 * 1000
        await checkExtensionUpdate()
        expect(fetchMock).toHaveBeenCalledTimes(3)
    })
})

describe("extension-update:download host and availability gate", () => {
    let download: ReturnType<typeof vi.fn>

    beforeEach(() => {
        download = vi.fn(async () => 1)
        // @ts-expect-error -- test-only global shim
        globalThis.browser.downloads = { download }
    })

    async function runDownload(stored: Record<string, unknown>) {
        const { updatesSourcesHandlers } = await import("./handlers")
        await storageLocal.set({ extensionUpdate: stored })
        const handler = updatesSourcesHandlers["extension-update:download"]
        if (!handler) throw new Error("handler missing")
        return (await handler({ type: "extension-update:download" }, { sender: {} })) as {
            started: boolean
            filename: string
        }
    }

    const release =
        "https://github.com/Ryuu3rs/storyhoard-extension/releases/download/v2.0.0/storyhoard-2.0.0-chrome.zip"

    it("downloads a GitHub release asset when an update is available", async () => {
        const result = await runDownload({
            available: true,
            downloadUrl: release,
            downloadName: "storyhoard-2.0.0-chrome.zip"
        })
        expect(result).toEqual({
            started: true,
            filename: "storyhoard-2.0.0-chrome.zip"
        })
        expect(download).toHaveBeenCalledWith({
            url: release,
            filename: "storyhoard-2.0.0-chrome.zip"
        })
    })

    it("refuses when no update is available", async () => {
        const result = await runDownload({
            available: false,
            downloadUrl: release,
            downloadName: "x.zip"
        })
        expect(result.started).toBe(false)
        expect(download).not.toHaveBeenCalled()
    })

    it("refuses on Firefox, which AMO updates", async () => {
        vi.stubEnv("BROWSER", "firefox")
        try {
            const result = await runDownload({ available: true, downloadUrl: release, downloadName: "x.zip" })
            expect(result.started).toBe(false)
            expect(download).not.toHaveBeenCalled()
        } finally {
            vi.unstubAllEnvs()
        }
    })
    it("refuses a download URL that is not https on a GitHub release host", async () => {
        for (const url of [
            "https://evil.example/storyhoard.zip",
            "http://github.com/x/releases/download/v1/a.zip",
            "https://github.com.evil.example/a.zip",
            "https://user@evil.example/github.com/a.zip",
            "javascript:alert(1)"
        ]) {
            const result = await runDownload({
                available: true,
                downloadUrl: url,
                downloadName: "a.zip"
            })
            expect(result.started).toBe(false)
        }
        expect(download).not.toHaveBeenCalled()
    })

    it("strips any path from the stored filename", async () => {
        const result = await runDownload({
            available: true,
            downloadUrl: release,
            downloadName: "../../evil/..\\storyhoard.zip"
        })
        expect(result.filename).toBe("storyhoard.zip")
        expect(download).toHaveBeenCalledWith({
            url: release,
            filename: "storyhoard.zip"
        })
    })
})

describe("checkUpdates transient short list", () => {
    const chapterRow = (mangaId: string, n: number): ChapterRecord => ({
        id: `mangadex:ch${n}`,
        mangaId,
        sourceId: "mangadex",
        title: `Chapter ${n}`,
        url: `https://mangadex.org/chapter/${n}`,
        sortKey: n
    })

    it("does not count a chapter as new again after the list briefly came back one short", async () => {
        const { checkUpdates } = await import("./handlers")
        const manga = makeManga({
            id: "m-short",
            latestChapterId: "mangadex:ch10",
            latestChapterNumber: 10
        })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))

        listMangaChaptersMock.mockResolvedValueOnce([chapterRow(manga.id, 9)])
        await checkUpdates()
        listMangaChaptersMock.mockResolvedValueOnce([chapterRow(manga.id, 9), chapterRow(manga.id, 10)])
        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as {
            updated: number
        }
        expect(status.updated).toBe(0)
        expect(changes.of("manga")?.fields ?? []).not.toContain("latestChapterAt")
        const stored = await db.manga.get(manga.id)
        expect(stored?.latestChapterNumber).toBe(10)
        expect(stored?.latestChapterAt).toBeUndefined()
    })

    it("still counts a chapter past the one it had before the short list", async () => {
        const { checkUpdates } = await import("./handlers")
        const manga = makeManga({
            id: "m-short2",
            latestChapterId: "mangadex:ch10",
            latestChapterNumber: 10
        })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))

        listMangaChaptersMock.mockResolvedValueOnce([chapterRow(manga.id, 9)])
        await checkUpdates()
        listMangaChaptersMock.mockResolvedValueOnce([chapterRow(manga.id, 10), chapterRow(manga.id, 11)])
        await checkUpdates()

        const status = storageLocal.store.get("updateStatus") as {
            updated: number
        }
        expect(status.updated).toBe(1)
    })
})

describe("checkUpdates bot-blocked source is asked once per run", () => {
    it("skips the rest of a source's titles after its first 403 and counts them as skipped", async () => {
        const { checkUpdates } = await import("./handlers")
        const ids = ["m-b1", "m-b2", "m-b3"]
        await db.manga.bulkPut(ids.map(id => makeManga({ id, sourceId: "kagane" })))
        await db.sourceLinks.bulkPut(ids.map(id => makeLink(id, "kagane")))
        listMangaChaptersMock.mockRejectedValue(new SourceRequestError("Request failed with status 403", 403))

        await checkUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
        const status = storageLocal.store.get("updateStatus") as {
            failed: number
            skippedSources: Record<string, number>
            causesBySource: Record<string, Record<string, number>>
        }
        expect(status.failed).toBe(0)
        expect(status.skippedSources).toEqual({ kagane: 3 })
        expect(status.causesBySource).toEqual({ kagane: { "http-403": 3 } })
        expect((storageLocal.store.get("updateProgress") as { done: number }).done).toBe(3)
    })
})
describe("scheduled update check", () => {
    const seed = async (id: string, host: string, extra: Partial<LibraryManga> = {}, sourceId = "mangadex") => {
        await db.manga.put(makeManga({ id, sourceId, ...extra }))
        await db.sourceLinks.put({
            ...makeLink(id, sourceId),
            url: `https://${host}/title/${id}`
        })
    }
    const setInterval = (minutes: number) =>
        storageLocal.store.set("settings", {
            updateIntervalMinutes: minutes,
            autoPauseDays: 0
        })
    const lastCheckedMap = () => storageLocal.store.get("updateLastChecked") as Record<string, number> | undefined
    const backoffMap = () =>
        storageLocal.store.get("updateHostBackoff") as Record<string, { until: number }> | undefined

    beforeEach(() => {
        fakeClock.active = true
        fakeClock.now = Date.parse("2026-01-01T12:00:00Z")
        vi.spyOn(Date, "now").mockImplementation(() => fakeClock.now)
        listMangaChaptersMock.mockResolvedValue([])
    })
    afterEach(() => {
        fakeClock.active = false
    })

    const run = (fn: () => Promise<unknown>) => fn()

    it("checks only due titles, oldest first, and stamps them", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        await seed("fresh", "a.test")
        await seed("stale", "b.test")
        await seed("never", "c.test")
        const now = Date.now()
        storageLocal.store.set("updateLastChecked", {
            fresh: now - 60_000,
            stale: now - 30 * 60_000
        })

        await run(checkScheduledUpdates)

        expect(listMangaChaptersMock.mock.calls.map(call => call[0].id)).toEqual(["never", "stale"])
        expect(lastCheckedMap()?.["never"]).toBeGreaterThanOrEqual(now)
        expect(lastCheckedMap()?.["fresh"]).toBe(now - 60_000)
    })

    it("adds no fixed pause between titles of different sources", async () => {
        const { checkScheduledUpdates, checkUpdates } = await import("./handlers")
        const unregister = registerFakeSites("pace-one", "pace-two")
        try {
            setInterval(5)
            await seed("one", "a.test", {}, "pace-one")
            await seed("two", "b.test", {}, "pace-two")

            fakeClock.waits = []
            await run(checkScheduledUpdates)
            expect(listMangaChaptersMock).toHaveBeenCalledTimes(2)
            expect(fakeClock.waits).toEqual([])

            fakeClock.waits = []
            fakeClock.now += 1_000
            await run(checkUpdates)
            expect(listMangaChaptersMock).toHaveBeenCalledTimes(4)
            expect(fakeClock.waits).toEqual([])
        } finally {
            unregister()
        }
    })

    it("leaves a pause between two titles of one source saved under different hosts", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        await seed("one", "a.test")
        await seed("two", "www.a.test")
        await seed("three", "m.a.test")
        const asked: { from: number; to: number }[] = []
        listMangaChaptersMock.mockImplementation(async () => {
            const from = fakeClock.now
            fakeClock.now += 1_000
            asked.push({ from, to: fakeClock.now })
            return []
        })

        await run(checkScheduledUpdates)

        expect(asked).toHaveLength(3)
        for (let i = 1; i < asked.length; i++) {
            expect(asked[i]!.from - asked[i - 1]!.to).toBeGreaterThanOrEqual(400)
        }
    })

    it("has a refused host's backoff stored before the next title is asked", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(60)
        const unregister = registerFakeSites("next-site")
        await seed("a-refused", "a.test")
        await seed("b-next", "b.test", {}, "next-site")
        let backoffAtNext: unknown
        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
            if (item.id === "a-refused") throw new SourceRequestError("Request failed with status 429", 429)
            backoffAtNext = structuredClone(backoffMap())
            return []
        })

        await run(checkScheduledUpdates)
        unregister()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(2)
        expect(backoffAtNext).toHaveProperty(["a.test"])
    })

    describe("titles whose list only a rendered tab shows, on Firefox for Android", () => {
        const listed = (id: string) => [
            {
                id: `mangadex:chapter:${id}:1`,
                mangaId: id,
                sourceId: "mangadex",
                sourceChapterId: "1",
                title: "Chapter 1",
                url: "https://a.test/chapter/1",
                sortKey: 1
            }
        ]
        const runOn = (os: string) => {
            const { runtime } = (globalThis as unknown as { browser: { runtime: Record<string, unknown> } }).browser
            runtime.getPlatformInfo = async () => ({ os })
        }
        const status = () =>
            storageLocal.store.get("updateStatus") as {
                checked: number
                failed: number
                trackingOnly: Record<string, number>
                emptyLists: Record<string, number>
                listTitles: { mangaId: string; sourceId: string; kind: string }[]
                needsVerify: { origin: string; sourceId: string }[]
            }
        beforeEach(() => {
            setInterval(5)
            tabListIds.add("mangadex")
            profileIds.add("mangadex")
            listChaptersViaRenderedTabMock.mockImplementation(async (item: LibraryManga) => listed(item.id))
        })

        it("opens no tab, does not count the title as checked and says it updates on a visit", async () => {
            const { checkScheduledUpdates } = await import("./handlers")
            runOn("android")
            await seed("one", "a.test")

            await run(checkScheduledUpdates)

            expect(listChaptersViaRenderedTabMock).not.toHaveBeenCalled()
            expect(status()).toMatchObject({ checked: 0, failed: 0, trackingOnly: { mangadex: 1 } })
            expect(status().emptyLists).toEqual({})
            expect(status().listTitles).toEqual([{ mangaId: "one", sourceId: "mangadex", kind: "visit" }])
        })

        describe.each(["win", "android"])("when the site asks for a browser check (%s)", os => {
            const challenge = () => new SourceChallengeError("https://a.test", 403)
            beforeEach(async () => {
                const { checkScheduledUpdates } = await import("./handlers")
                runOn(os)
                for (const id of ["one", "two", "three"]) await seed(id, "a.test")
                listMangaChaptersMock.mockRejectedValue(challenge())
                listChaptersViaRenderedTabMock.mockRejectedValue(challenge())
                await run(checkScheduledUpdates)
            })

            it("asks it once in a run, in a tab on desktop only", () => {
                expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
                expect(listChaptersViaRenderedTabMock).toHaveBeenCalledTimes(os === "android" ? 0 : 1)
            })

            it("backs it off", () => {
                expect(backoffMap() ?? {}).toHaveProperty(["a.test"])
            })

            it("offers the reader the check, and says nothing about visits", () => {
                expect(status().needsVerify).toMatchObject([{ origin: "https://a.test", sourceId: "mangadex" }])
                expect(status()).toMatchObject({ checked: 0, failed: 0, listTitles: [] })
                expect(status().trackingOnly).toEqual({})
            })
        })

        it("offers the check too when the source only reported the challenge and gave an empty list", async () => {
            const { checkScheduledUpdates } = await import("./handlers")
            runOn("android")
            await seed("one", "a.test")
            listMangaChaptersMock.mockImplementation(async (_item, _link, _language, check) => {
                check.onChallenge(new SourceChallengeError("https://a.test", 403))
                return []
            })

            await run(checkScheduledUpdates)

            expect(listChaptersViaRenderedTabMock).not.toHaveBeenCalled()
            expect(status().needsVerify).toHaveLength(1)
            expect(status().listTitles).toEqual([])
        })

        it("replaces what an earlier check found about the list", async () => {
            const { checkUpdates, checkScheduledUpdates } = await import("./handlers")
            runOn("android")
            await seed("one", "a.test")
            listChaptersViaRenderedTabMock.mockResolvedValue([])
            await run(checkUpdates)
            expect(status().emptyLists).toEqual({ mangadex: 1 })

            fakeClock.now += 60 * 60_000
            await run(checkScheduledUpdates)

            expect(status().listTitles.map(row => row.kind)).toEqual(["visit"])
            expect(status().emptyLists).toEqual({})
        })

        it("keeps every title that updates on a visit, and the lists that stop short beside them", async () => {
            const { checkScheduledUpdates } = await import("./handlers")
            runOn("android")
            await seed("last", "b.test")
            const visits = Array.from({ length: 250 }, (_, i) => ({
                mangaId: `v-${i}`,
                sourceId: "mangadex",
                kind: "visit"
            }))
            const short = Array.from({ length: 201 }, (_, i) => ({
                mangaId: `s-${i}`,
                sourceId: "mangadex",
                kind: "short"
            }))
            for (const { mangaId } of [...visits, ...short]) await seed(mangaId, "a.test")
            const now = Date.now()
            storageLocal.store.set(
                "updateLastChecked",
                Object.fromEntries([...visits, ...short].map(({ mangaId }) => [mangaId, now]))
            )
            storageLocal.store.set("updateStatus", {
                checked: 0,
                updated: 0,
                failed: 0,
                checkedAt: 1,
                listTitles: [...visits, ...short]
            })

            await run(checkScheduledUpdates)

            const kinds = status().listTitles.map(row => row.kind)
            expect(kinds.filter(kind => kind === "visit")).toHaveLength(251)
            expect(kinds.filter(kind => kind === "short")).toHaveLength(200)
            expect(status().trackingOnly).toEqual({ mangadex: 251 })
        })

        it("still checks a title of such a site whose plain list works", async () => {
            const { checkScheduledUpdates } = await import("./handlers")
            runOn("android")
            await seed("plain", "a.test")
            listMangaChaptersMock.mockResolvedValue(listed("plain"))

            await run(checkScheduledUpdates)

            expect(status()).toMatchObject({ checked: 1, listTitles: [] })
            expect(status().trackingOnly).toEqual({})
            expect((await db.manga.get("plain"))?.latestChapterNumber).toBe(1)
        })

        it("lets the title wait its turn, so the others are not starved", async () => {
            const { checkScheduledUpdates } = await import("./handlers")
            runOn("android")
            await seed("a-visit", "a.test")
            await run(checkScheduledUpdates)
            listMangaChaptersMock.mockClear()
            fakeClock.now += 60_000
            await seed("b-new", "b.test")

            await run(checkScheduledUpdates)

            expect(listMangaChaptersMock.mock.calls.map(call => call[0].id)).toEqual(["b-new"])
        })

        const challenge = () => new SourceChallengeError("https://a.test", 403)
        const limit = () => new SourceRequestError("Request failed with status 429", 429)

        it.each([
            ["win", "a browser check", challenge],
            ["android", "a browser check", challenge],
            ["win", "a rate limit", limit],
            ["android", "a rate limit", limit]
        ])("pauses a site that answered since as if it were the first time (%s, %s)", async (os, _what, refusal) => {
            const { checkScheduledUpdates } = await import("./handlers")
            runOn(os)
            await seed("one", "a.test")
            const refuse = async () => {
                listMangaChaptersMock.mockRejectedValue(refusal())
                listChaptersViaRenderedTabMock.mockRejectedValue(challenge())
                await run(checkScheduledUpdates)
                return Math.round((backoffMap()!["a.test"]!.until - fakeClock.now) / 60_000)
            }
            const first = await refuse()
            fakeClock.now += 31 * 60_000
            expect(await refuse()).toBeGreaterThan(first)

            fakeClock.now += 3 * 60 * 60_000
            listMangaChaptersMock.mockResolvedValue([])
            listChaptersViaRenderedTabMock.mockImplementation(async (item: LibraryManga) => listed(item.id))
            await run(checkScheduledUpdates)
            expect(backoffMap() ?? {}).not.toHaveProperty(["a.test"])

            fakeClock.now += 60 * 60_000
            expect(await refuse()).toBe(first)
        })

        it("asks the same titles as on desktop over days of answers, refusals and retries", async () => {
            const { checkUpdates, checkScheduledUpdates } = await import("./handlers")
            const { groupUpdateProblems, retryTitleIds } = await import("../sources/fix-it-groups")
            const simulate = async (os: string) => {
                await Promise.all([db.manga.clear(), db.sourceLinks.clear()])
                storageLocal.store.clear()
                setInterval(5)
                fakeClock.now = Date.parse("2026-01-01T12:00:00Z")
                runOn(os)
                for (let i = 0; i < 6; i++) await seed(`t${i}`, i < 4 ? "a.test" : "b.test")
                let seedNo = 7
                const random = () => (seedNo = (seedNo * 16807) % 2147483647) / 2147483647
                const asked: string[] = []
                const miscounted: string[] = []
                let mode = "empty"
                listChaptersViaRenderedTabMock.mockImplementation(async (item: LibraryManga) => {
                    if (mode === "challenge") throw challenge()
                    return listed(item.id)
                })
                listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
                    asked.push(item.id)
                    if (mode === "challenge") throw challenge()
                    if (mode === "limit") throw limit()
                    return []
                })
                for (let step = 0; step < 150; step++) {
                    mode = ["empty", "empty", "empty", "empty", "challenge", "limit"][Math.floor(random() * 6)]!
                    asked.push(`|${mode}`)
                    const stored = status() as ReturnType<typeof status> | undefined
                    const ids = stored ? retryTitleIds(stored as never, groupUpdateProblems(stored as never)) : []
                    if (random() < 0.8 || ids.length === 0) await run(checkScheduledUpdates)
                    else await run(() => checkUpdates(undefined, ids))
                    const rows = status()?.listTitles?.filter(row => row.kind === "visit").length ?? 0
                    const counted = status()?.trackingOnly?.["mangadex"] ?? 0
                    if (rows !== counted) miscounted.push(`${step}: ${rows} rows, ${counted} counted`)
                    fakeClock.now += Math.floor(random() * 400) * 60_000
                }
                return { asked, miscounted, titles: asked.filter(entry => !entry.startsWith("|")).length }
            }

            const desktop = await simulate("win")
            const android = await simulate("android")

            expect(desktop.titles).toBeGreaterThan(40)
            expect(android).toEqual(desktop)
            expect(android.miscounted).toEqual([])
        })

        it("still says so after a check the reader started left the title out, its tab opened a short while ago", async () => {
            const { checkUpdates, checkScheduledUpdates } = await import("./handlers")
            runOn("android")
            await seed("one", "a.test")
            await run(checkScheduledUpdates)
            listChaptersViaRenderedTabMock.mockResolvedValue(undefined)

            await run(checkUpdates)

            expect(status()).toMatchObject({ checked: 0, trackingOnly: { mangadex: 1 } })
            expect(status().listTitles).toEqual([{ mangaId: "one", sourceId: "mangadex", kind: "visit" }])
        })

        it("reads the list in a tab when the reader starts the check", async () => {
            const { checkUpdates } = await import("./handlers")
            runOn("android")
            await seed("one", "a.test")

            await run(checkUpdates)

            expect(listChaptersViaRenderedTabMock).toHaveBeenCalledOnce()
            expect(status()).toMatchObject({ checked: 1, listTitles: [] })
            expect(status().trackingOnly).toEqual({})
        })

        it.each(["win", "mac", "linux", "cros"])("reads the list in a tab on schedule on desktop (%s)", async os => {
            const { checkScheduledUpdates } = await import("./handlers")
            runOn(os)
            await seed("one", "a.test")

            await run(checkScheduledUpdates)

            expect(listChaptersViaRenderedTabMock).toHaveBeenCalledOnce()
            expect(status()).toMatchObject({ checked: 1, listTitles: [] })
            expect(status().trackingOnly).toEqual({})
        })
    })

    it("does nothing, and leaves the status alone, when nothing is due", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(60)
        await seed("a", "a.test")
        storageLocal.store.set("updateLastChecked", { a: Date.now() - 1000 })
        storageLocal.store.set("updateStatus", { checked: 99 })

        await run(checkScheduledUpdates)

        expect(listMangaChaptersMock).not.toHaveBeenCalled()
        expect(storageLocal.store.get("updateStatus")).toEqual({ checked: 99 })
    })

    it("reports a scheduled run as what it checked out of the eligible library", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        await seed("due", "a.test")
        await seed("not-due", "b.test")
        storageLocal.store.set("updateLastChecked", { "not-due": Date.now() })

        await run(checkScheduledUpdates)

        expect(storageLocal.store.get("updateStatus")).toMatchObject({
            checked: 1,
            scheduled: true,
            eligible: 2
        })
    })

    it("holds a paused title to the 6 h floor while a reading title is checked", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        await seed("reading", "a.test")
        await seed("paused", "b.test", { readingStatus: "paused" })
        const checkedAt = Date.now() - 20 * 60_000
        storageLocal.store.set("updateLastChecked", {
            reading: checkedAt,
            paused: checkedAt
        })

        await run(checkScheduledUpdates)

        expect(listMangaChaptersMock.mock.calls.map(call => call[0].id)).toEqual(["reading"])
    })

    it("never asks one host more than once every 2 seconds", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(60)
        for (const id of ["a1", "a2", "a3"]) await seed(id, "a.test")
        await seed("b1", "b.test")
        const asked: Array<{ id: string; at: number }> = []
        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
            asked.push({ id: item.id, at: Date.now() })
            return []
        })

        await run(checkScheduledUpdates)

        const hostA = asked.filter(entry => entry.id.startsWith("a"))
        expect(hostA).toHaveLength(3)
        for (let i = 1; i < hostA.length; i++) expect(hostA[i]!.at - hostA[i - 1]!.at).toBeGreaterThanOrEqual(2000)
        expect(asked.map(entry => entry.id).slice(0, 2)).toContain("b1")
    })

    it("stops at the wall budget and leaves the rest due", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        for (let i = 0; i < 100; i++) await seed(`t${i}`, "a.test")

        await run(checkScheduledUpdates)

        const stamped = Object.keys(lastCheckedMap() ?? {}).length
        expect(stamped).toBeGreaterThan(0)
        expect(stamped).toBeLessThan(100)
        expect(stamped).toBeLessThanOrEqual(Math.ceil(150_000 / 2000) + 1)
    })

    it("skips a blocking host for the rest of the run, backs it off, and leaves its titles due", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        await seed("blocked-1", "a.test")
        await seed("blocked-2", "a.test")
        await seed("fine", "b.test", {}, "kagane")
        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
            if (item.id.startsWith("blocked")) throw new SourceRequestError("Request failed with status 403", 403)
            return []
        })

        await run(checkScheduledUpdates)

        const askedIds = listMangaChaptersMock.mock.calls.map(call => call[0].id)
        expect(askedIds.filter(id => id.startsWith("blocked"))).toHaveLength(1)
        expect(askedIds).toContain("fine")
        expect(backoffMap()?.["a.test"]?.until).toBeGreaterThan(Date.now())
        expect(lastCheckedMap()?.["blocked-1"]).toBeUndefined()
        expect(lastCheckedMap()?.["blocked-2"]).toBeUndefined()

        listMangaChaptersMock.mockClear()
        await run(checkScheduledUpdates)
        expect(listMangaChaptersMock.mock.calls.map(call => call[0].id)).not.toContain("blocked-1")
    })

    it("treats a 429 the same way", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        await seed("limited-1", "a.test")
        await seed("limited-2", "a.test")
        listMangaChaptersMock.mockRejectedValue(new SourceRequestError("Request failed with status 429", 429))

        await run(checkScheduledUpdates)

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
        expect(backoffMap()?.["a.test"]).toBeDefined()
    })

    it("checks a backed-off host again once the wait is over, and a success clears it", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        await seed("a", "a.test")
        storageLocal.store.set("updateHostBackoff", {
            "a.test": { until: Date.now() + 10 * 60_000, step: 0 }
        })

        await run(checkScheduledUpdates)
        expect(listMangaChaptersMock).not.toHaveBeenCalled()

        fakeClock.now += 11 * 60_000
        await run(checkScheduledUpdates)
        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
        expect(backoffMap()?.["a.test"]).toBeUndefined()
    })

    it("lets a manual check ignore the schedule and backoff, check everything, and stamp it", async () => {
        const { checkUpdates } = await import("./handlers")
        setInterval(1440)
        await seed("a", "a.test")
        await seed("b", "b.test")
        const now = Date.now()
        storageLocal.store.set("updateLastChecked", {
            a: now - 1000,
            b: now - 1000
        })
        storageLocal.store.set("updateHostBackoff", {
            "a.test": { until: now + 60 * 60_000, step: 0 }
        })

        await run(() => checkUpdates())

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(2)
        expect(lastCheckedMap()?.["a"]).toBeGreaterThanOrEqual(now)
        expect(storageLocal.store.get("updateStatus")).not.toHaveProperty("scheduled")
    })

    it("still checks a title on a working site when 150+ titles sit on a site the user has not turned back on", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        noAccessIds.add("kagane")
        for (let i = 0; i < 160; i++) await seed(`a-off-${String(i).padStart(3, "0")}`, "kagane.example", {}, "kagane")
        await seed("z-real", "mangadex.org")

        for (let round = 0; round < 3; round++) {
            await checkScheduledUpdates()
            fakeClock.now += 5 * 60_000
        }

        const asked = listMangaChaptersMock.mock.calls.map(call => call[0].id)
        expect(asked, "the one reachable title was never checked in 3 scheduled runs").toContain("z-real")
        expect(
            lastCheckedMap()?.["a-off-000"],
            "site-off titles are never stamped, so they stay due forever"
        ).toBeDefined()
        const status = storageLocal.store.get("updateStatus") as { needsRelink: Record<string, number> }
        expect(status.needsRelink).toEqual({ kagane: 160 })
    })

    it("keeps a failure the last full check found until that title is checked again", async () => {
        const { checkUpdates, checkScheduledUpdates } = await import("./handlers")
        setInterval(60)
        await seed("broken", "a.test")
        await seed("fine", "b.test")
        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
            if (item.id === "broken") throw new Error("parse failed")
            return []
        })

        await checkUpdates()
        const full = storageLocal.store.get("updateStatus") as { errors: Array<{ mangaId: string }>; failed: number }
        expect(full.errors.map(e => e.mangaId)).toEqual(["broken"])

        // Five minutes later one new title is added; the alarm fires and only that title is due.
        fakeClock.now += 5 * 60_000
        await seed("new-title", "c.test")
        await checkScheduledUpdates()

        expect(listMangaChaptersMock.mock.calls.at(-1)?.[0].id).toBe("new-title")
        const after = storageLocal.store.get("updateStatus") as {
            errors: Array<{ mangaId: string }>
            failed: number
            failuresBySource: Record<string, number>
            scheduled: boolean
        }
        expect(
            after.errors.map(e => e.mangaId),
            "'broken' was not re-checked, yet its failure vanished from the fix-it data"
        ).toContain("broken")
        expect(after.failed).toBe(1)
        expect(after.failuresBySource).toEqual({ mangadex: 1 })
        expect(after.scheduled).toBe(true)
    })

    it("clears a failure once a scheduled run checks that title and it works", async () => {
        const { checkUpdates, checkScheduledUpdates } = await import("./handlers")
        setInterval(60)
        await seed("broken", "a.test")
        await seed("other", "b.test")
        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
            if (item.id !== "other") throw new Error("parse failed")
            return []
        })
        await checkUpdates()
        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
            if (item.id === "other") throw new Error("parse failed")
            return []
        })
        fakeClock.now += 61 * 60_000
        storageLocal.store.set("updateLastChecked", { other: Date.now() })

        await checkScheduledUpdates()

        expect(listMangaChaptersMock.mock.calls.at(-1)?.[0].id).toBe("broken")
        const after = storageLocal.store.get("updateStatus") as {
            errors: Array<{ mangaId: string }>
            failed: number
            failuresBySource: Record<string, number>
        }
        expect(after.errors).toEqual([])
        expect(after.failed).toBe(0)
        expect(after.failuresBySource).toEqual({})
    })
})

describe("scheduled slow lane for a degraded site", () => {
    let unregister: () => void = () => {}
    beforeAll(() => {
        unregister = registerFakeSites("slow-site")
    })
    afterAll(() => unregister())
    const HOUR = 60 * 60_000

    beforeEach(async () => {
        fakeClock.active = true
        fakeClock.now = Date.parse("2026-01-01T12:00:00Z")
        vi.spyOn(Date, "now").mockImplementation(() => fakeClock.now)
        listMangaChaptersMock.mockResolvedValue([])
        storageLocal.store.set("settings", { updateIntervalMinutes: 5, autoPauseDays: 0 })
        profileIds.add("slow-site")
        await db.manga.put(makeManga({ id: "slow-1", sourceId: "slow-site" }))
        await db.sourceLinks.put({ ...makeLink("slow-1", "slow-site"), url: "https://slow-site.example/manga/one" })
    })
    afterEach(() => {
        fakeClock.active = false
    })
    const degradedRunAgo = (ms: number) =>
        storageLocal.store.set("profileHealth", {
            "slow-site": { state: "degraded", badRuns: 2, degradedSince: 0, lastRunAt: fakeClock.now - ms }
        })

    it("skips a degraded site whose titles a run read less than a day ago", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        degradedRunAgo(2 * HOUR)

        await checkScheduledUpdates()

        expect(listMangaChaptersMock).not.toHaveBeenCalled()
    })

    it("takes it again once a day has passed, and starts the next day from then", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        degradedRunAgo(25 * HOUR)

        await checkScheduledUpdates()
        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)

        fakeClock.now += HOUR
        await checkScheduledUpdates()
        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
    })

    it("takes it again at the daily run a day after the one that was noted when it ended", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        storageLocal.store.set("settings", { updateIntervalMinutes: 1440, autoPauseDays: 0 })
        degradedRunAgo(24 * HOUR - 60_000)

        await checkScheduledUpdates()

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
    })
    it("treats a broken site the same, and leaves a healthy one alone", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        storageLocal.store.set("profileHealth", {
            "slow-site": { state: "broken", badRuns: 9, degradedSince: 0, lastRunAt: fakeClock.now - HOUR }
        })
        await checkScheduledUpdates()
        expect(listMangaChaptersMock).not.toHaveBeenCalled()

        storageLocal.store.set("profileHealth", {
            "slow-site": { state: "healthy", badRuns: 1, lastRunAt: fakeClock.now - 1000 }
        })
        await checkScheduledUpdates()
        expect(listMangaChaptersMock).toHaveBeenCalledTimes(1)
    })

    it("does not hold back Check now", async () => {
        const { checkUpdates } = await import("./handlers")
        degradedRunAgo(2 * HOUR)

        await checkUpdates()
        await checkUpdates(["slow-site"])

        expect(listMangaChaptersMock).toHaveBeenCalledTimes(2)
    })
})

describe("rounds of scheduled checks", () => {
    const MIN = 60_000
    const DAY = 24 * 60
    const START = Date.parse("2026-01-01T12:00:00Z")
    let alarms: Map<string, { at: number; every?: number }>
    let reads: Map<string, number[]>
    let rings: number
    let handlers: typeof import("./handlers")

    beforeEach(async () => {
        handlers = await import("./handlers")
        alarms = new Map()
        reads = new Map()
        rings = 0
        fakeClock.active = true
        fakeClock.now = START
        vi.spyOn(Date, "now").mockImplementation(() => fakeClock.now)
        // @ts-expect-error -- test-only shim
        globalThis.browser.alarms = {
            create: async (name: string, { delayInMinutes }: { delayInMinutes: number }) =>
                void alarms.set(name, { at: fakeClock.now + delayInMinutes * MIN })
        }
        listMangaChaptersMock.mockImplementation(async (item: LibraryManga) => {
            reads.set(item.id, [...(reads.get(item.id) ?? []), fakeClock.now])
            fakeClock.now += 500
            // An alarm rings while a check goes on too.
            for (const [name, { at }] of [...alarms]) if (at <= fakeClock.now) await ring(name)
            return []
        })
    })
    afterEach(() => {
        fakeClock.active = false
    })

    async function ring(name: string): Promise<void> {
        const { every } = alarms.get(name)!
        if (every) {
            alarms.set(name, { at: fakeClock.now + every, every })
            // The background may have to start first.
            fakeClock.now += (rings++ % 3) * 4_000
        } else alarms.delete(name)
        await handlers.checkScheduledUpdates(!every)
    }
    async function pass(minutes: number): Promise<void> {
        const end = fakeClock.now + minutes * MIN
        for (;;) {
            const [next] = [...alarms].sort(([, a], [, b]) => a.at - b.at)
            if (!next || next[1].at > end) break
            fakeClock.now = Math.max(fakeClock.now, next[1].at)
            await ring(next[0])
        }
        fakeClock.now = Math.max(fakeClock.now, end)
    }
    async function library(minutes: number, titles: number, sites: number, extra: Partial<LibraryManga> = {}) {
        storageLocal.store.set("settings", { updateIntervalMinutes: minutes, autoPauseDays: 0 })
        const ids = Array.from({ length: titles }, (_, n) => `t${n}`)
        await db.manga.bulkPut(ids.map(id => makeManga({ id, ...extra })))
        await db.sourceLinks.bulkPut(
            ids.map((id, n) => ({ ...makeLink(id), url: `https://s${n % sites}.test/title/${id}` }))
        )
        alarms.set("check-manga-updates", { at: fakeClock.now + minutes * MIN, every: minutes * MIN })
    }
    // How often the titles were read: one number when all were read equally often.
    const counts = () => [...new Set([...reads.values()].map(at => at.length))]
    const shortestGap = () =>
        Math.min(...[...reads.values()].flatMap(at => at.slice(1).map((time, i) => time - at[i]!))) / MIN

    it.each([5, 10, 15, 30, 60, 180, 360, 720, 1440])("read every title at every ring of %i minutes", async minutes => {
        await library(minutes, 12, 3)
        await pass(minutes * 10.5)
        expect(reads.size).toBe(12)
        expect(counts()).toEqual([10])
        expect(shortestGap()).toBeGreaterThan(minutes - 1)
    })

    it.each([
        [5, 90],
        [10, 200],
        [30, 500]
    ])(
        "every %i minutes, with %i titles on one site, too many for one run",
        { timeout: 60_000 },
        async (minutes, n) => {
            await library(minutes, n, 1)
            await pass(minutes * 6.99)
            expect(reads.size).toBe(n)
            expect(counts()).toEqual([6])
            expect(shortestGap()).toBeGreaterThan(minutes * 0.8)
        }
    )

    it("give every title its turn when a site takes longer than the interval", { timeout: 60_000 }, async () => {
        await library(5, 300, 1)
        await pass(60)
        expect(Math.max(...counts()) - Math.min(...counts())).toBeLessThanOrEqual(1)
        expect(shortestGap()).toBeGreaterThan(5)
        const all = [...reads.values()].flat().sort((a, b) => a - b)
        expect(Math.min(...all.slice(1).map((at, i) => at - all[i]!))).toBeGreaterThanOrEqual(2_000)
    })

    it.each([
        [5, 360],
        [180, 360],
        [360, 360],
        [720, 720],
        [1440, 1440]
    ])("that begin every %i minutes read a planned title every %i", { timeout: 60_000 }, async (minutes, every) => {
        await library(minutes, 40, 1, { readingStatus: "planning" })
        await pass(minutes + every * 5 + 4)
        expect(counts()).toEqual([6])
        expect(shortestGap()).toBeGreaterThan(every - 2)
    })

    it("read each title once after the PC slept, and then at every ring again", async () => {
        await library(60, 12, 3)
        await pass(150)
        fakeClock.now += 3 * DAY * MIN
        await pass(1)
        expect(counts()).toEqual([3])
        await pass(120)
        expect(counts()).toEqual([5])
    })

    it("leave out what the reader checked by hand just before", async () => {
        await library(720, 12, 3)
        await pass(720 + 710)
        await handlers.checkUpdates()
        await pass(20)
        expect(counts(), "the ring ten minutes later").toEqual([2])
        await pass(720)
        expect(counts()).toEqual([3])
    })

    it("make up for a ring during a check by hand, and ask for nothing twice", async () => {
        await library(60, 100, 1)
        await pass(119)
        await handlers.checkUpdates()
        await pass(10)
        expect(counts()).toEqual([2])
        await pass(120)
        expect(counts()).toEqual([4])
    })

    it("go on from the reads of a version that noted no rounds, and keep only the latest", async () => {
        await library(60, 12, 3)
        storageLocal.store.set("updateLastChecked", { t0: START - 59 * MIN })
        await pass(60 * 40.5)
        expect(counts()).toEqual([40])
        expect((storageLocal.store.get("updateRounds") as unknown[]).length).toBeLessThan(20)
    })
})

describe("scheduled update continuation", () => {
    const alarmsCreate = vi.fn()
    const seed = async (id: string, host: string) => {
        await db.manga.put(makeManga({ id }))
        await db.sourceLinks.put({
            ...makeLink(id),
            url: `https://${host}/title/${id}`
        })
    }
    const setInterval = (minutes: number) =>
        storageLocal.store.set("settings", {
            updateIntervalMinutes: minutes,
            autoPauseDays: 0
        })

    beforeEach(() => {
        alarmsCreate.mockReset()
        // @ts-expect-error -- test-only shim
        globalThis.browser.alarms = { create: alarmsCreate }
        fakeClock.active = true
        fakeClock.now = Date.parse("2026-01-01T12:00:00Z")
        vi.spyOn(Date, "now").mockImplementation(() => fakeClock.now)
        listMangaChaptersMock.mockResolvedValue([])
    })
    afterEach(() => {
        fakeClock.active = false
    })

    it("queues a follow-up run when the wall budget ends with titles still due", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        for (let i = 0; i < 100; i++) await seed(`t${i}`, "a.test")

        await checkScheduledUpdates()

        expect(alarmsCreate).toHaveBeenCalledWith("check-manga-updates-continue", {
            delayInMinutes: 1
        })
    })

    it("queues a follow-up run when the title cap leaves titles due", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        for (let i = 0; i < 160; i++) await seed(`t${i}`, `h${i}.test`)

        await checkScheduledUpdates()

        expect(alarmsCreate).toHaveBeenCalledTimes(1)
    })

    it("does not count titles on a turned-off site toward the title cap", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        noAccessIds.add("mangadex")
        for (let i = 0; i < 160; i++) await seed(`t${i}`, `h${i}.test`)

        await checkScheduledUpdates()

        expect(listMangaChaptersMock).not.toHaveBeenCalled()
        expect(alarmsCreate).not.toHaveBeenCalled()
    })

    it("does not queue one when every due title was checked", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        for (let i = 0; i < 3; i++) await seed(`t${i}`, `h${i}.test`)

        await checkScheduledUpdates()

        expect(alarmsCreate).not.toHaveBeenCalled()
    })

    it("does not queue one when the schedule is Manual", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(0)
        await seed("a", "a.test")

        await checkScheduledUpdates()

        expect(listMangaChaptersMock).not.toHaveBeenCalled()
        expect(alarmsCreate).not.toHaveBeenCalled()
    })

    it("does not queue one when only backed-off hosts remain", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        for (let i = 0; i < 100; i++) await seed(`t${i}`, "a.test")
        storageLocal.store.set("updateHostBackoff", {
            "a.test": { until: Date.now() + 60 * 60_000, step: 0 }
        })

        await checkScheduledUpdates()

        expect(listMangaChaptersMock).not.toHaveBeenCalled()
        expect(alarmsCreate).not.toHaveBeenCalled()
    })

    it("does not queue one when a block ended the run", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        for (let i = 0; i < 100; i++) await seed(`t${i}`, "a.test")
        listMangaChaptersMock.mockRejectedValue(new SourceRequestError("Request failed with status 403", 403))

        await checkScheduledUpdates()

        expect(alarmsCreate).not.toHaveBeenCalled()
    })

    it("prunes last-checked entries for titles no longer in the library", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(5)
        await seed("kept", "a.test")
        storageLocal.store.set("updateLastChecked", {
            gone: Date.now() - 1000,
            kept: Date.now() - 60 * 60_000
        })

        await checkScheduledUpdates()

        const map = storageLocal.store.get("updateLastChecked") as Record<string, number>
        expect(Object.keys(map)).toEqual(["kept"])
    })

    it("prunes even when nothing is due", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        setInterval(60)
        await seed("kept", "a.test")
        storageLocal.store.set("updateLastChecked", {
            gone: Date.now(),
            kept: Date.now()
        })

        await checkScheduledUpdates()

        expect(Object.keys(storageLocal.store.get("updateLastChecked") as object)).toEqual(["kept"])
    })
})

describe("scheduled run status counts and link-less titles", () => {
    beforeEach(() => {
        fakeClock.active = true
        fakeClock.now = Date.parse("2026-01-01T12:00:00Z")
        vi.spyOn(Date, "now").mockImplementation(() => fakeClock.now)
        listMangaChaptersMock.mockResolvedValue([])
        storageLocal.store.set("settings", { updateIntervalMinutes: 60, autoPauseDays: 0 })
    })
    afterEach(() => {
        fakeClock.active = false
    })

    it("keeps needsRelink equal to the real site-off title count across scheduled runs (more than the 200-row cap)", async () => {
        const { checkUpdates, checkScheduledUpdates } = await import("./handlers")
        noAccessIds.add("kagane")
        const TITLES = 250
        for (let i = 0; i < TITLES; i++) {
            const id = `off-${String(i).padStart(3, "0")}`
            await db.manga.put(makeManga({ id, sourceId: "kagane" }))
            await db.sourceLinks.put({ ...makeLink(id, "kagane"), url: `https://kagane.example/title/${id}` })
        }

        await checkUpdates()
        const full = storageLocal.store.get("updateStatus") as { needsRelink: Record<string, number> }
        expect(full.needsRelink).toEqual({ kagane: TITLES })

        const seen: number[] = []
        for (let round = 0; round < 3; round++) {
            fakeClock.now += 61 * 60_000
            await checkScheduledUpdates()
            const status = storageLocal.store.get("updateStatus") as {
                needsRelink: Record<string, number>
                relinkTitles: unknown[]
            }
            seen.push(status.needsRelink["kagane"] ?? 0)
            expect(status.relinkTitles).toHaveLength(200)
        }
        expect(seen).toEqual([TITLES, TITLES, TITLES])
    })

    it("does not let titles without a stored link escape the per-run title cap", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        storageLocal.store.set("settings", { updateIntervalMinutes: 5, autoPauseDays: 0 })
        // runBudget(5) => wallMs 150_000, maxTitles 150. Titles synced before addSyncedManga wrote links
        // have a manga row only.
        const TITLES = 200
        await db.manga.bulkPut(
            Array.from({ length: TITLES }, (_, i) => {
                const id = `nolink-${String(i).padStart(3, "0")}`
                return makeManga({ id, sourceId: "mangadex", mangaUrl: `https://mangadex.org/title/${id}` })
            })
        )

        await checkScheduledUpdates()

        expect(listMangaChaptersMock.mock.calls.length).toBeGreaterThan(0)
        expect(listMangaChaptersMock.mock.calls.length).toBeLessThanOrEqual(150)
        // A full run over 150 titles takes 1-2.5 s on an idle machine, so the 5 s default fails on a busy one.
    }, 30_000)

    it("spaces and backs off a title without a stored link on its real host", async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        for (const id of ["nolink-a", "nolink-b"]) {
            await db.manga.put(makeManga({ id, sourceId: "mangadex", mangaUrl: `https://mangadex.org/title/${id}` }))
        }
        const requestedAt: number[] = []
        listMangaChaptersMock.mockImplementation(async () => {
            requestedAt.push(fakeClock.now)
            return []
        })

        await checkScheduledUpdates()

        expect(requestedAt).toHaveLength(2)
        expect(requestedAt[1]! - requestedAt[0]!).toBeGreaterThanOrEqual(2000)

        fakeClock.now += 61 * 60_000
        listMangaChaptersMock.mockRejectedValue(new SourceRequestError("Request failed with status 429", 429))
        await checkScheduledUpdates()

        const backoff = storageLocal.store.get("updateHostBackoff") as Record<string, unknown>
        expect(Object.keys(backoff)).toEqual(["mangadex.org", "source:mangadex"])
    })
})

describe("statusWithSiteOffTitles", () => {
    type Status = {
        checkedAt: number
        needsRelink?: Record<string, number>
        relinkTitles?: Array<{ mangaId: string; sourceId: string; reason?: string }>
    }
    const stored = () => storageLocal.store.get("updateStatus") as Status
    const seedLibrary = async () => {
        await db.manga.bulkPut([
            makeManga({ id: "m-off", title: "Off Site Title" }),
            makeManga({ id: "m-off-2", title: "Second Off Title" }),
            makeManga({ id: "m-gone", title: "Gone Site Title", sourceId: "gone-site" }),
            makeManga({ id: "m-on", title: "On Site Title", sourceId: "kagane" }),
            makeManga({ id: "m-manual", title: "Manual Title", manualTracking: true })
        ])
        await db.sourceLinks.bulkPut([
            makeLink("m-off"),
            makeLink("m-off-2"),
            makeLink("m-gone", "gone-site"),
            makeLink("m-on", "kagane"),
            makeLink("m-manual")
        ])
        noAccessIds.add("mangadex")
    }

    it("lists the titles waiting for their site before any check has run, without a request", async () => {
        const { statusWithSiteOffTitles } = await import("./handlers")
        await seedLibrary()

        const status = (await statusWithSiteOffTitles()) as Status

        expect(listMangaChaptersMock).not.toHaveBeenCalled()
        expect(status.checkedAt).toBe(0)
        expect(status.relinkTitles?.map(row => [row.mangaId, row.reason]).sort()).toEqual([
            ["m-gone", "site-off"],
            ["m-off", "site-off"],
            ["m-off-2", "site-off"]
        ])
        expect(status.needsRelink).toEqual({ mangadex: 2, "gone-site": 1 })
        expect(stored()).toEqual(status)
    })

    describe("with more titles off than have a stored row", () => {
        const seedSites = async (sites: number, titlesEach: number) => {
            const titles = Array.from({ length: sites * titlesEach }, (_, i) => {
                const sourceId = `off-${String(Math.floor(i / titlesEach)).padStart(3, "0")}`
                return makeManga({ id: `m-${String(i).padStart(4, "0")}`, sourceId })
            })
            await db.manga.bulkPut(titles)
            await db.sourceLinks.bulkPut(titles.map(({ id, sourceId }) => makeLink(id, sourceId)))
            for (const { sourceId } of titles) noAccessIds.add(sourceId)
            return titles
        }
        const shownSites = async (status: unknown) => {
            const { groupUpdateProblems } = await import("../sources/fix-it-groups")
            const { sites } = groupUpdateProblems(status as Parameters<typeof groupUpdateProblems>[0])
            return { sites: sites.length, titles: sites.map(site => site.titles.length) }
        }

        it.each([
            [3, 200, 200],
            [200, 1, 200],
            [250, 1, 250],
            [250, 2, 250]
        ])("names each of %d sites with %d titles in %d rows", async (sites, titlesEach, rows) => {
            const { checkUpdates, statusWithSiteOffTitles } = await import("./handlers")
            await seedSites(sites, titlesEach)
            const all = { sites, titles: Array(sites).fill(titlesEach) }

            const local = (await statusWithSiteOffTitles()) as Status
            expect(local.relinkTitles).toHaveLength(rows)
            expect(await shownSites(local)).toEqual(all)

            await checkUpdates()
            expect(stored().relinkTitles).toHaveLength(rows)
            expect(await shownSites(stored())).toEqual(all)
        })

        it.each([
            [3, 200, 200],
            [250, 1, 250]
        ])("counts the failed titles of %d sites with %d titles in %d rows", async (sites, titlesEach, rows) => {
            const { checkUpdates } = await import("./handlers")
            const { countFixProblems, groupUpdateProblems } = await import("../sources/fix-it-groups")
            const titles = await seedSites(sites, titlesEach)
            noAccessIds.clear()
            const unregister = registerFakeSites(...new Set(titles.map(title => title.sourceId)))
            listMangaChaptersMock.mockRejectedValue(new SourceRequestError("Request failed with status 500", 500))

            await checkUpdates().finally(unregister)
            const status = stored() as Status & Parameters<typeof groupUpdateProblems>[0] & { failed: number }
            const groups = groupUpdateProblems(status)
            expect(status.failed).toBe(sites * titlesEach)
            expect(status?.errors).toHaveLength(rows)
            expect(new Set(groups.retry.map(title => title.sourceId)).size).toBe(sites)
            expect(groups.retry).toHaveLength(sites * titlesEach)
            expect(countFixProblems(groups, {})).toBe(sites * titlesEach)
        })
        it("completes a report that 0.35.3 stored with rows of one site only", async () => {
            const { statusWithSiteOffTitles } = await import("./handlers")
            const titles = await seedSites(3, 200)
            const relinkTitleIds: Record<string, string[]> = {}
            for (const { id, sourceId } of titles) (relinkTitleIds[sourceId] ??= []).push(id)
            const old = {
                checked: 600,
                updated: 0,
                failed: 0,
                checkedAt: 1,
                relinkTitles: titles
                    .slice(0, 200)
                    .map(({ id, title, sourceId }) => ({ mangaId: id, title, sourceId, reason: "site-off" })),
                relinkTitleIds,
                relinkUnlisted: {},
                needsRelink: { "off-000": 200, "off-001": 200, "off-002": 200 }
            }
            storageLocal.store.set("updateStatus", old)
            const all = { sites: 3, titles: [200, 200, 200] }
            expect(await shownSites(old)).toEqual(all)

            const status = (await statusWithSiteOffTitles()) as Status
            expect(new Set(status.relinkTitles?.map(row => row.sourceId))).toEqual(
                new Set(["off-000", "off-001", "off-002"])
            )
            expect(status.relinkTitles).toHaveLength(200)
            expect(status.needsRelink).toEqual(old.needsRelink)
            expect(await shownSites(status)).toEqual(all)
        })
    })

    it("stores nothing when no title waits and no check has run", async () => {
        const { statusWithSiteOffTitles } = await import("./handlers")
        await db.manga.put(makeManga({ id: "m-on", sourceId: "kagane" }))
        await db.sourceLinks.put(makeLink("m-on", "kagane"))

        expect(await statusWithSiteOffTitles()).toBeNull()
        expect(storageLocal.store.has("updateStatus")).toBe(false)
    })

    it("agrees with the full check that follows it", async () => {
        const { checkUpdates, statusWithSiteOffTitles } = await import("./handlers")
        await seedLibrary()
        listMangaChaptersMock.mockResolvedValue([])
        const local = (await statusWithSiteOffTitles()) as Status

        await checkUpdates()

        const byId = (rows: Status["relinkTitles"]) => rows?.map(row => row.mangaId).sort()
        expect(byId(stored().relinkTitles)).toEqual(byId(local.relinkTitles))
        expect(stored().needsRelink).toEqual(local.needsRelink)
        expect(byId((await statusWithSiteOffTitles())?.relinkTitles as Status["relinkTitles"])).toEqual(
            byId(local.relinkTitles)
        )
    })

    it("takes a site's titles out once it is turned on, and keeps a check's other rows", async () => {
        const { checkUpdates, statusWithSiteOffTitles } = await import("./handlers")
        await seedLibrary()
        await db.manga.put(makeManga({ id: "m-nolink", title: "No Link", sourceId: "gone-site" }))
        listMangaChaptersMock.mockResolvedValue([])
        await checkUpdates()
        expect(stored().needsRelink).toEqual({ mangadex: 2, "gone-site": 2 })

        noAccessIds.delete("mangadex")
        const status = (await statusWithSiteOffTitles()) as Status

        expect(status.relinkTitles?.map(row => row.mangaId).sort()).toEqual(["m-gone", "m-nolink"])
        expect(status.needsRelink).toEqual({ "gone-site": 2 })
        expect(stored()).toEqual(status)
    })

    it("reads the source links in one pass instead of looking each title up", async () => {
        const { statusWithSiteOffTitles } = await import("./handlers")
        await seedLibrary()
        const bulkGet = vi.spyOn(db.sourceLinks, "bulkGet")
        const toArray = vi.spyOn(db.sourceLinks, "toArray")

        const status = (await statusWithSiteOffTitles()) as Status
        expect(status.relinkTitles?.map(row => row.mangaId).sort()).toEqual(["m-gone", "m-off", "m-off-2"])

        expect(bulkGet).not.toHaveBeenCalled()
        expect(toArray).toHaveBeenCalledTimes(1)
    })

    describe("as a view kept current by change events", () => {
        const offIds = async () => {
            const { statusWithSiteOffTitles } = await import("./handlers")
            return ((await statusWithSiteOffTitles()) as Status | null)?.relinkTitles?.map(row => row.mangaId).sort()
        }
        const fullReads = () => [vi.spyOn(db.manga, "toArray"), vi.spyOn(db.sourceLinks, "toArray")]

        it("reads only the title a change names, never the whole library again", async () => {
            await seedLibrary()
            expect(await offIds()).toEqual(["m-gone", "m-off", "m-off-2"])

            await trackTitles(["m-off-2"], () => db.manga.update("m-off-2", { onHold: true }))
            const scans = fullReads()
            const titleReads = vi.spyOn(db.manga, "bulkGet")

            expect(await offIds()).toEqual(["m-gone", "m-off"])
            for (const scan of scans) expect(scan).not.toHaveBeenCalled()
            expect(titleReads.mock.calls).toEqual([[["m-off-2"]]])
        })

        it("reports nothing and works nothing out again for a write that changes nothing", async () => {
            await seedLibrary()
            await offIds()
            changes.clear()

            await trackTitles(["m-off"], () => db.manga.update("m-off", { title: "Off Site Title" }))

            expect(changes.events()).toEqual([])
            const scans = fullReads()
            const titleReads = vi.spyOn(db.manga, "bulkGet")
            const linkReads = vi.spyOn(db.sourceLinks, "bulkGet")
            expect(await offIds()).toEqual(["m-gone", "m-off", "m-off-2"])
            for (const spy of [...scans, titleReads, linkReads]) expect(spy).not.toHaveBeenCalled()
        })

        it("works the titles out again when site access is added or removed", async () => {
            const { siteAccessChanged } = await import("./handlers")
            await seedLibrary()
            expect(await offIds()).toEqual(["m-gone", "m-off", "m-off-2"])

            noAccessIds.delete("mangadex")
            expect(await offIds()).toEqual(["m-gone", "m-off", "m-off-2"])
            siteAccessChanged()

            expect(await offIds()).toEqual(["m-gone"])
        })

        it("works the titles out again when the registry's adapters change", async () => {
            await seedLibrary()
            expect(await offIds()).toEqual(["m-gone", "m-off", "m-off-2"])

            const unregister = registerFakeSites("gone-site")
            try {
                expect(await offIds()).toEqual(["m-off", "m-off-2"])
            } finally {
                unregister()
            }
            expect(await offIds()).toEqual(["m-gone", "m-off", "m-off-2"])
        })

        it("keeps a site's titles on the list after its access is taken back mid-build", async () => {
            const { siteAccessChanged } = await import("./handlers")
            await db.manga.bulkPut([makeManga({ id: "m1" }), makeManga({ id: "m2", sourceId: "kagane" })])
            await db.sourceLinks.bulkPut([makeLink("m1"), makeLink("m2", "kagane")])
            expect(await offIds()).toBeUndefined()

            // A title change makes the next read build the list again.
            await trackTitles(["m2"], () => db.manga.update("m2", { title: "m2 renamed" }))
            let release!: () => void
            accessHold.hold = new Promise<void>(resolve => (release = resolve))
            let building!: () => void
            const started = new Promise<void>(resolve => (building = resolve))
            accessHold.started = () => building()

            const inFlight = offIds()
            await started
            // Both sites' access is taken back while the build waits on its first answer; no re-registration
            // follows a removal, so only the permission event says so.
            noAccessIds.add("mangadex")
            noAccessIds.add("kagane")
            siteAccessChanged()
            accessHold.started = undefined
            accessHold.hold = undefined
            release()
            // m1's site was answered before the removal, m2's after it.
            expect(await inFlight).toEqual(["m2"])

            expect(await offIds()).toEqual(["m1", "m2"])
        })

        it("works the titles out again when the sites the user approved change", async () => {
            const { approveSiteOrigins, forgetSiteOrigins } = await import("../sources/site-approvals")
            await seedLibrary()
            expect(await offIds()).toEqual(["m-gone", "m-off", "m-off-2"])

            noAccessIds.delete("mangadex")
            await approveSiteOrigins(["https://mangadex.example/*"])
            expect(await offIds()).toEqual(["m-gone"])

            noAccessIds.add("mangadex")
            await forgetSiteOrigins(["https://mangadex.example/*"])
            expect(await offIds()).toEqual(["m-gone", "m-off", "m-off-2"])
        })

        it("drops a removed title from the site-off list, the stats and the source labels' counts", async () => {
            const { removeManga } = await import("../../core/repositories/library")
            const { getLocalStats } = await import("../stats/stats")
            const { listSourceLabels } = await import("../sources/source-prefs")
            const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
            beginUserSourcesInit(async () => undefined)
            await db.manga.bulkPut([makeManga({ id: "keep", sourceId: "kagane" }), makeManga({ id: "gone" })])
            await db.sourceLinks.bulkPut([makeLink("keep", "kagane"), makeLink("gone")])
            noAccessIds.add("mangadex")
            expect((await getLocalStats()).mangaCount).toBe(2)
            expect(await offIds()).toEqual(["gone"])
            expect((await listSourceLabels()).find(info => info.id === "mangadex")?.used).toBe(true)

            await removeManga("gone")

            expect((await getLocalStats()).mangaCount).toBe(1)
            expect(await offIds()).toEqual([])
            expect((await listSourceLabels()).find(info => info.id === "mangadex")?.used).not.toBe(true)
        })

        it("starts again from the stores when a page reads the full list", async () => {
            const { listTitles } = await import("../library/library-views")
            await seedLibrary()
            expect(await offIds()).toEqual(["m-gone", "m-off", "m-off-2"])

            // Written straight to the store, with no event, as a test fixture or a schema upgrade would.
            await db.manga.delete("m-off-2")
            expect(await offIds()).toEqual(["m-gone", "m-off", "m-off-2"])
            await listTitles()

            expect(await offIds()).toEqual(["m-gone", "m-off"])
        })
    })
})

describe("Check now heals a count holding a site's chapter id", () => {
    beforeEach(pauseIdGuard)
    afterEach(resumeIdGuard)

    it("moves the latest and read chapter back to real chapters", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")
        const handler = updatesSourcesHandlers["updates:check"]
        if (!handler) throw new Error("handler missing")
        const manga = makeManga({ id: "poison-title", latestChapterNumber: 664275, lastReadChapterNumber: 664275 })
        await db.manga.put(manga)
        await db.sourceLinks.put(makeLink(manga.id))
        await db.chapters.bulkPut([
            {
                id: "poison-title:c20",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Ch.20",
                url: "https://x.test/20",
                sortKey: 20
            },
            {
                id: "poison-title:id",
                mangaId: manga.id,
                sourceId: "mangadex",
                title: "Ch.664275",
                url: "https://x.test/664275",
                sortKey: 664275
            }
        ] as ChapterRecord[])
        await db.progress.put({
            chapterId: "poison-title:c20",
            mangaId: manga.id,
            pageIndex: 1,
            pageCount: 1,
            completed: true,
            updatedAt: 1
        })
        listMangaChaptersMock.mockResolvedValue([])

        await handler({ type: "updates:check" }, { sender: {} })
        await vi.waitFor(async () => expect((await db.manga.get(manga.id))?.latestChapterNumber).toBe(20))
        expect((await db.manga.get(manga.id))?.lastReadChapterNumber).toBe(20)
        expect(await db.chapters.get("poison-title:id")).toBeUndefined()
    })
})
