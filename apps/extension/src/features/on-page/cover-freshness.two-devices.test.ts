import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CoverCacheRecord, LibraryManga } from "../../core/db/database"

const mocks = vi.hoisted(() => ({
    findSource: vi.fn(),
    resolveChapterUrl: vi.fn(),
    fetchCoverBlob: vi.fn(),
    resolveCoverFor: vi.fn()
}))
vi.mock("../sources/sources", async o => ({
    ...(await o<typeof import("../sources/sources")>()),
    findSource: mocks.findSource,
    resolveChapterUrl: mocks.resolveChapterUrl,
    resolveMangaMetadata: vi.fn(),
    resolveCoverFor: mocks.resolveCoverFor
}))
vi.mock("../sources/arch-sources", async o => ({
    ...(await o<typeof import("../sources/arch-sources")>()),
    isProfileSource: () => false
}))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("../library/covers", async o => ({
    ...(await o<typeof import("../library/covers")>()),
    fetchCoverBlob: mocks.fetchCoverBlob
}))
vi.mock("../metadata", async o => ({
    ...(await o<typeof import("../metadata")>()),
    resolveMetadata: vi.fn(async () => null)
}))
vi.stubGlobal("browser", {
    ...fakeBrowser,
    storage: fakeBrowser.storage,
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() }
})

vi.stubGlobal("fetch", async () => {
    throw new Error("offline")
})

const { db } = await import("../../core/db/database")
const { captureChapter } = await import("./capture")
const { applyRemoteItem } = await import("../account-sync/account-handlers")
const { toSyncItem } = await import("../account-sync/account")
const { rekeyManga, mergeMangaRecords, removeManga, moveMangaToNewAddress } =
    await import("../../core/repositories/library")
const { createBackup, restoreBackup, exportDatabase, importDatabase } = await import("../../core/repositories/backups")
const { libraryHandlers } = await import("../library/handlers")
const { updateSettings } = await import("../../settings")

const ORIGIN = "https://reader.example.com"
const ID = "reader:manga:t"
const URLS = [1, 2, 3].map(n => `${ORIGIN}/covers/${n}.jpg`)
const DAY = 86_400_000

function rng(seed: number) {
    let t = seed >>> 0
    return () => {
        t = (t + 0x6d2b79f5) >>> 0
        let r = Math.imul(t ^ (t >>> 15), 1 | t)
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296
    }
}

const row = (id: string, coverUrl?: string): LibraryManga => ({
    id,
    title: "T",
    normalizedTitle: "t",
    sourceId: id.split(":")[0]!,
    sourceMangaId: "t",
    sourceUrl: `${ORIGIN}/chapter/c0`,
    mangaUrl: `${ORIGIN}/title/t`,
    authors: [],
    status: "unknown",
    addedAt: Date.now(),
    updatedAt: Date.now(),
    ...(coverUrl ? { coverUrl } : {})
})
const link = (id: string) => ({
    mangaId: id,
    sourceId: id.split(":")[0]!,
    sourceMangaId: "t",
    url: `${ORIGIN}/title/t`,
    addedAt: 1,
    updatedAt: 1
})

let chapter = 0
async function capture(coverUrl: string) {
    chapter += 1
    const url = `${ORIGIN}/chapter/c${chapter}`
    mocks.resolveChapterUrl.mockResolvedValueOnce({
        manga: { sourceId: "reader", sourceMangaId: "t", url: `${ORIGIN}/title/t`, manga: { ...row(ID, coverUrl) } },
        chapter: {
            id: `reader:chapter:c${chapter}`,
            mangaId: ID,
            sourceId: "reader",
            title: "C",
            url,
            sortKey: chapter
        },
        pages: []
    })
    return captureChapter(url)
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(1_800_000_000_000)
    for (const level of ["warn", "debug", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {})
    await db.delete()
    await db.open()
    fakeBrowser.reset()
    mocks.fetchCoverBlob.mockReset()
    await updateSettings({ autoAdd: true, markReadOnVisit: true } as never)
    mocks.findSource.mockReturnValue({
        manifest: { id: "reader", name: "Reader" },
        match: () => "chapter",
        parseMangaUrl: () => null
    })
})
afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

type Device = { manga: LibraryManga[]; links: unknown[]; covers: CoverCacheRecord[]; chapters: unknown[] }
const empty = (): Device => ({ manga: [], links: [], covers: [], chapters: [] })

describe("the cached image after a capture is the one at the address captured", () => {
    for (let seed = 1; seed <= 8; seed++) {
        it(`two devices, shuffled captures, pulls, imports, restores, relinks and merges (seed ${seed})`, async () => {
            const random = rng(seed)
            const pick = <T>(a: T[]) => a[Math.floor(random() * a.length)]!
            const devices = [empty(), empty()]
            let up = true
            mocks.fetchCoverBlob.mockImplementation(async (url: string) =>
                up ? new Blob([`img:${url}`], { type: "image/jpeg" }) : undefined
            )
            mocks.resolveCoverFor.mockImplementation(async () => pick(URLS))
            let checked = 0
            for (let step = 0; step < 40; step++) {
                const me = devices[step % 2 === 0 ? 0 : Math.floor(random() * 2)]!
                const other = devices[devices[0] === me ? 1 : 0]!
                for (const t of [db.manga, db.sourceLinks, db.covers, db.chapters]) await t.clear()
                await db.manga.bulkPut(me.manga)
                await db.sourceLinks.bulkPut(me.links as never)
                await db.covers.bulkPut(me.covers)
                await db.chapters.bulkPut(me.chapters as never)
                vi.setSystemTime(Date.now() + pick([1000, 3_600_000, DAY, 3 * DAY, 8 * DAY, -3_600_000]))
                const op = Math.floor(random() * 12)
                if (op <= 4) {
                    up = random() < 0.75
                    const url = pick(URLS)
                    const before = await db.covers.get(ID)
                    const calls = mocks.fetchCoverBlob.mock.calls.length
                    expect(await capture(url)).toMatchObject({ added: true })
                    if (mocks.fetchCoverBlob.mock.calls.length === calls) {
                        expect(Date.now() - before!.cachedAt).toBeLessThan(7 * DAY)
                    }
                    if (up || mocks.fetchCoverBlob.mock.calls.length === calls) {
                        checked += 1
                        expect(await (await db.covers.get(ID))!.blob.text()).toBe(`img:${url}`)
                    }
                } else if (op === 5) {
                    const item = other.manga.find(x => x.id === ID)
                    if (item) await applyRemoteItem({ ...toSyncItem(item), clientUpdatedAt: Date.now() })
                } else if (op === 6) {
                    if (await db.manga.get(ID))
                        await db.manga.update(ID, { coverUrl: pick(URLS), updatedAt: Date.now() })
                    const envelope = await exportDatabase()
                    expect(JSON.stringify(envelope)).not.toContain("fetchedFrom")
                    await importDatabase(envelope)
                } else if (op === 7) {
                    const id = await createBackup("pre-import")
                    if (await db.manga.get(ID)) await db.manga.update(ID, { coverUrl: pick(URLS) })
                    await restoreBackup(id)
                } else if (op === 8) {
                    const old = "older:manga:t"
                    await db.manga.put(row(old, pick(URLS)))
                    await db.sourceLinks.put(link(old))
                    const from = pick(URLS)
                    await db.covers.put({
                        mangaId: old,
                        blob: new Blob([`img:${from}`]),
                        cachedAt: Date.now() - 1000,
                        ...(random() < 0.6 ? { fetchedFrom: from } : {})
                    })
                    if (random() < 0.3) await db.covers.delete(ID)
                    const way = random()
                    const there = await db.manga.get(ID)
                    if (way < 0.4) await rekeyManga(old, row(ID, pick(URLS)), link(ID))
                    else if (way < 0.6) await moveMangaToNewAddress(old, row(ID, pick(URLS)), link(ID))
                    else if (there) await mergeMangaRecords(ID, [old])
                    else await removeManga(old)
                } else if (op === 9) {
                    up = random() < 0.75
                    await libraryHandlers["library:covers:backfill"]!(
                        { type: "library:covers:backfill", mangaId: ID } as never,
                        { sender: {} as never }
                    )
                } else if (op === 10) {
                    const cover = await db.covers.get(ID)
                    if (cover) {
                        const { fetchedFrom: _f, ...legacy } = cover
                        await db.covers.put(legacy)
                    }
                } else if (await db.manga.get(ID)) await removeManga(ID)
                for (const cover of await db.covers.toArray())
                    if (cover.fetchedFrom) expect(await cover.blob.text()).toBe(`img:${cover.fetchedFrom}`)
                me.manga = await db.manga.toArray()
                me.links = await db.sourceLinks.toArray()
                me.covers = await db.covers.toArray()
                me.chapters = await db.chapters.toArray()
            }
            expect(checked).toBeGreaterThan(0)
        }, 30_000)
    }
})

describe("overlapping captures", () => {
    it("with two addresses end on an image that the next capture corrects", async () => {
        let release!: () => void
        const slow = new Promise<void>(r => (release = r))
        mocks.fetchCoverBlob.mockImplementation(async (url: string) => {
            if (url === URLS[0]) await slow
            return new Blob([`img:${url}`])
        })
        const first = capture(URLS[0]!)
        await vi.waitFor(() => expect(mocks.fetchCoverBlob).toHaveBeenCalledTimes(1))
        await capture(URLS[1]!)
        release()
        await first
        await capture(URLS[1]!)
        expect(await (await db.covers.get(ID))!.blob.text()).toBe(`img:${URLS[1]}`)
    })
})
