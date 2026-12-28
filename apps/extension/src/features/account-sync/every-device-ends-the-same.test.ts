import "fake-indexeddb/auto"
import { appendFileSync } from "node:fs"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { FakeAccount, accountAnswer } from "../../test-support/fake-account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// Two or three devices act on one title and then sync, in seeded shuffled orders, with clocks apart. The order must
// not decide the outcome: every device and the account end with the same titles and values, the ones the reader's
// acts call for. Each scenario runs all its orders in one test. One marked `open` still ends wrong in some of them
// and names its ticket; its test starts to fail once every order is right, and the mark goes then. Every scenario runs
// against the account as it is today and against the one that keeps the time of every value, `openThere` being the mark
// of the second.
// With SYNC_ORDERS=200 and SYNC_ORDERS_FILE=<path> that many orders of each run and the file counts the wrong ones.

vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    resolveChapterUrl: vi.fn(),
    findSource: vi.fn(),
    listChaptersForSource: vi.fn()
}))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { sourceRegistry } = await import("@amr/sources")
const { _resetProtectedStoreForTests, getProtected, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { applyUpdateCheckResult, promoteDetectedManga, setMangaNote } = await import("../../core/repositories/library")
const { setChapterNumbers } = await import("../../core/repositories/titles")
const { createBackup, exportDatabase } = await import("../../core/repositories/backups")
const { getMovedTitles, getTombstones, recordNewId, toSyncItem } = await import("./account")
const { runAccountSync } = await import("./account-handlers")
const { answerRequest } = await import("../../background/dispatch")
const { libraryHandlers } = await import("../library/handlers")
const { readerHandlers } = await import("../on-page/handlers")
const { backgroundWorkSettled } = await import("../on-page/capture")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")
const { titleSourcesHandlers } = await import("../titles/handlers")
const { moveTitlesUnder } = await import("../sources")
const { resolveChapterUrl, findSource, listChaptersForSource } = await import("../sources/sources")

const START = 1_800_000_000_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
const SKEWS = [0, 300_000, -300_000]
const HANG_LIMIT_MS = 600_000
const MORE_ORDERS = Number(process.env["SYNC_ORDERS"] ?? 0)
const COUNTS = process.env["SYNC_ORDERS_FILE"]

// --- devices ------------------------------------------------------------------------------------------------

type Device = { name: string; stores: Record<string, unknown[]>; profile: unknown; storage: Record<string, unknown> }
type Row = Record<string, unknown>

let account: FakeAccount

const newDevice = (name: string, ...titles: LibraryManga[]): Device => ({
    name,
    stores: { manga: titles },
    profile: { token: "weeb_test_token", userId: "u1", invalid: false, lastPushAt: 0, lastSyncAt: 0, autoSync: true },
    storage: {}
})
const titlesOf = (device: Device) => device.stores["manga"] as LibraryManga[]

async function on<T>(device: Device, act: () => Promise<T>): Promise<T> {
    await db.transaction("rw", db.tables, async () => {
        for (const table of db.tables) {
            await table.clear()
            await table.bulkPut(device.stores[table.name] ?? [])
        }
    })
    await setProtected("account", device.profile)
    await fakeBrowser.storage.local.clear()
    await fakeBrowser.storage.local.set(device.storage)
    try {
        return await act()
    } finally {
        await backgroundWorkSettled()
        for (const table of db.tables) device.stores[table.name] = await table.toArray()
        device.profile = await getProtected("account")
        device.storage = await fakeBrowser.storage.local.get()
    }
}

const tick = (ms = 1000) => vi.setSystemTime(Date.now() + ms)

// An hour later than the act before, on a device whose clock is `skew` off. The account's own clock is right.
const anHourLater = <T>(skew: number, act: () => Promise<T>) => later(HOUR, skew, act)
let clockOff = 0
async function later<T>(ms: number, skew: number, act: () => Promise<T>): Promise<T> {
    tick(ms + skew)
    clockOff = skew
    try {
        return await act()
    } finally {
        clockOff = 0
        tick(-skew)
    }
}

async function sync(device: Device) {
    tick()
    const profile = await on(device, runAccountSync)
    expect(profile.syncProblem, `${device.name} sync`).toBeUndefined()
}

// Like it, but the connection is gone after that many pages of the pull.
async function syncBreaksAfter(pages: number, device: Device) {
    const pull = account.pull.bind(account)
    let left = pages
    account.pull = (cursor, client) => {
        if (left-- <= 0) throw new TypeError("offline")
        return pull(cursor, client)
    }
    await on(device, runAccountSync)
    account.pull = pull
}

async function syncTimes(times: number, ...devices: Device[]) {
    for (let i = 0; i < times; i++) for (const device of devices) await sync(device)
}

// Devices that hold the same synced titles.
async function sharing(names: readonly string[], ...titles: LibraryManga[]): Promise<Device[]> {
    const devices = names.map((name, i) => newDevice(name, ...(i === 0 ? titles : [])))
    await syncTimes(1, ...devices)
    return devices
}

// --- titles and acts ----------------------------------------------------------------------------------------

const chapterUrl = (id: string, n: number) => `https://demo.example/manga/${id}/ch-${n}`

function title(id: string, extra: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id,
        title: `Title ${id}`,
        normalizedTitle: `title ${id}`,
        sourceId: "demo",
        sourceMangaId: id,
        sourceUrl: `https://demo.example/manga/${id}`,
        mangaUrl: `https://demo.example/manga/${id}`,
        authors: [],
        status: "ongoing",
        addedAt: Date.now(),
        updatedAt: Date.now(),
        ...extra
    }
}

const SITE = "reader.example"
const DETECTED = `detected:${SITE}`
const HARBOR = `${SITE}:manga:harbor`
const HARBOR_DETECTED = `${DETECTED}:manga:harbor`
const seriesUrl = `https://${SITE}/manga/harbor`
const harborChapter = (n: number) => `${seriesUrl}/chapter-${n}`

const harbor = (sourceId: string, lastRead: number) =>
    title(`${sourceId}:manga:harbor`, {
        sourceId,
        sourceMangaId: "harbor",
        mangaUrl: seriesUrl,
        sourceUrl: harborChapter(lastRead),
        lastReadChapterNumber: lastRead,
        lastReadAt: Date.now()
    })

const isHarborChapter = (url: URL) => url.hostname === SITE && /^\/manga\/harbor\/chapter-/.test(url.pathname)
const adapter = {
    manifest: { id: SITE, name: "Reader", domains: [SITE] },
    match: (url: URL) => (isHarborChapter(url) ? "chapter" : "none"),
    parseMangaUrl: (url: URL) => (isHarborChapter(url) ? { sourceMangaId: "harbor", mangaUrl: seriesUrl } : undefined)
} as unknown as NonNullable<ReturnType<typeof findSource>>

async function withSiteAdded<T>(act: () => Promise<T>): Promise<T> {
    vi.mocked(findSource).mockImplementation(url => (url.hostname === SITE ? adapter : undefined))
    sourceRegistry.upsert(adapter)
    try {
        return await act()
    } finally {
        sourceRegistry.unregister(SITE)
        vi.mocked(findSource).mockReset()
    }
}

const send = (handlers: object, message: { type: string } & Row, sender: Row = {}) =>
    (handlers as Record<string, (request: unknown, ctx: unknown) => Promise<unknown>>)[message.type]!(message, {
        sender
    })

const rate = (device: Device, mangaId: string, rating: number) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:rate", mangaId, rating })))
const note = (device: Device, id: string, text: string) => on(device, () => (tick(), setMangaNote(id, text)))
const tag = (device: Device, mangaId: string, ...categories: string[]) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:categories", mangaId, categories })))
const hold = (device: Device, mangaId: string, onHold: boolean) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:hold", mangaId, onHold })))
const setStatus = (device: Device, mangaId: string, status: string) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:status", mangaId, status })))
const clearLibrary = (device: Device) => on(device, () => (tick(), send(libraryHandlers, { type: "library:clear" })))
const merge = (device: Device, primaryId: string, ...loserIds: string[]) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:merge", primaryId, loserIds })))
const remove = (device: Device, mangaId: string) =>
    on(device, async () => {
        tick()
        await send(libraryHandlers, { type: "library:remove", mangaId })
        await vi.waitFor(async () => expect((await getTombstones())[mangaId]).toBeDefined())
    })

// The fields a finished chapter writes.
const readTo = (device: Device, id: string, n: number) =>
    on(device, () => {
        tick()
        return db.manga.update(id, {
            lastReadChapterNumber: n,
            lastReadChapterUrl: chapterUrl(id, n),
            lastReadAt: Date.now(),
            updatedAt: Date.now()
        })
    })

// Harbor's chapter opened in a tab, on a device that has added the site or only detects it.
const openHarbor = (device: Device, siteAdded: boolean, n: number) => {
    const url = harborChapter(n)
    const open = () => {
        tick()
        const type = siteAdded ? "chapter:track" : "work:track-detected"
        return send(readerHandlers, { type, url }, { tab: { id: 10, url } })
    }
    return on(device, () => (siteAdded ? withSiteAdded(open) : open()))
}

// The site is added on the device: its detected titles move under it.
const addSite = (device: Device) =>
    on(device, () =>
        withSiteAdded(async () => {
            tick()
            const moves: [string, string][] = []
            await promoteDetectedManga(DETECTED, SITE, undefined, (from, to) => moves.push([from, to]))
            for (const [from, to] of moves) await recordNewId(from, to)
        })
    )

// Moves the title onto the series `other:manga:n`.
const RELINKED = "other:manga:n"
const relink = (device: Device, mangaId: string) =>
    on(device, () => {
        tick()
        const url = "https://other.example/manga/n/ch-1"
        vi.mocked(resolveChapterUrl).mockResolvedValueOnce({
            manga: {
                manga: { ...title(RELINKED), sourceId: undefined },
                sourceId: "other",
                sourceMangaId: "n",
                url: "https://other.example/manga/n"
            },
            chapter: { id: "other:chapter:n:1", mangaId: RELINKED, sourceId: "other", title: "Ch 1", url, sortKey: 1 },
            pages: []
        } as never)
        vi.mocked(findSource).mockReturnValue({ manifest: { id: "other" } } as never)
        return send(libraryHandlers, { type: "library:relink", mangaId, url })
    })

// The reader picks another site for the title.
const pickSite = (device: Device, mangaId: string, series = "p") =>
    on(device, () => {
        tick()
        const url = `https://other.example/manga/${series}/ch-1`
        vi.mocked(listChaptersForSource).mockResolvedValueOnce([
            { id: `other:chapter:${series}:1`, mangaId, sourceId: "other", title: "Ch 1", url, sortKey: 1 }
        ] as never)
        return send(libraryHandlers, {
            type: "library:switch",
            mangaId,
            sourceId: "other",
            sourceMangaId: series,
            mangaUrl: `https://other.example/manga/${series}`
        })
    })

const checkFindsChapter = (device: Device, mangaId: string, n: number) =>
    on(device, () => {
        tick()
        const listed = {
            id: `demo:chapter:${mangaId}:${n}`,
            mangaId,
            sourceId: "demo",
            title: `Ch ${n}`,
            url: chapterUrl(mangaId, n),
            sortKey: n
        }
        return applyUpdateCheckResult({
            mangaId,
            chapters: [listed],
            latest: listed,
            previousLatestChapterId: undefined,
            previousLatestChapterNumber: n - 1
        })
    })

const fileWith = async (device: Device, ...titles: LibraryManga[]) => {
    const file = await on(device, exportDatabase)
    return { ...file, data: { ...file.data, manga: titles } }
}
const importFile = (device: Device, envelope: unknown) =>
    on(device, () => (tick(), send(dataSyncSettingsHandlers, { type: "data:import", envelope, resolutions: {} })))
// Restores the last restore point made for that reason.
const goBack = (device: Device, reason: "auto" | "pre-import") =>
    on(device, async () => {
        tick()
        const point = (await db.backups.toArray()).filter(backup => backup.reason === reason).at(-1)!
        await send(dataSyncSettingsHandlers, { type: "data:backup:restore", id: point.id })
    })

// A title added from the catalog, on no site yet, and the same title on one.
const CATALOG = "anilist:manga:555"
const catalogTitle = (extra: Partial<LibraryManga> = {}): LibraryManga => {
    const { mangaUrl: _url, sourceMangaId: _series, ...row } = title(CATALOG)
    const address = { sourceId: "anilist.co", sourceUrl: "https://anilist.co/manga/555", manualTracking: true }
    return { ...row, anilistId: 555, ...address, ...extra }
}
const onSite = (extra: Partial<LibraryManga> = {}) =>
    title(CATALOG, { anilistId: 555, sourceMangaId: "d", mangaUrl: "https://demo.example/manga/d", ...extra })

// --- endings ------------------------------------------------------------------------------------------------

// A field on every device and on the account.
const everywhere = (id: string, field: string, ...devices: Device[]): unknown[] => [
    ...devices.map(device => {
        const row = titlesOf(device).find(manga => manga.id === id) as Row | undefined
        return row ? (row[field] ?? null) : "no title"
    }),
    account.live().has(id) ? (account.rows.get(id)![field] ?? null) : "no title"
]
// The titles on every device and on the account, without `y`, which only stands by.
const titlesEverywhere = (...devices: Device[]): string[][] =>
    [...devices.map(device => titlesOf(device).map(manga => manga.id)), [...account.live().keys()]].map(ids =>
        ids.filter(id => id !== "y").sort()
    )
const all = (values: unknown[], wanted: unknown) =>
    values.every(value => JSON.stringify(value) === JSON.stringify(wanted))

// The chapters of Harbor the device still has a read mark and a history entry of.
function harborRead(device: Device): Set<number> {
    const chapters = device.stores["chapters"] as { id: string; url: string }[]
    const numbers = new Map(chapters.map(({ id, url }) => [id, Number(/chapter-(\d+)$/.exec(url)?.[1])]))
    const of = (store: string) =>
        new Set((device.stores[store] as { chapterId: string }[]).map(row => numbers.get(row.chapterId)))
    const history = of("historyEvents")
    return new Set([...of("progress")].filter((n): n is number => n !== undefined && history.has(n)))
}

function rng(seed: number) {
    let t = seed >>> 0
    return () => {
        t = (t + 0x6d2b79f5) >>> 0
        let r = Math.imul(t ^ (t >>> 15), 1 | t)
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296
    }
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
    const out = [...items]
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1))
        ;[out[i], out[j]] = [out[j]!, out[i]!]
    }
    return out
}

async function startOver() {
    vi.setSystemTime(START)
    await db.delete()
    await db.open()
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    vi.spyOn(fakeBrowser.tabs, "query").mockResolvedValue([])
    vi.mocked(resolveChapterUrl).mockReset().mockRejectedValue(new Error("offline"))
    vi.mocked(findSource).mockReset()
    vi.mocked(listChaptersForSource).mockReset()
    account = new FakeAccount()
    account.now = () => Date.now() - clockOff
}

// The account takes the next push, but the device never hears back.
let losePush = false
beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    fetchMock.mockImplementation(async (input, init) => {
        if (losePush && init?.method === "POST") {
            losePush = false
            account.loseNextAnswer = true
        }
        if (init?.method === "POST") {
            const during = account.duringNextPush
            account.duringNextPush = undefined
            await during?.()
        }
        const answer = accountAnswer(account, new URL(String(input)), init)
        if (account.loseNextAnswer) {
            account.loseNextAnswer = false
            return new Response("{}", { status: 504 })
        }
        return new Response(JSON.stringify(answer ?? {}), { status: answer ? 200 : 404 })
    })
})
afterEach(() => {
    vi.useRealTimers()
})

const MANY = Array.from({ length: 16 }, (_, i) => i + 1)
type Ending = { right: boolean; ended: unknown }
type Orders = { open?: string; openThere?: string; orders?: readonly number[] }
const stopped: string[] = []

// `act` plays one order and answers how it ended. An order that breaks off counts as stopped, never as an ending.
type Act = (random: () => number, seed: number) => Promise<Ending>
function scenario(name: string, act: Act, { open, openThere, orders }: Orders = {}) {
    const [some, more] = [
        [1, 2, 3, 4],
        [1, 2, 3, 4, 5, 6, 7, 8]
    ]
    const were = { orders: orders ?? (open ? some : more) }
    play(name, act, 1, open === undefined ? were : { ...were, open })
    const there = { orders: orders ?? (openThere ? some : more) }
    play(`every value dated: ${name}`, act, 2, openThere === undefined ? there : { ...there, open: openThere })
}

function play(name: string, act: Act, rules: 1 | 2, { open, orders = [] }: Orders) {
    const seeds = MORE_ORDERS ? Array.from({ length: MORE_ORDERS }, (_, i) => i + 1) : orders
    const test = open ? it.fails : it
    test(
        open ? `${name} (${open})` : name,
        async () => {
            const wrong: unknown[] = []
            for (const seed of seeds) {
                await startOver()
                account.rules = rules
                const random = rng(seed)
                account.pageSize = 1 + Math.floor(random() * 3)
                try {
                    const { right, ended } = await act(random, seed)
                    if (!right) wrong.push({ seed, ended })
                } catch (error) {
                    stopped.push(`${name}, order ${seed}: ${String(error)}`)
                }
            }
            if (COUNTS) appendFileSync(COUNTS, `${wrong.length} of ${seeds.length} wrong: ${name}\n`)
            expect(wrong.map(w => JSON.stringify(w))).toEqual([])
        },
        HANG_LIMIT_MS
    )
}

// An account that keeps the time of every value takes longer notes.
function noteLimit(): number {
    const notes = account.rules === 2 ? 20_000 : 5000
    account.limits = { notes }
    return notes
}

const ends = (values: unknown[], wanted: unknown): Ending => ({ right: all(values, wanted), ended: values })

// --- scenarios ----------------------------------------------------------------------------------------------

describe("a removal on B and another act on A", () => {
    const kinds = {
        "a title added by hand": () => title("t", { lastReadChapterNumber: 2 }),
        "a title on a detected site": () => harbor(DETECTED, 2),
        "a title on an added site": () => harbor(SITE, 2)
    }
    for (const [kind, held] of Object.entries(kinds)) {
        for (const act of ["read", "rated"] as const) {
            for (const removedFirst of [true, false]) {
                const steps = removedFirst ? `removed, then ${act}: it stays` : `${act}, then removed: it goes`
                scenario(
                    `${kind} ${steps}`,
                    async (random, seed) => {
                        const { id, sourceId } = held()
                        const siteAdded = sourceId === SITE
                        const devices = await sharing(seed % 2 ? ["A", "B"] : ["A", "B", "C"], title("y"), held())
                        const [a, b] = devices as [Device, Device]
                        const skew = SKEWS[Math.floor(random() * 3)]!
                        const at = (device: Device, run: () => Promise<unknown>) =>
                            anHourLater(device === a ? skew : 0, run)
                        const syncs = (device: Device) =>
                            at(device, () => (siteAdded ? withSiteAdded(() => sync(device)) : sync(device)))
                        const onA = () =>
                            at(a, () =>
                                act === "rated"
                                    ? rate(a, id, 5)
                                    : id === "t"
                                      ? readTo(a, id, 9)
                                      : openHarbor(a, siteAdded, 9)
                            )
                        const onB = () => at(b, () => remove(b, id))
                        for (const step of removedFirst ? [onB, onA] : [onA, onB]) await step()
                        for (const device of shuffled(devices, random)) await syncs(device)
                        for (const device of [...devices, ...devices]) await syncs(device)
                        if (!removedFirst) return ends(titlesEverywhere(...devices), [])
                        return act === "rated"
                            ? ends(everywhere(id, "rating", ...devices), 5)
                            : ends(everywhere(id, "lastReadChapterNumber", ...devices), 9)
                    },
                    { open: act === "rated" && removedFirst ? "WEEB-77" : "WEEB-142" }
                )
            }
        }
    }

    for (const how of ["merged", "relinked"]) {
        scenario(
            `a title ${how} on A onto one B removed and C read further keeps the furthest reading`,
            async random => {
                const relinked = how === "relinked"
                const target = relinked ? RELINKED : "p"
                const devices = await sharing(
                    ["A", "B", "C"],
                    title(target, { ...(relinked ? { sourceId: "other" } : {}), lastReadChapterNumber: 5 }),
                    title("l", { lastReadChapterNumber: 7, rating: 4 })
                )
                const [a, b, c] = devices as [Device, Device, Device]
                await readTo(c, target, 60)
                await remove(b, target)
                await (relinked ? relink(a, "l") : merge(a, target, "l"))
                await syncTimes(1, ...shuffled(devices, random))
                await syncTimes(2, ...devices)
                return ends(everywhere(target, "lastReadChapterNumber", ...devices), 60)
            },
            { open: "WEEB-77" }
        )
    }

    scenario(
        "removed and added again on B with a new note, rated on A meanwhile, keeps the new note",
        async random => {
            const [a, b] = (await sharing(
                ["A", "B"],
                title("x", { notes: "old", rating: 2, lastReadChapterNumber: 9 }),
                title("y")
            )) as [Device, Device]
            await remove(b, "x")
            const addAgain = async () => {
                await on(b, () => (tick(), db.manga.put(title("x"))))
                await note(b, "x", "typed on B")
            }
            for (const step of shuffled([addAgain, () => rate(a, "x", 5)], random)) await step()
            await syncTimes(1, ...shuffled([a, b], random))
            await syncTimes(2, a, b)
            const ratings = everywhere("x", "rating", a, b)
            const notes = ends(everywhere("x", "notes", a, b), "typed on B")
            return { right: notes.right && all(ratings, ratings[0]), ended: [notes.ended, ratings] }
        },
        { open: "WEEB-113" }
    )

    scenario(
        "a library cleared on A is gone everywhere, also what B read after it",
        async random => {
            const [a, b] = (await sharing(["A", "B"], title("x"), title("z"))) as [Device, Device]
            await clearLibrary(a)
            await readTo(b, "z", 7)
            await syncTimes(1, ...shuffled([a, b], random))
            await syncTimes(2, a, b)
            return ends(titlesEverywhere(a, b), [])
        },
        { open: "no ticket yet", orders: [5, 6, 7, 8, 9] }
    )
})

// C sets a title back by a clock half a minute ahead and everyone hears of it. A goes on from there, and hears its own row
// again. Then a device sends the same reset once more: C, whose first message got no answer, or B, which lost what the
// account had shown it.
describe("what came after a reset by a clock half a minute ahead", () => {
    const AHEAD = 30_000
    const values = {
        "chapter read": ["lastReadChapterNumber", "progressResetAt"],
        "newest chapter": ["latestChapterNumber", "latestResetAt"]
    } as const
    const goesOn =
        (what: keyof typeof values, offA: readonly number[]): Act =>
        async (random, seed) => {
            const [field, reset] = values[what]
            const devices = await sharing(["A", "B", "C"], title("x", { [field]: 9 }), title("y"))
            const [a, b, c] = devices as [Device, Device, Device]
            const off = offA[Math.floor(random() * offA.length)]!
            const at = (device: Device, act: () => Promise<unknown>) =>
                later(1000, device === c ? AHEAD : device === a ? off : 0, act)
            const sets = (device: Device, number: number, isReset = false) =>
                on(device, () => {
                    const now = Date.now()
                    const read = what === "chapter read" ? { lastReadAt: now } : {}
                    return db.manga.update("x", {
                        [field]: number,
                        ...read,
                        ...(isReset ? { [reset]: now } : {}),
                        updatedAt: now
                    })
                })
            await at(c, async () => {
                await sets(c, 5, true)
                losePush = seed % 2 === 0
                await on(c, runAccountSync)
                losePush = false
            })
            for (const device of shuffled([a, b], random)) await at(device, () => sync(device))
            await at(a, () => sets(a, 6))
            for (let i = 0; i < 2; i++) await at(a, () => sync(a))
            if (seed % 2) b.stores["syncShadow"] = []
            const sender = seed % 2 ? b : c
            await at(sender, () => sync(sender))
            for (let i = 0; i < 2; i++)
                for (const device of shuffled(devices, random)) await at(device, () => sync(device))
            return ends(everywhere("x", field, ...devices), 6)
        }
    const [ANY, orders] = [[0, AHEAD], MANY]
    for (const what of ["chapter read", "newest chapter"] as const) {
        play(`the ${what} stays`, goesOn(what, ANY), 2, { orders })
    }
    play("the newest chapter stays on the account of today", goesOn("newest chapter", ANY), 1, { orders })
    play("the chapter read by a clock as far ahead stays there", goesOn("chapter read", [AHEAD]), 1, { orders })
    play("the chapter read by a clock that is right stays there", goesOn("chapter read", [0]), 1, {
        orders,
        open: "the account of today takes it as read before the reset"
    })
})

// B sets a title back by a clock that is ahead, and A by its own right after it heard of that: the later one stands.
describe("a chapter set back right after another device with a clock ahead did so", () => {
    const setsBack =
        (typed: "lastReadChapterNumber" | "latestChapterNumber"): Act =>
        async (random, seed) => {
            const devices = await sharing(["A", "B", "C"], title("x", { [typed]: 9 }), title("y"))
            const [a, b, c] = devices as [Device, Device, Device]
            const off = [2, 30, 59, 7200][seed % 4]! * 1000
            const [behind, ahead] = seed % 3 === 0 ? [-off, 0] : [0, off]
            const at = (device: Device, act: () => Promise<unknown>) =>
                later(500, device === a ? behind : device === b ? ahead : 0, act)
            const sets = (device: Device, number: number) =>
                at(device, () => on(device, () => setChapterNumbers("x", { [typed]: number })))
            await sets(b, 5)
            for (const device of [b, a, ...(random() < 0.5 ? [c] : [])]) await at(device, () => sync(device))
            await sets(a, 3)
            for (let i = 0; i < 3; i++)
                for (const device of shuffled(devices, random)) await at(device, () => sync(device))
            return ends(everywhere("x", typed, ...devices), 3)
        }
    scenario("ends where it was set last", setsBack("lastReadChapterNumber"), { orders: MANY })
    scenario("lists what was set last", setsBack("latestChapterNumber"), { orders: MANY })

    // An older version left the account with resets of a day from now, which it takes for the time of their last write.
    const onLateRow =
        (typed: "lastReadChapterNumber" | "latestChapterNumber"): Act =>
        async random => {
            const [a, b] = (await sharing(["A", "B"], title("x", { [typed]: 9 }))) as [Device, Device]
            await syncTimes(1, a, b)
            const late = Date.now() + DAY
            const held = {
                ...account.rows.get("x")!,
                progressResetAt: late,
                latestResetAt: late,
                clientUpdatedAt: late
            }
            account.rows.set("x", { ...held, ...{ updatedAt: Date.now() }, seq: ++account.seq })
            await syncTimes(1, ...shuffled([a, b], random))
            for (const number of [7, 5, 3]) {
                const device = random() < 0.5 ? a : b
                await on(device, () => (tick(), setChapterNumbers("x", { [typed]: number })))
                await syncTimes(1, device, ...shuffled([a, b], random))
            }
            return ends(everywhere("x", typed, a, b), 3)
        }
    // C sets it back and gets no answer. A hears of it, goes on, and then C sends its message again.
    const goesOnAfterLostAnswer =
        (typed: "lastReadChapterNumber" | "latestChapterNumber"): Act =>
        async (random, seed) => {
            const devices = await sharing(["A", "B", "C"], title("x", { [typed]: 9 }))
            const [a, , c] = devices as [Device, Device, Device]
            await syncTimes(1, ...devices)
            // Not C hours behind on such a row as well: what it sends is cut to a new time each time.
            const isLate = seed % 2 === 1
            const off = [0, 30, 7200, isLate ? 0 : -7200][Math.floor(random() * 4)]! * 1000
            if (isLate) {
                const late = Date.now() + DAY
                const held = { ...account.rows.get("x")!, progressResetAt: late, latestResetAt: late }
                account.rows.set("x", { ...held, ...{ updatedAt: Date.now() }, seq: ++account.seq })
                await syncTimes(1, ...shuffled(devices, random))
            }
            const between = [1000, 20_000, 200_000][seed % 3]!
            const at = (device: Device, act: () => Promise<unknown>) => later(between, device === c ? off : 0, act)
            await at(c, async () => {
                await on(c, () => setChapterNumbers("x", { [typed]: 5 }))
                losePush = true
                await on(c, runAccountSync)
                losePush = false
            })
            await at(a, () => sync(a))
            await at(a, () => on(a, () => setChapterNumbers("x", { [typed]: 6 })))
            await at(a, () => sync(a))
            for (let i = 0; i < 2; i++)
                for (const device of [c, ...shuffled(devices, random)]) await at(device, () => sync(device))
            return ends(everywhere("x", typed, ...devices), 6)
        }
    play("what was read after it stays when it is sent again", goesOnAfterLostAnswer("lastReadChapterNumber"), 2, {
        orders: MANY
    })
    play("what was listed after it stays when it is sent again", goesOnAfterLostAnswer("latestChapterNumber"), 2, {
        orders: MANY
    })

    // All held a reset by a right clock. Then that of A falls two hours behind, so what the others reset since has not come
    // yet there.
    scenario("ends the same everywhere, and quiet, once a clock has fallen behind", async random => {
        const devices = await sharing(["A", "B", "C"], title("x", { lastReadChapterNumber: 9 }))
        const [a, b, c] = devices as [Device, Device, Device]
        await on(b, () => (tick(), setChapterNumbers("x", { lastReadChapterNumber: 8 })))
        await syncTimes(2, ...devices)
        const at = (device: Device, act: () => Promise<unknown>) => later(5000, device === a ? -2 * HOUR : 0, act)
        const syncAll = async () => {
            for (const device of shuffled(devices, random)) await at(device, () => sync(device))
        }
        const setBack = (device: Device, n: number) =>
            at(device, () => on(device, () => setChapterNumbers("x", { lastReadChapterNumber: n })))
        await setBack(a, 6)
        await syncAll()
        await setBack(c, 5)
        await syncAll()
        await setBack(a, 3)
        await syncAll()
        await setBack(a, 1)
        await syncAll()
        await at(b, () => readTo(b, "x", 2))
        for (let i = 0; i < 3; i++) await syncAll()
        const { seq } = account
        await syncAll()
        const ended = [...everywhere("x", "lastReadChapterNumber", ...devices), account.seq - seq]
        return { right: ended.join() === "2,2,2,2,0", ended }
    })

    scenario("ends where it was set last on a row of the day after", onLateRow("lastReadChapterNumber"))
    scenario("lists what was set last on a row of the day after", onLateRow("latestChapterNumber"))
})

// All devices are synced before each step, so nothing but the clock can be in the way.
describe("a title on A, whose clock is hours behind, that another device used a moment ago", () => {
    const startSynced = async (random: () => number, seed: number) => {
        const names = seed % 2 ? ["A", "B"] : ["A", "B", "C"]
        const devices = await sharing(names, title("y"), title("x", { lastReadChapterNumber: 2 }))
        const [a, b] = devices as [Device, Device]
        const onA = (act: () => Promise<unknown>) => {
            const behind = -HOUR * (2 + Math.floor(random() * 5))
            return anHourLater(behind, act)
        }
        const syncs = (device: Device) => (device === a ? onA(() => sync(a)) : sync(device))
        const settle = async () => {
            for (let i = 0; i < 2; i++) for (const device of shuffled(devices, random)) await syncs(device)
        }
        return { a, b, devices, onA, settle }
    }

    scenario("is gone everywhere once A removes it", async (random, seed) => {
        const { a, b, devices, onA, settle } = await startSynced(random, seed)
        await readTo(b, "x", 5)
        await sync(b)
        await onA(() => sync(a))
        await onA(() => remove(a, "x"))
        await settle()
        return ends(titlesEverywhere(...devices), [])
    })

    scenario("stays when A adds it again after B removed it", async (random, seed) => {
        const { a, b, devices, onA, settle } = await startSynced(random, seed)
        await remove(b, "x")
        await sync(b)
        await onA(() => sync(a))
        await onA(() => on(a, () => db.manga.put(title("x", { lastReadChapterNumber: 1 }))))
        await settle()
        return ends(titlesEverywhere(...devices), ["x"])
    })

    scenario("is gone everywhere once B removes it", async (random, seed) => {
        const { a, b, devices, onA, settle } = await startSynced(random, seed)
        await onA(() => sync(a))
        await remove(b, "x")
        await sync(b)
        await onA(() => sync(a))
        const { right } = ends(titlesEverywhere(a, b), [])
        await settle()
        const { right: isGone, ended } = ends(titlesEverywhere(...devices), [])
        return { right: right && isGone, ended }
    })

    scenario("stays with what B read when A removes it without having heard of that", async (random, seed) => {
        const { a, b, devices, onA, settle } = await startSynced(random, seed)
        await onA(() => sync(a))
        await readTo(b, "x", 5)
        await sync(b)
        await onA(() => remove(a, "x"))
        await settle()
        return ends(everywhere("x", "lastReadChapterNumber", ...devices), 5)
    })

    scenario("has what A gives it after hearing of what B gave it", async (random, seed) => {
        const { a, b, devices, onA, settle } = await startSynced(random, seed)
        await rate(b, "x", 5)
        await note(b, "x", "theirs")
        await setStatus(b, "x", "paused")
        await sync(b)
        await onA(() => sync(a))
        await onA(() => rate(a, "x", 2))
        await onA(() => on(a, () => setMangaNote("x", undefined)))
        await onA(() => setStatus(a, "x", "dropped"))
        await settle()
        const ended = ["rating", "notes", "readingStatus"].map(name => everywhere("x", name, ...devices))
        const wanted = [2, null, "dropped"]
        return { right: ended.every((values, i) => values.every(value => (value || null) === wanted[i])), ended }
    })
})

describe("a detected title B removes while A, which has not heard of it, adds its site", () => {
    const removedThenAdded = async (random: () => number, seed: number, onA?: (a: Device) => Promise<unknown>) => {
        const set = { rating: 2, notes: "ours", categories: ["shelf"] }
        const held = { ...harbor(DETECTED, 9), ...(seed % 2 ? set : {}) }
        const devices = await sharing(seed % 3 ? ["A", "B"] : ["A", "B", "C"], title("y"), held)
        const [a, b, ...others] = devices as [Device, Device, ...Device[]]
        const syncs = (device: Device) => (device === a ? withSiteAdded(() => sync(device)) : sync(device))
        const removes = async () => {
            await remove(b, HARBOR_DETECTED)
            if (random() < 0.5) await sync(b)
        }
        for (const step of shuffled([removes, () => addSite(a)], random)) {
            tick(HOUR)
            await step()
        }
        if (onA) await onA(a)
        await syncs(b)
        for (const device of [...shuffled([a, ...others], random), ...devices, ...devices]) await syncs(device)
        return devices
    }

    scenario(
        "is gone everywhere",
        async (random, seed) => {
            const devices = await removedThenAdded(random, seed)
            const { seq } = account
            await withSiteAdded(() => sync(devices[0]!))
            const ended = titlesEverywhere(...devices)
            return { right: all(ended, []) && account.seq === seq, ended }
        },
        { orders: Array.from({ length: 12 }, (_, i) => i) }
    )

    // The account has one time for each title, and for the old one that is the move's by now. Were the title removed under
    // its new id as well, a third device that read it between the removal and the move would lose it. So it comes back.
    // An account that dates every value knows of such a read: then it is back with that one and gone without.
    scenario("is back with all its values when A had sent the move first", async (random, seed) => {
        const set = { rating: 2, notes: "ours", categories: ["shelf"] }
        const names = seed % 3 ? ["A", "B"] : ["A", "B", "C"]
        const isReadSince = names.length === 3 && seed % 2 === 0
        const devices = await sharing(names, title("y"), { ...harbor(DETECTED, 9), ...set })
        const [a, b, ...others] = devices as [Device, Device, ...Device[]]
        const syncs = (device: Device) => (device === a ? withSiteAdded(() => sync(device)) : sync(device))
        for (const step of shuffled([() => remove(b, HARBOR_DETECTED), () => addSite(a)], random)) {
            tick(HOUR)
            await step()
        }
        if (isReadSince) {
            tick(HOUR)
            await readTo(others[0]!, HARBOR_DETECTED, 10)
            if (random() < 0.5) await sync(others[0]!)
        }
        await syncs(a)
        for (const device of [...shuffled([b, ...others], random), ...devices, ...devices]) await syncs(device)
        const ended = [
            titlesEverywhere(...devices),
            ...Object.keys(set).map(field => everywhere(HARBOR, field, ...devices)),
            everywhere(HARBOR, "lastReadChapterNumber", ...devices)
        ]
        const isGone = account.rules === 2 && !isReadSince
        const wanted = [[HARBOR], ...Object.values(set), isReadSince ? 10 : 9]
        const right = isGone ? all(ended[0]!, []) : ended.every((values, i) => all(values, wanted[i]))
        return { right, ended }
    })

    const uses = {
        rated: { act: (a: Device) => rate(a, HARBOR, 5), field: "rating", value: 5 },
        "read on": { act: (a: Device) => openHarbor(a, true, 12), field: "lastReadChapterNumber", value: 12 },
        "given a note": { act: (a: Device) => note(a, HARBOR, "mine"), field: "notes", value: "mine" },
        "given a tag": { act: (a: Device) => tag(a, HARBOR, "mine"), field: "categories", value: ["mine"] }
    }
    for (const [name, { act, field, value }] of Object.entries(uses)) {
        scenario(
            `stays once it was ${name} there`,
            async (random, seed) => {
                const devices = await removedThenAdded(random, seed, act)
                return ends(everywhere(HARBOR, field, ...devices), value)
            },
            { orders: [1, 2, 3, 6] }
        )
    }
})

describe("a detected title moves under its site", () => {
    scenario("removed on A, read again there and moved before A syncs starts over everywhere", async random => {
        const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 8))) as [Device, Device]
        await addSite(b)
        const syncB = () => withSiteAdded(() => sync(b))
        for (const step of [syncB, () => sync(a), syncB]) await step()
        await remove(a, HARBOR)
        await openHarbor(a, false, 2)
        await addSite(a)
        const syncA = () => withSiteAdded(() => sync(a))
        for (const step of [...shuffled([syncA, syncB], random), syncA, syncB, syncA, syncB]) await step()
        return ends(everywhere(HARBOR, "lastReadChapterNumber", a, b), 2)
    })
    for (const isAddedOnB of [false, true]) {
        const act: Act = async random => {
            const first = { ...harbor(DETECTED, 8), rating: 5 }
            const [a, b] = (await sharing(["A", "B"], title("y"), first)) as [Device, Device]
            await remove(a, HARBOR_DETECTED)
            await openHarbor(a, false, 2)
            await addSite(a)
            if (isAddedOnB) await addSite(b)
            const syncA = () => withSiteAdded(() => sync(a))
            const syncB = () => (isAddedOnB ? withSiteAdded(() => sync(b)) : sync(b))
            for (const step of [...shuffled([syncA, syncB], random), syncA, syncB, syncA, syncB]) await step()
            const ended = ["lastReadChapterNumber", "rating"].map(field => everywhere(HARBOR, field, a, b))
            return { right: all(ended[0]!, 2) && ended[1]!.every(value => value == null), ended }
        }
        // With one time for a whole title, B adding the site is a later change of it than the removal.
        scenario(
            `removed on A, read again there and moved before the account hears of it starts over${isAddedOnB ? ", also when B added the site" : ""}`,
            act,
            isAddedOnB ? { open: "WEEB-142" } : {}
        )
    }
    for (const start of ["never synced", "synced before"]) {
        for (const both of [false, true]) {
            scenario(
                `both devices read it, ${start}, ${both ? "both add" : "one adds"} the site: position, marks and history stay`,
                async random => {
                    const synced = start === "synced before"
                    const [a, b] = (
                        synced
                            ? await sharing(["A", "B"], title("y"), harbor(DETECTED, 1))
                            : [newDevice("A"), newDevice("B")]
                    ) as [Device, Device]
                    const skew = SKEWS[Math.floor(random() * 3)]!
                    const added = new Set<Device>()
                    const at = (device: Device, run: () => Promise<unknown>) =>
                        anHourLater(device === a ? skew : 0, run)
                    const syncs = (device: Device) =>
                        at(device, () => (added.has(device) ? withSiteAdded(() => sync(device)) : sync(device)))
                    const reads = new Map<Device, number[]>([
                        [a, []],
                        [b, []]
                    ])
                    const reads2to11 = shuffled([2, 3, 4, 5, 6, 7, 8, 9, 10, 11], random)
                    const reading = (device: Device, n: number) => () =>
                        at(device, async () => {
                            await openHarbor(device, added.has(device), n)
                            reads.get(device)!.push(n)
                        })
                    const adding = (device: Device) => () =>
                        at(device, () => {
                            added.add(device)
                            return addSite(device)
                        })
                    const steps = [
                        ...[a, a, b, b].map((device, i) => reading(device, reads2to11[i]!)),
                        adding(a),
                        ...(both ? [adding(b)] : []),
                        ...(synced ? [() => syncs(a), () => syncs(b)] : [])
                    ]
                    for (const step of shuffled(steps, random)) await step()
                    for (const device of shuffled([a, b], random)) await syncs(device)
                    for (const device of [a, b, a, b, a, b]) await syncs(device)
                    const furthest = Math.max(...reads2to11.slice(0, 4))
                    const position = everywhere(HARBOR, "lastReadChapterNumber", a, b)
                    const ids = titlesEverywhere(a, b)
                    const lost = [a, b].flatMap(device => {
                        const kept = harborRead(device)
                        return reads.get(device)!.filter(n => !kept.has(n))
                    })
                    return {
                        right: all(position, furthest) && all(ids, [HARBOR]) && lost.length === 0,
                        ended: { furthest, position, ids, lost }
                    }
                }
            )
        }
    }

    for (const when of ["after", "before"]) {
        scenario(
            `a rating B gave its detected copy ${when} the move on A stands`,
            async random => {
                const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 5))) as [Device, Device]
                const skew = SKEWS[Math.floor(random() * 3)]!
                const syncA = () => anHourLater(skew, () => withSiteAdded(() => sync(a)))
                const syncB = () => anHourLater(0, () => sync(b))
                await anHourLater(skew, () => rate(a, HARBOR_DETECTED, 2))
                const rates = () => anHourLater(0, () => rate(b, HARBOR_DETECTED, 4))
                const moves = () => anHourLater(skew, () => addSite(a))
                const [first, second] = when === "after" ? [moves, rates] : [rates, moves]
                await first()
                if (when === "after" && random() < 0.4) await syncA()
                await second()
                for (const step of shuffled([syncA, syncB], random)) await step()
                for (const step of [syncA, syncB, syncA, syncB, syncA, syncB]) await step()
                const ratings = ends(everywhere(HARBOR, "rating", a, b), 4)
                const ids = titlesEverywhere(a, b)
                return { right: ratings.right && all(ids, [HARBOR]), ended: [ratings.ended, ids] }
            },
            when === "before" ? { open: "WEEB-143" } : {}
        )
    }

    scenario("the note B changes stands, also where both have added the site", async (random, seed) => {
        const held = { ...harbor(DETECTED, 3), notes: "one\n\ntwo" }
        const [a, b] = (await sharing(["A", "B"], title("y"), held)) as [Device, Device]
        const text = seed % 2 ? "two" : "three"
        const syncs = (device: Device) => withSiteAdded(() => sync(device))
        const change = () => {
            const moved = titlesOf(b).some(({ id }) => id === HARBOR)
            return note(b, moved ? HARBOR : HARBOR_DETECTED, text)
        }
        for (const step of shuffled([() => addSite(a), () => addSite(b), change], random)) await step()
        for (const device of shuffled([a, b], random)) await syncs(device)
        for (const device of [a, b, a, b]) await syncs(device)
        return ends(everywhere(HARBOR, "notes", a, b), text)
    })

    // The note before, and what the reader makes of it: a first one, more of it, another, a paragraph less, none.
    const noteChanges = [
        [undefined, "mine"],
        ["old", "old and new"],
        ["old", "quite another"],
        ["old\n\nmore", "old"],
        ["old", ""]
    ] as const
    const idOn = (device: Device) =>
        [HARBOR, HARBOR_DETECTED].find(id => titlesOf(device).some(row => row.id === id)) ?? "gone"
    const writeNote = (device: Device, text: string) =>
        on(device, () => (tick(), send(libraryHandlers, { type: "library:note", mangaId: idOn(device), note: text })))
    const withNote = async (before: string | undefined) =>
        (await sharing(["A", "B"], title("y"), {
            ...harbor(DETECTED, 3),
            ...(before ? { notes: before } : {})
        })) as [Device, Device]
    const endsWithNote = (devices: Device[], text: string, id = HARBOR) =>
        ends(
            everywhere(id, "notes", ...devices).map(value => value || null),
            text || null
        )
    const orders = noteChanges.flatMap((_, i) => [i, i + 5, i + 10, i + 15])

    scenario(
        "a note B changes before A's sync shows the move ends the same on both",
        async (random, seed) => {
            const [before, text] = noteChanges[seed % 5]!
            const [a, b] = await withNote(before)
            const syncs = (device: Device) => withSiteAdded(() => sync(device))
            const written = async () => {
                await writeNote(b, text)
                await sync(b)
            }
            for (const step of shuffled([() => addSite(a), written], random)) await step()
            const movesToo = random()
            if (movesToo < 0.4) await addSite(b)
            await syncs(a)
            if (movesToo > 0.6) await addSite(b)
            await syncTimes(1, b)
            for (const device of [a, b, a, b]) await (movesToo > 0.4 && movesToo < 0.6 ? sync(device) : syncs(device))
            return endsWithNote([a, b], text)
        },
        { orders }
    )

    scenario("a note taken over from the old id leaves the later of two ratings", async (random, seed) => {
        const [before, text] = noteChanges[seed % 5]!
        const [a, b] = await withNote(before)
        await rate(b, HARBOR_DETECTED, 4)
        await addSite(b)
        for (const step of shuffled([() => rate(a, HARBOR_DETECTED, 2), () => writeNote(a, text)], random)) await step()
        await sync(a)
        for (const device of [b, a, b]) await withSiteAdded(() => sync(device))
        const ratings = everywhere(HARBOR, "rating", a, b)
        const { right, ended } = endsWithNote([a, b], text)
        return { right: right && all(ratings, 2), ended: [ratings, ended] }
    })

    // B moved the title too, but the removal of the old id did not go out. C wrote its note there after B rated.
    scenario("a note C wrote under the old id does not make an older rating of A the later one", async random => {
        const [a] = (await sharing(["A"], title("y"), harbor(DETECTED, 5))) as [Device]
        await addSite(a)
        await rate(a, HARBOR, 2)
        const { seq: _seq, ...held } = account.rows.get(HARBOR_DETECTED)!
        tick()
        const byB = { ...held, clientId: HARBOR, sourceId: SITE, rating: 5, clientUpdatedAt: Date.now() }
        tick()
        const byC = { clientId: HARBOR_DETECTED, patch: true, notes: "from C", clientUpdatedAt: Date.now() }
        for (const row of shuffled([byB, byC], random)) account.apply([row] as never)
        for (let i = 0; i < 3; i++) await withSiteAdded(() => sync(a))
        const ended = [everywhere(HARBOR, "rating", a), everywhere(HARBOR, "notes", a), titlesEverywhere(a)]
        return { right: ended.every((held, i) => all(held, [5, "from C", [HARBOR]][i])), ended }
    })

    scenario(
        "a note A changes after it added the site stands when B adds the site later",
        async (random, seed) => {
            const [before, text] = noteChanges[seed % 5]!
            const [a, b] = await withNote(before)
            const syncs = (device: Device) => withSiteAdded(() => sync(device))
            if (random() < 0.3) await addSite(b)
            await addSite(a)
            if (random() < 0.7) await syncs(a)
            await writeNote(a, text)
            await syncs(a)
            if (titlesOf(b).some(({ id }) => id === HARBOR_DETECTED)) await addSite(b)
            for (const device of [b, a, b, a]) await syncs(device)
            return endsWithNote([a, b], text)
        },
        { orders }
    )

    scenario(
        "a note B wrote stays when a device on 0.35.3 that never saw it moves the title",
        async (random, seed) => {
            const [before, text] = noteChanges[seed % 4]!
            const [a, b] = await withNote(before)
            const syncs = (device: Device) => withSiteAdded(() => sync(device))
            await writeNote(b, text)
            await sync(b)
            const adds = [
                () => addSite(b),
                async () => {
                    tick()
                    const at = { clientUpdatedAt: Date.now() }
                    const { seq: _seq, ...held } = account.rows.get(HARBOR_DETECTED)!
                    const moved = { ...held, clientId: HARBOR, sourceId: SITE, notes: before ?? null, ...at }
                    account.apply([
                        moved,
                        { clientId: HARBOR_DETECTED, title: "x", normalizedTitle: "x", deleted: true, ...at }
                    ])
                }
            ]
            for (const step of shuffled(adds, random)) await step()
            for (const device of [b, a, b]) await syncs(device)
            return endsWithNote([b], text)
        },
        { orders }
    )

    scenario("a note C cleared after A moved the title stays cleared when B adds the site later", async random => {
        const devices = await sharing(["A", "B", "C"], title("y"), { ...harbor(DETECTED, 3), notes: "old" })
        const [a, b, c] = devices as [Device, Device, Device]
        const syncs = (device: Device) => (device === c ? sync(c) : withSiteAdded(() => sync(device)))
        await addSite(a)
        for (const device of [a, c]) await syncs(device)
        await writeNote(c, "")
        await syncs(c)
        if (random() < 0.5) await syncs(a)
        await addSite(b)
        for (const device of shuffled(devices, random)) await syncs(device)
        for (const device of [...devices, ...devices]) await syncs(device)
        return endsWithNote(devices, "")
    })

    // What each device makes of the note "old" before it knows of the other's change, and how the two end together.
    const bothChange = [
        ["", "mine", "mine"],
        ["old\n\none", "old\n\ntwo", "old\n\none\n\ntwo"],
        ["another", "", "another"],
        ["", "", ""]
    ] as const
    scenario(
        "of two changes to a note on devices that both add the site, none is lost",
        async (random, seed) => {
            const [first, second, text] = bothChange[seed % 4]!
            const devices = shuffled(await withNote("old"), random)
            const [a, b] = devices as [Device, Device]
            const syncs = (device: Device) => withSiteAdded(() => sync(device))
            const acts = (device: Device, note: string) =>
                shuffled([() => writeNote(device, note), () => addSite(device)], random)
            const [onA, onB] = [acts(a, first), acts(b, second)]
            // A may sync at any time after its change, B only once it has done both.
            while (onA.length + onB.length > 0) {
                const next = onB.length === 0 || (onA.length > 0 && random() < 0.5) ? onA : onB
                await next.shift()!()
                const { id, notes = "" } = titlesOf(a).find(row => row.id !== "y")!
                if (next === onA && notes === first && random() < 0.5) await (id === HARBOR ? syncs(a) : sync(a))
            }
            for (const device of shuffled(devices, random)) await syncs(device)
            for (const device of [a, b, a, b]) await syncs(device)
            return endsWithNote(devices, text)
        },
        { orders: Array.from({ length: 24 }, (_, i) => i) }
    )

    scenario(
        "a note cleared and synced before A or C adds the site stays cleared when B adds it later",
        async random => {
            const devices = await sharing(["A", "B", "C"], title("y"), { ...harbor(DETECTED, 3), notes: "old" })
            const [a, b, c] = devices as [Device, Device, Device]
            const syncs = (device: Device) => withSiteAdded(() => sync(device))
            await writeNote(a, "")
            await syncTimes(1, a, c)
            const mover = random() < 0.5 ? a : c
            await addSite(mover)
            await syncs(mover)
            await addSite(b)
            for (const device of shuffled([b, mover], random)) await syncs(device)
            for (const device of [b, mover, b, mover]) await syncs(device)
            return endsWithNote([b, mover], "")
        }
    )

    // The note A's restore point holds, whether the account had it by then, and the last one, written since.
    const sinceThePoint = [
        ["", false, "last"],
        ["first", false, "last"],
        ["first", true, "last"],
        ["first", true, ""]
    ] as const
    scenario(
        "a note from after a restore point stands when A goes back to that point, whoever adds the site then",
        async (random, seed) => {
            const [earlier, sent, last] = sinceThePoint[seed % 4]!
            const [a, b] = await withNote(undefined)
            if (earlier) await writeNote(a, earlier)
            if (sent) await syncTimes(1, a, b)
            const reason = random() < 0.5 ? "auto" : "pre-import"
            if (reason === "auto") await on(a, () => createBackup(reason))
            else await importFile(a, await fileWith(a, title("imported")))
            if (earlier) await writeNote(a, "second")
            await syncTimes(1, a, b)
            const writer = random() < 0.5 ? a : b
            await writeNote(writer, last)
            await sync(writer)
            if (random() < 0.7) await syncTimes(1, a, b)

            const adders = random() < 0.2 ? [] : random() < 0.25 ? [a] : [a, b]
            const siteAdded = new Set<Device>()
            const adds = (device: Device) => async () => {
                if (!adders.includes(device) || siteAdded.has(device)) return
                await addSite(device)
                siteAdded.add(device)
            }
            const syncs = (device: Device) => (siteAdded.has(device) ? withSiteAdded(() => sync(device)) : sync(device))
            if (random() < 0.3) await adds(b)()
            if (random() < 0.5) await syncs(b)
            await goBack(a, reason)
            const rates = async () => (random() < 0.3 ? await rate(a, idOn(a), 4) : undefined)
            for (const act of shuffled([rates, adds(a), adds(b)], random)) await act()
            for (const device of shuffled([a, b], random)) await syncs(device)
            for (const device of [a, b, a, b]) await syncs(device)
            return endsWithNote([a, b], last, adders.length > 0 ? HARBOR : HARBOR_DETECTED)
        },
        { orders: Array.from({ length: 24 }, (_, i) => i) }
    )

    // What A writes before the point and after it, and once it went back to it. The account knows only "old".
    const writtenOnA = [
        ["mine", "", undefined, "mine"],
        [undefined, "second", "", ""],
        [undefined, "second", "mine", "mine"],
        ["mine", "second", "old", "old"]
    ] as const
    scenario(
        "a note only A has stands when A goes back to its restore point, whoever adds the site then",
        async (random, seed) => {
            const [before, after, then, text] = writtenOnA[seed % 4]!
            const [a, b] = await withNote("old")
            const syncs = (device: Device) => withSiteAdded(() => sync(device))
            if (before !== undefined) await writeNote(a, before)
            await on(a, () => createBackup("auto"))
            await writeNote(a, after)
            if (before === undefined && random() < 0.5) await syncTimes(1, a, b)
            await goBack(a, "auto")
            const writes = async () => (then === undefined ? undefined : await writeNote(a, then))
            for (const act of shuffled([writes, () => addSite(a)], random)) await act()
            if (random() < 0.6) await addSite(b)
            for (const device of [a, b, a, b]) await syncs(device)
            return endsWithNote([a, b], text)
        },
        { orders: Array.from({ length: 16 }, (_, i) => i) }
    )

    scenario("what an import adds to a note stays when A adds the site before its next sync", async random => {
        const [a, b] = await withNote("old")
        if (random() < 0.5) {
            await writeNote(a, "older")
            await writeNote(a, "old")
            await syncTimes(1, a, b)
        }
        const held = titlesOf(a).find(({ id }) => id === HARBOR_DETECTED)!
        await importFile(a, await fileWith(a, { ...held, notes: "from the file" }))
        const adders = shuffled(random() < 0.5 ? [a, b] : [a], random)
        for (const device of adders) await addSite(device)
        for (const device of [a, b, a, b]) {
            await (adders.includes(device) ? withSiteAdded(() => sync(device)) : sync(device))
        }
        return endsWithNote([a, b], "old\n\nfrom the file")
    })

    scenario(
        "a note too long for the account stays on A when a restore or import rewrites it, whoever adds the site then",
        async (random, seed) => {
            const limit = noteLimit()
            const long = "n".repeat(limit + 1)
            const moves = seed % 4 < 2
            const [a, b] = await withNote(seed % 2 ? "short" : undefined)
            await writeNote(a, long)
            if (random() < 0.6) await rate(a, idOn(a), 2)
            if (random() < 0.7) await syncTimes(1, a, b)
            const onB = () =>
                random() < 0.5 ? rate(b, idOn(b), 4) : moves ? sync(b) : writeNote(b, "from B").then(() => sync(b))
            const rewritten = async () => {
                if (random() < 0.5) {
                    await on(a, () => createBackup("auto"))
                    await writeNote(a, random() < 0.5 ? "" : "oops")
                    if (random() < 0.3) await sync(a)
                    await goBack(a, "auto")
                    return long
                }
                const held = titlesOf(a).find(({ id }) => id === HARBOR_DETECTED)!
                await importFile(a, await fileWith(a, { ...held, notes: "from the file" }))
                if (random() < 0.5) return `${long}\n\nfrom the file`
                await goBack(a, "pre-import")
                return long
            }
            const early = random() < 0.5
            if (early) await onB()
            const text = await rewritten()
            if (!early) await onB()

            const adders = !moves ? [] : random() < 0.5 ? [a] : [a, b]
            for (const device of shuffled(adders, random)) await addSite(device)
            const syncs = (device: Device) =>
                adders.includes(device) ? withSiteAdded(() => sync(device)) : sync(device)
            for (const device of [...shuffled([a, b], random), a, b, a, b]) await syncs(device)
            const ended = everywhere(moves ? HARBOR : HARBOR_DETECTED, "notes", a, b).map(value => value || null)
            return {
                right: ended[0] === text && ended[1] === ended[2],
                ended: ended.map(value => String(value).replace(long, "long"))
            }
        },
        { orders: Array.from({ length: 24 }, (_, i) => i) }
    )
    scenario(
        "a note B wrote stays when a device on 0.35.3 that never saw it moves the title and B does not add the site",
        async (random, seed) => {
            const [before, text] = noteChanges[seed % 4]!
            const [a, b] = await withNote(before)
            if (random() < 0.5) await rate(b, HARBOR_DETECTED, 4)
            await writeNote(b, text)
            await sync(b)
            tick()
            const at = { clientUpdatedAt: Date.now() }
            const { seq: _seq, ...held } = account.rows.get(HARBOR_DETECTED)!
            const gone = { clientId: HARBOR_DETECTED, title: "x", normalizedTitle: "x", deleted: true, ...at }
            account.apply([{ ...held, clientId: HARBOR, sourceId: SITE, notes: before ?? null, ...at }, gone])
            for (const device of shuffled([a, b], random)) await sync(device)
            for (const device of [b, a, b, a]) await sync(device)
            return endsWithNote([a, b], text)
        },
        { orders }
    )

    type Timing = "before" | "and sent before" | "during A's push of" | "after"
    const movedOnA = async (random: () => number, onB: (b: Device) => Promise<unknown>, when: Timing) => {
        const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 9))) as [Device, Device]
        const syncA = () => anHourLater(0, () => withSiteAdded(() => sync(a)))
        const syncB = () => anHourLater(0, () => sync(b))
        const move = () => anHourLater(0, () => addSite(a))
        const act = () => anHourLater(0, () => onB(b))
        const isEarlier = when === "before" || when === "and sent before"
        const [first, second] = isEarlier ? [act, move] : [move, act]
        await first()
        if (when === "and sent before") await syncB()
        if (when === "after" && random() < 0.5) await syncA()
        await second()
        if (when === "during A's push of") {
            const apply = account.apply.bind(account)
            account.apply = (items, client) => {
                account.apply = apply
                const fromB = toSyncItem(titlesOf(b).find(({ id }) => id === HARBOR_DETECTED)!)
                apply([{ ...fromB, clientUpdatedAt: Date.now() }] as never)
                return apply(items, client)
            }
            await syncA()
        }
        for (const step of shuffled([syncA, syncB], random)) await step()
        for (const step of [syncA, syncB, syncA, syncB, syncA, syncB]) await step()
        return [a, b] as const
    }

    const onOldCopy = {
        rating: { act: (b: Device) => rate(b, HARBOR_DETECTED, 4), field: "rating", value: 4 },
        note: { act: (b: Device) => note(b, HARBOR_DETECTED, "from B"), field: "notes", value: "from B" },
        "number lowered by hand": {
            act: (b: Device) => on(b, () => setChapterNumbers(HARBOR_DETECTED, { lastReadChapterNumber: 3 })),
            field: "lastReadChapterNumber",
            value: 3
        }
    }
    for (const [what, { act, field, value }] of Object.entries(onOldCopy)) {
        for (const when of ["before", "and sent before", "during A's push of", "after"] as const) {
            scenario(`a ${what} only B gave its detected copy ${when} the move on A stands`, async random => {
                const devices = await movedOnA(random, act, when)
                const values = everywhere(HARBOR, field, ...devices)
                const ids = titlesEverywhere(...devices)
                return { right: all(values, value) && all(ids, [HARBOR]), ended: [values, ids] }
            })
        }
    }

    // B's copy still has the note the account showed before; A cleared or changed it after the move.
    scenario("a note that A changed after the move does not come back from B's old copy", async (random, seed) => {
        const held = { ...harbor(DETECTED, 5), notes: "old", rating: 2 }
        const [a, b] = (await sharing(["A", "B"], title("y"), held)) as [Device, Device]
        const text = seed % 2 ? "" : "new"
        const syncA = () => withSiteAdded(() => sync(a))
        await addSite(a)
        if (random() < 0.5) await syncA()
        await note(a, HARBOR, text)
        if (seed % 3) await openHarbor(b, false, 6)
        for (const step of shuffled([syncA, () => sync(b)], random)) await step()
        for (const step of [syncA, () => sync(b), syncA, () => sync(b)]) await step()
        const ended = [everywhere(HARBOR, "notes", a, b).map(held => held ?? ""), everywhere(HARBOR, "rating", a, b)]
        return { right: all(ended[0]!, text) && all(ended[1]!, 2), ended }
    })

    // Both devices add the site. B hears of A's change to a value only after that, and changed nothing itself.
    const changedOnA = {
        "a rating changed": { start: { rating: 2 }, act: (a: Device, id: string) => rate(a, id, 5), ended: 5 },
        "a rating cleared": { start: { rating: 2 }, act: (a: Device, id: string) => rate(a, id, 0), ended: null },
        "the tags changed": {
            start: { categories: ["old", "kept"] },
            act: (a: Device, id: string) => tag(a, id, "kept", "new"),
            ended: ["kept", "new"]
        },
        "the tags cleared": { start: { categories: ["old"] }, act: (a: Device, id: string) => tag(a, id), ended: null },
        "a title taken off hold": {
            start: { onHold: true },
            act: (a: Device, id: string) => hold(a, id, false),
            ended: null
        }
    }
    const bAdds = ["at once", "after a pull that stopped partway", "and its first push gets no answer"] as const
    for (const [what, { start, act, ended }] of Object.entries(changedOnA)) {
        for (const how of bAdds) {
            scenario(`${what} on A stands when B adds the site too, ${how}`, async (random, seed) => {
                const devices = await sharing(["A", "B", "C"], title("y"), { ...harbor(DETECTED, 5), ...start })
                const [a, b, c] = devices as [Device, Device, Device]
                const syncA = () => withSiteAdded(() => sync(a))
                const syncB = () => withSiteAdded(() => sync(b))
                const isFirst = seed % 2 === 0
                if (isFirst) await act(a, HARBOR_DETECTED)
                await addSite(a)
                if (!isFirst) await act(a, HARBOR)
                if (how === "and its first push gets no answer") {
                    await addSite(b)
                    const apply = account.apply.bind(account)
                    account.apply = (items, client) => {
                        account.apply = apply
                        if (seed % 4 > 1) apply(items, client)
                        throw new TypeError("offline")
                    }
                    await on(b, () => withSiteAdded(runAccountSync))
                    account.apply = apply
                    await syncA()
                } else {
                    await syncA()
                    if (how !== "at once") {
                        account.pageSize = 1
                        await syncBreaksAfter(1 + Math.floor(random() * 3), b)
                    }
                    await addSite(b)
                }
                for (const step of shuffled([syncA, syncB, () => sync(c)], random)) await step()
                for (let i = 0; i < 2; i++) for (const step of [syncA, syncB, () => sync(c)]) await step()
                const field = Object.keys(start)[0]!
                const values = everywhere(HARBOR, field, ...devices).map(held => (held === false ? null : held))
                const ids = titlesEverywhere(...devices)
                return { right: all(values, ended) && all(ids, [HARBOR]), ended: [values, ids] }
            })
        }
    }

    // Every value is changed on one device only, so what that device set last stands, whatever the others did.
    scenario("each value one device alone changes ends as set there last, whoever adds the site", async random => {
        const start = { ...harbor(DETECTED, 5), rating: 1, onHold: true, notes: "old", categories: ["one", "two"] }
        const devices = await sharing(["A", "B", "C"], title("y"), start)
        const [a, b, c] = devices as [Device, Device, Device]
        const added = new Set<Device>()
        const idOn = (device: Device) => titlesOf(device).find(({ id }) => id !== "y")!.id
        const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!
        const syncs = (device: Device, breaksOff = false) => {
            const pages = pick([0, 1, 2])
            const run = () => (breaksOff ? syncBreaksAfter(pages, device) : sync(device))
            return added.has(device) ? withSiteAdded(run) : run()
        }
        const set = {
            rating: [[0, 2, 3, 4, 5], rate],
            onHold: [[true, false], hold],
            notes: [["", "new", "newer"], note],
            categories: [[[], ["two"], ["two", "three"]], (device, id, tags: string[]) => tag(device, id, ...tags)]
        } satisfies Record<string, [unknown[], (device: Device, id: string, value: never) => Promise<unknown>]>
        const last = new Map<string, unknown>()
        const editsOf = ([field, [values, act]]: [string, (typeof set)[keyof typeof set]]) => {
            const device = pick(devices)
            const edit = () => {
                const value = pick<unknown>(values)
                last.set(field, value)
                return act(device, idOn(device), value as never)
            }
            return [edit, edit]
        }
        const steps = [
            ...Object.entries(set).flatMap(editsOf),
            ...Array.from({ length: 5 }, () => () => syncs(pick(devices), random() < 0.5)),
            ...[a, ...(random() < 0.6 ? [b] : []), ...(random() < 0.3 ? [c] : [])].map(device => () => {
                added.add(device)
                return addSite(device)
            })
        ]
        for (const step of shuffled(steps, random)) await step()
        for (let i = 0; i < 4; i++) for (const device of shuffled(devices, random)) await syncs(device)
        const blank = (value: unknown) =>
            value === 0 || value === false || value === "" || (Array.isArray(value) && !value.length) ? null : value
        const ids = titlesEverywhere(...devices)
        const values = [...last].map(([field, wanted]) => ({
            wanted: blank(wanted),
            held: everywhere(HARBOR, field, ...devices).map(blank)
        }))
        const right = all(ids, [HARBOR]) && values.every(({ held, wanted }) => all(held, wanted))
        return { right, ended: [values, ids] }
    })

    scenario("tags put on and taken off on both devices all count, one adds the site or both", async (random, seed) => {
        const devices = await sharing(["A", "B"], title("y"), { ...harbor(DETECTED, 5), categories: ["one", "two"] })
        const [a, b] = devices as [Device, Device]
        const both = seed % 2 === 0
        const syncA = () => withSiteAdded(() => sync(a))
        const syncB = () => (both ? withSiteAdded(() => sync(b)) : sync(b))
        await tag(b, HARBOR_DETECTED, "one", "two", "from B")
        await addSite(a)
        await tag(a, HARBOR, "two", "from A")
        if (both) await addSite(b)
        for (const step of shuffled([syncA, syncB], random)) await step()
        for (const step of [syncA, syncB, syncA, syncB]) await step()
        const ended = everywhere(HARBOR, "categories", a, b).map(tags => [...((tags as string[] | null) ?? [])].sort())
        return ends(ended, ["from A", "from B", "two"])
    })

    // A and B share the title. B read chapters 2 to 4 of it, A moved it and the account knows.
    async function movedWhileBReads(random: () => number, extra: Partial<LibraryManga> = {}) {
        const [a, b] = (await sharing(["A", "B"], title("y"), { ...harbor(DETECTED, 1), ...extra })) as [Device, Device]
        for (const n of shuffled([2, 3, 4], random)) await openHarbor(b, false, n)
        await addSite(a)
        const syncA = () => withSiteAdded(() => sync(a))
        await syncA()
        const isOneTitle = (...others: Device[]) => {
            const [ids, kept] = [titlesEverywhere(a, b, ...others), [...harborRead(b)].sort()]
            const position = everywhere(HARBOR, "lastReadChapterNumber", a, b, ...others)
            return {
                right: all(ids, [HARBOR]) && all([kept], [2, 3, 4]) && all(position, 4),
                ended: { ids, kept, position } as unknown
            }
        }
        const settle = async () => {
            for (const step of [syncA, () => sync(b), syncA, () => sync(b)]) await step()
        }
        return { a, b, syncA, settle, isOneTitle }
    }
    // All a device has of its detected copy.
    const oldCopy = (device: Device) => {
        const of = (rows: unknown[] | undefined) =>
            (rows as { id?: string; mangaId?: string }[]).filter(row => (row.mangaId ?? row.id) === HARBOR_DETECTED)
        const { manga, chapters, progress, historyEvents, sourceLinks } = device.stores
        return JSON.stringify([manga, chapters, progress, historyEvents, sourceLinks].map(of))
    }

    for (const pageSize of [1, 2, 100]) {
        scenario(`it is one title when its old id is gone on an earlier page, pages of ${pageSize}`, async random => {
            const { a, b, syncA, settle, isOneTitle } = await movedWhileBReads(random)
            await rate(a, HARBOR, 5)
            await syncA()
            const [gone, moved] = [account.rows.get(HARBOR_DETECTED)!, account.rows.get(HARBOR)!]
            account.pageSize = pageSize
            await sync(b)
            const atOnce = harborRead(b).size === 3 && titlesOf(b).length === 2
            await settle()
            const { right, ended } = isOneTitle()
            const ratings = everywhere(HARBOR, "rating", a, b)
            return {
                right: right && atOnce && gone.seq < moved.seq && all(ratings, 5),
                ended: [ended, atOnce, ratings]
            }
        })
    }

    scenario("a pull that breaks off on any page loses nothing and leaves one title", async random => {
        const { a, b, syncA, settle, isOneTitle } = await movedWhileBReads(random)
        const others = ["v", "w", "x"]
        for (const id of others) await on(a, () => (tick(), db.manga.put(title(id))))
        if (random() < 0.5) await rate(a, HARBOR, 5)
        await syncA()
        account.pageSize = 1
        const pull = account.pull.bind(account)
        const wrong: unknown[] = []
        for (let left = 0; left < 8; left++) {
            const start = structuredClone(b)
            let pages = left
            account.pull = (cursor, client) => {
                if (pages-- <= 0) throw new TypeError("offline")
                return pull(cursor, client)
            }
            await on(b, runAccountSync)
            account.pull = pull
            const kept = harborRead(b)
            if (kept.size !== 3) wrong.push({ left, kept: [...kept] })
            if (left < 7) Object.assign(b, start)
        }
        await settle()
        const ids = titlesEverywhere(a, b)
        const { ended } = isOneTitle()
        const right = wrong.length === 0 && all(ids, [HARBOR, ...others].sort()) && harborRead(b).size === 3
        return { right, ended: [wrong, ended] }
    })

    for (const when of ["before", "after"]) {
        scenario(`a worker stopped right ${when} it writes the move leaves one whole title`, async random => {
            const { b, settle, isOneTitle } = await movedWhileBReads(random)
            const { profile } = structuredClone(b)
            const started = oldCopy(b)
            const forget = db.syncShadow.delete.bind(db.syncShadow)
            const stop = vi.spyOn(db.syncShadow, "delete").mockImplementation(id => {
                if (id === HARBOR_DETECTED && when === "before") throw new Error("stopped")
                return forget(id)
            })
            await on(b, runAccountSync)
            stop.mockRestore()
            const known = await on(b, getMovedTitles)
            const untouched = when === "after" || oldCopy(b) === started
            // Stopped before the place in the account's list was saved, so the same pages come again.
            b.profile = { ...(b.profile as object), pullCursor: (profile as { pullCursor?: string }).pullCursor }
            await settle()
            const { right, ended } = isOneTitle()
            return { right: right && untouched && known[HARBOR_DETECTED] === HARBOR, ended: [ended, untouched, known] }
        })
    }

    scenario("the same page twice in one pull changes nothing more", async random => {
        const { b, settle, isOneTitle } = await movedWhileBReads(random)
        const entriesOf = ({ stores }: Device) => stores["historyEvents"]!.length
        const before = entriesOf(b)
        const pull = account.pull.bind(account)
        // A cursor with a space at its end is the same place, so its page comes again.
        account.pull = (cursor, client) => {
            const page = pull(cursor, client)
            return cursor?.endsWith(" ") ? page : { ...page, nextCursor: `${cursor ?? 0} `, hasMore: true }
        }
        await sync(b)
        const first = entriesOf(b)
        account.pull = pull
        await settle()
        const { right, ended } = isOneTitle()
        const entries = [first, entriesOf(b)]
        return { right: right && all(entries, before), ended: [ended, before, entries] }
    })

    for (const start of ["synced before", "never synced"]) {
        scenario(`it moves on A while B's push is on the way, ${start}: one title with B's marks`, async random => {
            const known = start === "synced before"
            const [a, b] = (await sharing(["A", "B"], title("y"), ...(known ? [harbor(DETECTED, 1)] : []))) as [
                Device,
                Device
            ]
            if (!known) await openHarbor(a, false, 1)
            for (const n of shuffled([2, 3, 4], random)) await openHarbor(b, false, n)
            const rated = random() < 0.5
            if (rated) await rate(b, HARBOR_DETECTED, 4)
            await addSite(a)
            const moved = toSyncItem(titlesOf(a).find(({ id }) => id === HARBOR)!)
            const gone = { clientId: HARBOR_DETECTED, title: HARBOR_DETECTED, normalizedTitle: HARBOR_DETECTED }
            const apply = account.apply.bind(account)
            account.apply = (items, client) => {
                account.apply = apply
                apply([moved, { ...gone, deleted: true, clientUpdatedAt: Date.now() }] as never)
                return apply(items, client)
            }
            await sync(b)
            const atOnce = harborRead(b).size
            const syncA = () => withSiteAdded(() => sync(a))
            for (const step of [syncA, () => sync(b), syncA, () => sync(b)]) await step()
            const ids = titlesEverywhere(a, b)
            const position = everywhere(HARBOR, "lastReadChapterNumber", a, b)
            const ratings = everywhere(HARBOR, "rating", a, b)
            return {
                right:
                    atOnce === 3 &&
                    harborRead(b).size === 3 &&
                    all(ids, [HARBOR]) &&
                    all(position, 4) &&
                    all(ratings, rated ? 4 : null),
                ended: { atOnce, ids, position, ratings }
            }
        })
    }

    it("a rating given on A after the browser stopped it while it moved the titles of the site stands", async () => {
        await startOver()
        const kite = { ...harbor(DETECTED, 1), id: `${DETECTED}:manga:kite`, sourceMangaId: "kite", title: "Kite" }
        const held = { ...kite, normalizedTitle: "kite", mangaUrl: `https://${SITE}/manga/kite` }
        const rated = { ...harbor(DETECTED, 1), rating: 3 }
        const [a, b] = (await sharing(["A", "B"], title("y"), rated, held)) as [Device, Device]
        await syncTimes(1, a, b)

        // Nothing is written any more from the moment the second title starts to move.
        const atSecond = db.manga.get.bind(db.manga)
        let isStopped = false
        const reads = vi.spyOn(db.manga, "get").mockImplementation(((id: string) => {
            isStopped ||= id === held.id
            if (isStopped) throw new Error("stopped")
            return atSecond(id)
        }) as typeof db.manga.get)
        const store = fakeBrowser.storage.local.set.bind(fakeBrowser.storage.local)
        const writes = vi.spyOn(fakeBrowser.storage.local, "set").mockImplementation(async items => {
            if (isStopped) throw new Error("stopped")
            return store(items)
        })
        await on(a, async () => {
            await expect(withSiteAdded(() => moveTitlesUnder(DETECTED, SITE))).rejects.toThrow("stopped")
            reads.mockRestore()
            writes.mockRestore()
        })
        expect(titlesOf(a).map(({ id }) => id)).toContain(HARBOR)

        const syncA = () => withSiteAdded(() => sync(a))
        await on(a, () => withSiteAdded(() => moveTitlesUnder(DETECTED, SITE)))
        await rate(a, HARBOR, 4)
        await openHarbor(b, false, 6)
        for (const step of [() => sync(b), syncA, () => sync(b), syncA]) await step()
        expect(everywhere(HARBOR, "rating", a, b)).toEqual([4, 4, 4])
        expect(everywhere(HARBOR, "lastReadChapterNumber", a, b)).toEqual([6, 6, 6])
    })

    scenario("on a device whose clock is a day behind, it is one title that all read on", async (random, seed) => {
        const names = seed % 2 ? ["A", "B"] : ["A", "B", "C"]
        const devices = await sharing(names, title("y"), harbor(DETECTED, 1))
        const [a, ...others] = devices as [Device, ...Device[]]
        const at = (device: Device, run: () => Promise<unknown>) => anHourLater(device === a ? -DAY : 0, run)
        const syncs = (device: Device) =>
            at(device, () => (device === a ? withSiteAdded(() => sync(device)) : sync(device)))
        const reading = (n: number) => () => {
            const device = others[n % others.length]!
            return at(device, () => openHarbor(device, false, n))
        }
        const steps = [...[2, 3, 4].map(reading), () => at(a, () => addSite(a)), ...others.map(d => () => syncs(d))]
        for (const step of shuffled(steps, random)) await step()
        for (let i = 0; i < 4; i++) for (const device of shuffled(devices, random)) await syncs(device)
        const { seq } = account
        for (const device of devices) await syncs(device)
        const ended = [titlesEverywhere(...devices), everywhere(HARBOR, "lastReadChapterNumber", ...devices)]
        const right = all(ended[0]!, [HARBOR]) && all(ended[1]!, 4) && account.seq === seq
        return { right, ended: [ended, account.seq - seq] }
    })

    scenario("B adds the site later: its marks and history stay", async random => {
        const { b, syncA, settle, isOneTitle } = await movedWhileBReads(random)
        const syncB = () => withSiteAdded(() => sync(b))
        await sync(b)
        if (random() < 0.5) await settle()
        await addSite(b)
        await openHarbor(b, true, 3)
        for (const step of shuffled([syncA, syncB], random)) await step()
        for (const step of [syncA, syncB, syncA, syncB]) await step()
        return isOneTitle()
    })

    for (const where of ["A", "B"]) {
        scenario(`a restore point of ${where} from before the move brings no second title`, async random => {
            const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 1))) as [Device, Device]
            for (const n of [2, 3, 4]) await openHarbor(b, false, n)
            if (random() < 0.5) await sync(b)
            const device = where === "A" ? a : b
            const point = await on(device, () => (tick(), createBackup("auto")))
            const syncA = () => withSiteAdded(() => sync(a))
            await addSite(a)
            await syncA()
            await sync(b)
            await on(device, () => {
                tick()
                const restore = () => send(dataSyncSettingsHandlers, { type: "data:backup:restore", id: point })
                return device === a ? withSiteAdded(restore) : restore()
            })
            for (const step of shuffled([syncA, () => sync(b)], random)) await step()
            for (const step of [syncA, () => sync(b), syncA, () => sync(b)]) await step()
            const ids = titlesEverywhere(a, b)
            return { right: all(ids, [HARBOR]) && harborRead(b).size === 3, ended: [ids, [...harborRead(b)]] }
        })
    }

    scenario("a title page and a reader open on the old copy go on with the moved title", async (random, seed) => {
        const { a, b, settle } = await movedWhileBReads(random)
        const ask = (message: Row, sender: Row = {}) =>
            on(b, () => (tick(), answerRequest({ mangaId: HARBOR_DETECTED, ...message } as never, { sender } as never)))
        const base = fakeBrowser.runtime.getURL("" as never)
        const page = { url: `${base}app.html` }
        const reader = { url: harborChapter(4), tab: { id: 10, url: harborChapter(4) } }
        if (seed % 2) await ask({ type: "library:rate", rating: 2 }, page)
        await sync(b)
        await ask({ type: "library:rate", rating: 5 }, page)
        await ask({ type: "library:note", note: "typed later" }, page)
        await ask({ type: "library:categories", categories: ["shelf"] }, page)
        await ask({ type: "library:reading-prefs", pageFit: "width" }, reader)
        const seen = (await ask({ type: "library:get" }, reader)) as Row
        await settle()
        const fields = ["rating", "notes", "categories", "pageFit"]
        const ended = [...fields.map(field => everywhere(HARBOR, field, a, b)), titlesEverywhere(a, b), [seen["id"]]]
        const wanted = [5, "typed later", ["shelf"], "width", [HARBOR], HARBOR]
        return { right: ended.every((values, i) => all(values, wanted[i])), ended }
    })

    scenario("its last chapter opened again after the move is one read chapter", async (random, seed) => {
        const { b } = await movedWhileBReads(random)
        const addsItself = seed % 2 === 1
        await (addsItself ? addSite(b) : sync(b))
        await openHarbor(b, addsItself, 4)
        const events = b.stores["historyEvents"] as { type: string }[]
        const finished = events.filter(({ type }) => type === "completed").length
        return ends([finished, b.stores["progress"]!.length], 3)
    })

    scenario("removed from a page open on the old copy it is gone everywhere", async random => {
        const { a, b, settle } = await movedWhileBReads(random)
        await sync(b)
        await on(b, () => (tick(), answerRequest({ type: "library:remove", mangaId: HARBOR_DETECTED }, {} as never)))
        await settle()
        return ends(titlesEverywhere(a, b), [])
    })

    scenario("one the reader removes on A goes from B as well, whatever else is on that site", async random => {
        const lantern = { ...harbor(SITE, 2), id: `${SITE}:manga:lantern`, sourceMangaId: "lantern" }
        const other = { ...lantern, mangaUrl: `https://${SITE}/manga/lantern` }
        const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 5), other)) as [Device, Device]
        if (random() < 0.5) {
            await openHarbor(b, false, 6)
            await syncTimes(1, b, a)
        }
        await remove(a, HARBOR_DETECTED)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        return ends(titlesEverywhere(a, b), [other.id])
    })

    // B pulls a second time in one run, and that brings a title of the site it has added.
    scenario(
        "its old id leaves the account only once the new one is there",
        async () => {
            const elsewhere = { sourceId: "detected:other.example", mangaUrl: "https://other.example/manga/z" }
            const z = title("detected:other.example:manga:z", { ...elsewhere, sourceMangaId: "z" })
            const [b] = (await sharing(["B"], title("y"), z)) as [Device]
            await rate(b, z.id, 4)
            const apply = account.apply.bind(account)
            const orphaned: string[] = []
            const watched: typeof account.apply = (items, client) => {
                const answer = apply(items, client)
                if (!account.live().has(HARBOR)) {
                    orphaned.push(...items.flatMap(item => (item["deleted"] === true ? item.clientId : [])))
                }
                return answer
            }
            account.apply = (items, client) => {
                account.apply = watched
                const gone = { clientId: z.id, title: "z", normalizedTitle: "z", deleted: true }
                const read = { ...harbor(DETECTED, 5), updatedAt: Date.now() - 1000 }
                apply([toSyncItem(read), { ...gone, clientUpdatedAt: Date.now() }] as never)
                return apply(items, client)
            }
            for (let i = 0; i < 2; i++) await withSiteAdded(() => sync(b))
            const ids = titlesEverywhere(b)
            return { right: orphaned.length === 0 && all(ids, [HARBOR]), ended: [orphaned, ids] }
        },
        { orders: [1] }
    )

    // A device on version 0.35.3 takes a move for a removal: what it had of the title goes, also what it read since.
    class OldDevice {
        rows = new Map<string, { read: number | undefined; at: number; sent: boolean }>()
        cursor: string | null = null
        reads(id: string, n: number) {
            tick()
            const row = this.rows.get(id)
            if (row) this.rows.set(id, { read: Math.max(row.read ?? 0, n), at: Date.now(), sent: false })
        }
        sync() {
            tick()
            for (let more = true; more; ) {
                const page = account.pull(this.cursor)
                for (const item of page.items as unknown as (Row & { clientId: string; clientUpdatedAt: number })[]) {
                    const row = this.rows.get(item.clientId)
                    const read = item["lastReadChapterNumber"] as number | null
                    if (item["deleted"] !== true) {
                        const furthest = [read, row?.read].filter(n => typeof n === "number")
                        const at = Math.max(item.clientUpdatedAt, row?.at ?? 0)
                        const sent = row?.sent ?? true
                        this.rows.set(item.clientId, { read: furthest.sort((x, y) => y - x)[0], at, sent })
                    } else if (row && row.at <= item.clientUpdatedAt) this.rows.delete(item.clientId)
                }
                this.cursor = page.nextCursor
                more = page.hasMore
            }
            for (const [clientId, row] of this.rows) {
                if (row.sent) continue
                const read = { lastReadChapterNumber: row.read, lastReadAt: row.at }
                const { rejected } = account.apply([{ clientId, patch: true, clientUpdatedAt: Date.now(), ...read }])
                if (rejected.some(({ reason }) => reason === "deleted")) this.rows.delete(clientId)
                else row.sent = true
            }
        }
    }

    scenario("with a device on version 0.35.3 beside them, both keep one title and all they read", async random => {
        const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 1))) as [Device, Device]
        const c = new OldDevice()
        c.sync()
        const syncA = () => withSiteAdded(() => sync(a))
        for (const n of [2, 3, 4]) await openHarbor(b, false, n)
        let heard = false
        const steps = [
            async () => {
                await addSite(a)
                await syncA()
            },
            () => sync(b),
            async () => c.reads(HARBOR_DETECTED, 8),
            async () => {
                c.sync()
                heard ||= [...account.rows.values()].some(row => row["lastReadChapterNumber"] === 8)
            }
        ]
        for (const step of shuffled([...steps, steps[3]!], random)) await step()
        for (const step of [syncA, () => sync(b), async () => c.sync(), syncA, () => sync(b)]) await step()
        c.sync()
        const ids = [...titlesEverywhere(a, b), [...c.rows.keys()].filter(id => id !== "y")]
        const position = [...everywhere(HARBOR, "lastReadChapterNumber", a, b), c.rows.get(HARBOR)?.read]
        // An account that knows where a title went gives what C read of the old one to the new one, also later.
        const wanted = heard || (account.rules === 2 && position[0] === 8) ? 8 : 4
        const right = all(ids, [HARBOR]) && all(position, wanted) && harborRead(b).size === 3
        return { right, ended: { ids, position, heard } }
    })

    scenario("three devices, one or more add the site, pulls break off: one title with all they read", async random => {
        const devices = (await sharing(["A", "B", "C"], title("y"), harbor(DETECTED, 1))) as [Device, Device, Device]
        const added = new Set<Device>()
        const reads = new Map(devices.map(device => [device, [] as number[]]))
        const syncs = async (device: Device, breaksOff = false) => {
            const pull = account.pull.bind(account)
            let pages = breaksOff ? Math.floor(random() * 3) : Infinity
            account.pull = (cursor, client) => {
                if (pages-- <= 0) throw new TypeError("offline")
                return pull(cursor, client)
            }
            const run = async () => void (await (breaksOff ? on(device, runAccountSync) : sync(device)))
            await (added.has(device) ? withSiteAdded(run) : run())
            account.pull = pull
        }
        const numbers = shuffled([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], random)
        const any = () => devices[Math.floor(random() * 3)]!
        const read = (n: number) => async () => {
            const device = any()
            await openHarbor(device, added.has(device), n)
            reads.get(device)!.push(n)
        }
        const add = (device: Device) => async () => {
            added.add(device)
            await addSite(device)
        }
        const more = random() < 0.5 ? [add(devices[1])] : []
        const steps = [
            ...numbers.slice(0, 6).map(read),
            ...Array.from({ length: 6 }, () => () => syncs(any(), random() < 0.4)),
            add(devices[0]),
            ...more
        ]
        for (const step of shuffled(steps, random)) await step()
        for (let i = 0; i < 4; i++) for (const device of shuffled(devices, random)) await syncs(device)
        const ids = titlesEverywhere(...devices)
        const position = everywhere(HARBOR, "lastReadChapterNumber", ...devices)
        const lost = devices.flatMap(device => {
            const kept = harborRead(device)
            return reads.get(device)!.filter(n => !kept.has(n))
        })
        const furthest = Math.max(...numbers.slice(0, 6))
        const right = all(ids, [HARBOR]) && all(position, furthest) && lost.length === 0
        return { right, ended: { ids, position, furthest, lost } }
    })

    scenario(
        "removed on B after the move on A, it goes",
        async random =>
            ends(titlesEverywhere(...(await movedOnA(random, b => remove(b, HARBOR_DETECTED), "after"))), []),
        { open: "WEEB-143" }
    )
})

describe("a detected title goes to another site on A while B adds the site it was read on", () => {
    const readAtHarborOn = async (devices: readonly [Device, boolean][], random: () => number, from: number) => {
        let read = from
        for (const [device, siteAdded] of shuffled(devices, random)) await openHarbor(device, siteAdded, ++read)
        await syncTimes(3, ...devices.map(([device]) => device))
        const all = devices.map(([device]) => device)
        const [ids, position] = [titlesEverywhere(...all), everywhere(HARBOR, "lastReadChapterNumber", ...all)]
        return { ids, position, read }
    }

    scenario("it is one title, read on at the old site by both", async random => {
        const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 2))) as [Device, Device]
        let read = 2
        await openHarbor(a, false, ++read)
        await syncTimes(1, a, b)
        const steps = [
            // A sync before the pick can have given the title its new id on A as well.
            () => pickSite(a, titlesOf(a).find(({ id }) => id !== "y")!.id),
            () => addSite(b),
            () => openHarbor(b, true, ++read),
            () => sync(a),
            () => sync(b)
        ]
        const order = shuffled(steps, random)
        // B opens the page with the site added, so it is added first.
        const [opened, added] = [order.indexOf(steps[2]!), order.indexOf(steps[1]!)]
        if (opened < added) [order[opened], order[added]] = [order[added]!, order[opened]!]
        for (const step of order) await step()
        await syncTimes(3, a, b)
        const ended = await readAtHarborOn(
            [
                [a, false],
                [b, true]
            ],
            random,
            read
        )
        return { right: all(ended.ids, [HARBOR]) && all(ended.position, ended.read), ended }
    })

    scenario(
        "a wrong pick of A that B heard of before it added the site counts no more once it is put right",
        async random => {
            const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 2))) as [Device, Device]
            await pickSite(a, HARBOR_DETECTED)
            await syncTimes(1, a, b)
            await addSite(b)
            if (random() < 0.5) await openHarbor(b, true, 3)
            await syncTimes(1, ...shuffled([a, b], random))
            // A hears of the new id first: what it picks under the old one gives way to the site B added.
            await sync(a)
            await pickSite(a, HARBOR, "right")
            await syncTimes(3, a, b)
            const places = titlesOf(b).find(({ id }) => id === HARBOR)?.formerIds ?? []
            const ids = titlesEverywhere(a, b)
            const right =
                all(ids, [HARBOR]) && places.includes("other:manga:right") && !places.includes("other:manga:p")
            return { right, ended: { ids, places } }
        }
    )
})

describe("a title moved to another site on A is used at the old one on B", () => {
    scenario(
        "the later of a chapter read there and a removal on A stands",
        async random => {
            const [a, b] = (await sharing(["A", "B"], title("y"), harbor(SITE, 2))) as [Device, Device]
            await pickSite(a, HARBOR)
            await syncTimes(1, a, b)
            const reads = () => openHarbor(b, true, 3)
            const steps = shuffled([reads, () => remove(a, HARBOR)], random)
            for (const step of steps) await step()
            await syncTimes(1, ...shuffled([a, b], random))
            await syncTimes(2, a, b)
            return ends(everywhere(HARBOR, "lastReadChapterNumber", a, b), steps.at(-1) === reads ? 3 : "no title")
        },
        { open: "WEEB-142" }
    )

    scenario(
        "each value is the one given last, also when B adds the site and moves the title there",
        async random => {
            const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 2))) as [Device, Device]
            let last = 0
            const idOn = (device: Device) => titlesOf(device).find(({ id }) => id !== "y")!.id
            const rates = (device: Device, value: number) => () => ((last = value), rate(device, idOn(device), value))
            const steps = [() => pickSite(a, idOn(a)), () => addSite(b), rates(a, 2), rates(b, 4)]
            for (const step of shuffled(steps, random)) await step()
            await syncTimes(1, ...shuffled([a, b], random))
            await syncTimes(2, a, b)
            const ids = titlesEverywhere(a, b)
            const ratings = everywhere(HARBOR, "rating", a, b)
            return { right: all(ids, [HARBOR]) && all(ratings, last), ended: { ids, ratings, last } }
        },
        { open: "WEEB-143" }
    )

    // The account of today says that one title was removed and another added, not that they are the same one.
    for (const how of ["linked to another series", "merged into another title"] as const) {
        const id = how === "merged into another title" ? "p" : RELINKED
        scenario(
            `a chapter read there on B, once B has heard that it was ${how}, counts in it`,
            async random => {
                const [a, b] = (await sharing(["A", "B"], title("p"), harbor(SITE, 2))) as [Device, Device]
                await (id === "p" ? merge(a, "p", HARBOR) : relink(a, HARBOR))
                vi.mocked(findSource).mockReset()
                await syncTimes(1, a, b)
                await openHarbor(b, true, 4)
                await syncTimes(1, ...shuffled([a, b], random))
                await syncTimes(2, a, b)
                const ids = titlesEverywhere(a, b)
                const read = everywhere(id, "lastReadChapterNumber", a, b)
                return { right: all(ids, id === "p" ? ["p"] : ["p", id].sort()) && all(read, 4), ended: { ids, read } }
            },
            { open: "no ticket yet" }
        )
    }
})

describe("the source of a title changes", () => {
    const edits = {
        "an update check": { act: (a: Device) => checkFindsChapter(a, "x", 51), field: undefined, value: undefined },
        "a rating": { act: (a: Device) => rate(a, "x", 5), field: "rating", value: 5 },
        "a chapter read": { act: (a: Device) => readTo(a, "x", 12), field: "lastReadChapterNumber", value: 12 }
    }
    for (const [name, { act, field, value }] of Object.entries(edits)) {
        scenario(
            `on B while A has ${name}: one title, with A's edit`,
            async random => {
                const [a, b] = (await sharing(
                    ["A", "B"],
                    title("x", { notes: "mine", rating: 2, lastReadChapterNumber: 9, latestChapterNumber: 50 })
                )) as [Device, Device]
                for (const step of shuffled([() => act(a), () => relink(b, "x")], random)) await step()
                await syncTimes(1, ...shuffled([a, b], random))
                await syncTimes(2, a, b)
                const ids = titlesEverywhere(a, b)
                const kept = field ? everywhere(RELINKED, field, a, b) : []
                return { right: all(ids, [RELINKED]) && all(kept, value), ended: [ids, kept] }
            },
            { open: "WEEB-114" }
        )
    }

    scenario(
        "a site picked on A stands when B adds the title with one found for it",
        async random => {
            const [a, b] = [newDevice("A"), newDevice("B")]
            await syncTimes(1, a, b)
            a.stores["manga"] = [onSite()]
            await pickSite(a, CATALOG)
            if (random() < 0.5) await sync(a)
            tick()
            b.stores["manga"] = [onSite()]
            await syncTimes(1, ...shuffled([a, b], random))
            await syncTimes(2, a, b)
            const c = newDevice("C")
            await sync(c)
            return ends([...everywhere(CATALOG, "sourceId", a, c)], "other")
        },
        { open: "WEEB-83" }
    )
    scenario(
        "a third device signing in leaves a title known by its Work on its site",
        async () => {
            const id = "weeb:work:w_1"
            const [a, b] = (await sharing(["A", "B"], title("y"), title(id, { workId: "w_1" }))) as [Device, Device]
            const c = newDevice("C")
            await syncTimes(2, c, b, a)
            return ends(everywhere(id, "sourceId", a, b, c), "demo")
        },
        { orders: [1] }
    )
})

describe("a title is merged into another one, or moved onto it, on A", () => {
    // The note of each before, and what the reader makes of the two after it.
    const edits = [
        ["old", undefined, "new"],
        ["old", undefined, ""],
        ["old", "mine", "mine"],
        ["old", "mine", ""],
        [undefined, "mine", ""],
        ["old", undefined, "old and new"]
    ] as const
    for (const how of ["merged", "relinked"] as const) {
        const target = how === "merged" ? "p" : RELINKED
        const moves = (a: Device) => (how === "merged" ? merge(a, "p", "l") : relink(a, "l"))
        scenario(
            `a note changed after it was ${how} stays as the reader left it`,
            async (random, seed) => {
                const [old, mine, text] = edits[seed % 6]!
                const held = [
                    title("l", { lastReadChapterNumber: 2, ...(old ? { notes: old } : {}) }),
                    ...(how === "merged" ? [title("p", mine ? { notes: mine } : {})] : [])
                ]
                const [a, b] = (await sharing(["A", "B"], ...held)) as [Device, Device]
                if (random() < 0.5) await readTo(b, "l", 5)
                if (random() < 0.7) await sync(b)
                if (random() < 0.5) await sync(a)
                await moves(a)
                await note(a, target, text)
                await syncTimes(1, ...shuffled([a, b], random))
                await syncTimes(2, a, b)
                const notes = everywhere(target, "notes", a, b).map(value => value || null)
                return { right: all(notes, text || null), ended: [notes, titlesEverywhere(a, b)] }
            },
            { orders: Array.from({ length: 24 }, (_, i) => i) }
        )
    }

    // The account may have taken a push whose answer never came.
    for (const how of ["merged", "relinked", "moved under its added site"] as const) {
        const { id, target, moves } = {
            merged: { id: "l", target: "p", moves: (a: Device) => merge(a, "p", "l") },
            relinked: { id: "l", target: RELINKED, moves: (a: Device) => relink(a, "l") },
            "moved under its added site": { id: HARBOR_DETECTED, target: HARBOR, moves: addSite }
        }[how]
        scenario(
            `a note cleared after it was ${how} stays cleared, also when an answer got lost before`,
            async random => {
                const held = [title("l", { notes: "old" }), title("p"), { ...harbor(DETECTED, 3), notes: "old" }]
                const [a] = (await sharing(["A"], ...held)) as [Device]
                await note(a, id, "later")
                if (random() < 0.5) {
                    losePush = true
                    tick()
                    expect((await on(a, runAccountSync)).syncProblem).toBeDefined()
                }
                await moves(a)
                await note(a, target, "")
                for (let i = 0; i < 2; i++) await withSiteAdded(() => sync(a))
                const notes = everywhere(target, "notes", a).map(value => value || null)
                return ends(notes, null)
            }
        )
    }

    scenario("read again under its own id it is the same title everywhere, whatever B did to it", async random => {
        const [a, b] = (await sharing(["A", "B"], title("l", { notes: "old" }), title("p"))) as [Device, Device]
        await merge(a, "p", "l")
        for (const step of shuffled([() => rate(b, "l", 5), () => readTo(b, "l", 3)], random)) await step()
        await on(a, () => (tick(), db.manga.put(title("l"))))
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        const ended = ["rating", "notes", "lastReadChapterNumber"].map(field =>
            everywhere("l", field, a, b).map(value => value || null)
        )
        return { right: ended.every(values => all(values, values[0])), ended }
    })

    // The reader sets each of these on B once the title has left A, and A has it back before it syncs.
    const setOnB = { rating: 5, notes: "from B", categories: ["one", "two"], readingStatus: "dropped" }
    const cameBack = {
        "merged and added again": { id: "l", leaves: (a: Device) => merge(a, "p", "l") },
        "relinked and added again": { id: "l", leaves: (a: Device) => relink(a, "l") }
    }
    for (const [how, { id, leaves }] of Object.entries(cameBack)) {
        for (const had of ["nothing", "other values"] as const) {
            scenario(
                `${how}, a title that had ${had} takes what B set on it meanwhile`,
                async random => {
                    const before = { rating: 2, notes: "old", categories: ["one"], readingStatus: "paused" as const }
                    const titles = [title("p"), title("l", had === "nothing" ? {} : before)]
                    const [a, b] = (await sharing(["A", "B"], ...titles)) as [Device, Device]
                    const onB = (message: { type: string } & Row) =>
                        on(b, () => (tick(), send(libraryHandlers, { ...message, mangaId: id })))
                    await leaves(a)
                    const steps = [
                        () => on(a, () => (tick(), db.manga.put(title("l")))),
                        () => onB({ type: "library:rate", rating: setOnB.rating }),
                        () => onB({ type: "library:note", note: setOnB.notes }),
                        () => onB({ type: "library:categories", categories: setOnB.categories })
                    ]
                    for (const step of shuffled(steps, random)) await step()
                    // Last, because adding a title again starts its status and progress over.
                    await onB({ type: "library:status", status: setOnB.readingStatus })
                    await syncTimes(1, ...shuffled([a, b], random))
                    await syncTimes(2, a, b)
                    const ended = Object.keys(setOnB).map(field => everywhere(id, field, a, b))
                    return { right: Object.values(setOnB).every((value, i) => all(ended[i]!, value)), ended }
                },
                { orders: Array.from({ length: 16 }, (_, i) => i) }
            )
        }
    }

    // Its page is read on in the title it is part of now, so it does not come back under its own id.
    const mergedAndRead = async (random: () => number) => {
        const [a, b] = (await sharing(["A", "B"], title("p"), harbor(DETECTED, 3))) as [Device, Device]
        await merge(a, "p", HARBOR_DETECTED)
        await openHarbor(a, false, 4)
        await rate(b, HARBOR_DETECTED, 5)
        await note(b, HARBOR_DETECTED, "from B")
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        return [a, b] as const
    }
    scenario("merged and read again it goes on in the title it went into", async random => {
        const devices = await mergedAndRead(random)
        return ends(everywhere("p", "lastReadChapterNumber", ...devices), 4)
    })
    scenario(
        "merged and read again, what B set on it meanwhile stays",
        async random => {
            const devices = await mergedAndRead(random)
            const ended = ["p", HARBOR_DETECTED].map(id =>
                ["rating", "notes"].map(field => everywhere(id, field, ...devices))
            )
            return { right: ended.some(([rating, notes]) => all(rating!, 5) && all(notes!, "from B")), ended }
        },
        { open: "WEEB-142", orders: Array.from({ length: 16 }, (_, i) => i) }
    )

    scenario("its note and one B wrote for the title both added are joined", async random => {
        const [a, b] = (await sharing(["A", "B"], title("l", { notes: "of l" }))) as [Device, Device]
        for (const device of [a, b]) {
            tick()
            titlesOf(device).push(title("p"))
        }
        for (const act of shuffled([() => merge(a, "p", "l"), () => note(b, "p", "from B")], random)) await act()
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        return ends(everywhere("p", "notes", a, b), "from B\n\nof l")
    })
})

describe("a title with no site on A and with one on B", () => {
    const sites = (...devices: Device[]) =>
        devices.flatMap(device =>
            titlesOf(device).map(({ id, sourceId, mangaUrl, manualTracking }) => [
                id,
                sourceId,
                mangaUrl,
                manualTracking ?? false
            ])
        )
    scenario(
        "is on B's site on both and is checked there",
        async random => {
            const [a, b] = [newDevice("A"), newDevice("B")]
            await syncTimes(1, a, b)
            const adds = [
                () => (a.stores["manga"] = [catalogTitle({ addedAt: Date.now(), updatedAt: Date.now() })]),
                () => (b.stores["manga"] = [onSite()])
            ]
            for (const add of shuffled(adds, random)) {
                tick()
                add()
            }
            a.stores["sourceLinks"] = [
                {
                    mangaId: CATALOG,
                    sourceId: "anilist.co",
                    url: "https://anilist.co/manga/555",
                    addedAt: 1,
                    updatedAt: 1
                }
            ]
            await syncTimes(1, ...shuffled([a, b], random))
            await syncTimes(2, a, b)
            const c = newDevice("C")
            await sync(c)
            const link = a.stores["sourceLinks"] as { sourceId: string; url: string; sourceMangaId?: string }[]
            const linked = link.map(({ sourceId, url, sourceMangaId }) => [sourceId, url, sourceMangaId])
            const site = "https://demo.example/manga/d"
            return {
                right: all(sites(a, b, c), [CATALOG, "demo", site, false]) && all(linked, ["demo", site, "d"]),
                ended: [sites(a, b, c), linked]
            }
        },
        { orders: [1, 2, 3, 4, 5, 6, 7, 8, 9] }
    )
    // The same series is on the account under its site, from B.
    const HARBOR_ON_SITE = "demo:manga:d"
    const named = { title: "Harbor of the North", normalizedTitle: "harbor of the north", anilistId: 555 }
    const addedApart = async (catalog: Partial<LibraryManga>, bFirst: boolean, random: () => number) => {
        const [a, b] = [newDevice("A"), newDevice("B")]
        await syncTimes(1, a, b)
        const adds = [
            () => (b.stores["manga"] = [title(HARBOR_ON_SITE, { ...named, lastReadChapterNumber: 4 })]),
            () => (a.stores["manga"] = [catalogTitle({ ...named, ...catalog })])
        ]
        for (const add of shuffled(adds, random)) {
            tick()
            add()
        }
        await syncTimes(1, ...(bFirst ? [b, a] : [a, b]))
        return { a, b, settle: () => syncTimes(2, a, b) }
    }
    scenario("under two ids with one AniList number is one title when only one was sent", async random => {
        const reading = { lastReadChapterNumber: 6, lastReadAt: Date.now(), rating: 4, notes: "from A" }
        const { a, b, settle } = await addedApart(reading, true, random)
        await settle()
        const ids = titlesEverywhere(a, b)
        const fields = ["lastReadChapterNumber", "rating", "notes", "sourceId", "manualTracking"]
        const values = fields.map(field => everywhere(HARBOR_ON_SITE, field, a, b))
        const wanted = [6, 4, "from A", "demo", null]
        const wasSent = account.rows.has(CATALOG)
        return {
            right: all(ids, [HARBOR_ON_SITE]) && values.every((held, i) => all(held, wanted[i])) && !wasSent,
            ended: [ids, values, wasSent]
        }
    })
    // A title added from the catalog, or one of a file of another reader that is brought in before the first sync.
    scenario("the tags of a copy that joins the account's title come beside those it has", async (random, seed) => {
        const b = newDevice("B", title(HARBOR_ON_SITE, { ...named, categories: ["Favourites", "Shelf"] }))
        await sync(b)
        const a = newDevice("A", catalogTitle({ ...named, categories: ["Weekly", "Shelf"] }))
        if (seed % 2) await rate(a, CATALOG, 4)
        for (const step of shuffled([() => sync(a), () => sync(b)], random)) await step()
        await syncTimes(2, a, b)
        const c = newDevice("C")
        await sync(c)
        const ended = everywhere(HARBOR_ON_SITE, "categories", a, b, c)
        return { right: all(ended, ["Favourites", "Shelf", "Weekly"]), ended }
    })
    for (const how of ["the sync joined", "the reader merged"]) {
        scenario(`Remove on a page still open on a copy ${how} into it leaves the title`, async random => {
            const mine = { ...named, rating: 5, lastReadChapterNumber: 90 }
            const [a, b] = (await sharing(["A", "B"], title("y"), title(HARBOR_ON_SITE, mine))) as [Device, Device]
            await on(b, () => (tick(), db.manga.put(catalogTitle(named))))
            if (how === "the reader merged") await merge(b, HARBOR_ON_SITE, CATALOG)
            else await sync(b)
            const joined = titlesOf(b).length === 2
            await on(b, () => (tick(), answerRequest({ type: "library:remove", mangaId: CATALOG }, {} as never)))
            for (const step of shuffled([() => sync(a), () => sync(b)], random)) await step()
            await syncTimes(2, a, b)
            const ended = [titlesEverywhere(a, b), everywhere(HARBOR_ON_SITE, "rating", a, b)]
            return { right: joined && all(ended[0]!, [HARBOR_ON_SITE]) && all(ended[1]!, 5), ended }
        })
    }
    // The one on the account keeps its id and takes the site of the other.
    scenario("under two ids with one AniList number is one title when the catalog's was sent first", async random => {
        const { a, b, settle } = await addedApart({ lastReadChapterNumber: 2, notes: "from A" }, false, random)
        await rate(a, CATALOG, 4)
        await settle()
        const [ids, onSites] = [titlesEverywhere(a, b), sites(a, b)]
        const fields = ["lastReadChapterNumber", "rating", "notes"]
        const values = fields.map(field => everywhere(CATALOG, field, a, b))
        const right =
            all(ids, [CATALOG]) && all(onSites, [CATALOG, "demo", "https://demo.example/manga/demo:manga:d", false])
        const wanted = [4, 4, "from A"]
        return { right: right && values.every((held, i) => all(held, wanted[i])), ended: [ids, onSites, values] }
    })
    // Sent at the same moment, or by a version that did not join them. An account that names no reason for a removal
    // could cost another device what it read in the one that goes.
    scenario(
        "under two ids with one AniList number is one title when both are on the account",
        async random => {
            const { a, b, settle } = await addedApart({ lastReadChapterNumber: 6 }, true, random)
            await note(b, HARBOR_ON_SITE, "from B")
            await sync(b)
            const old = catalogTitle({ ...named, rating: 5, notes: "from A", updatedAt: Date.now() })
            account.apply([toSyncItem(old)] as never)
            const c = newDevice("C")
            for (const device of shuffled([a, b, c], random)) await sync(device)
            const own = titlesOf(c).find(({ anilistId }) => anilistId === 555)!.id
            await readTo(c, own, 9)
            await settle()
            await syncTimes(2, c, a, b)
            const ids = titlesEverywhere(a, b, c)
            const fields = ["lastReadChapterNumber", "rating", "notes"]
            const values = fields.map(field => everywhere(HARBOR_ON_SITE, field, a, b, c))
            const wanted = [9, 5, "from A\n\nfrom B"]
            const right = all(ids, [HARBOR_ON_SITE]) && values.every((held, i) => all(held, wanted[i]))
            return { right, ended: [ids, values] }
        },
        { open: "WEEB-82" }
    )
    scenario("one with another name or on two sites stays by itself", async (random, seed) => {
        const [a, b] = [newDevice("A"), newDevice("B")]
        await syncTimes(1, a, b)
        const other = { title: "Harbor of the South", normalizedTitle: "harbor of the south" }
        a.stores["manga"] = [catalogTitle(seed % 2 ? { ...named, ...other } : named)]
        const onDemo = title(HARBOR_ON_SITE, { ...named, lastReadChapterNumber: 4 })
        b.stores["manga"] = seed % 2 ? [onDemo] : [onDemo, title("s", named)]
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        const wanted = [CATALOG, HARBOR_ON_SITE, ...(seed % 2 ? [] : ["s"])]
        return ends(titlesEverywhere(a, b), wanted)
    })
    // An older version read the catalog title on and had not sent that. It keeps sending it under that id.
    scenario("a device on 0.35.3 that read the catalog title on keeps that reading on the account", async random => {
        const { a, b, settle } = await addedApart({ lastReadChapterNumber: 6 }, true, random)
        const read = { lastReadChapterNumber: 30, lastReadAt: Date.now(), updatedAt: Date.now() }
        account.apply([toSyncItem(catalogTitle({ ...named, ...read }))] as never)
        await settle()
        const furthest = [a, b].map(device => Math.max(...titlesOf(device).map(row => row.lastReadChapterNumber ?? 0)))
        const onAccount = Math.max(
            ...[...account.live().values()].map(row => Number(row["lastReadChapterNumber"] ?? 0))
        )
        return ends([...furthest, onAccount], 30)
    })
    scenario("merged on A keeps the site and is still checked", async (random, seed) => {
        const devices = await sharing(
            ["A", "B"],
            catalogTitle({ lastReadChapterNumber: seed % 4 > 1 ? 9 : 3 }),
            title("s", { lastReadChapterNumber: seed % 4 > 1 ? 3 : 9 })
        )
        const [a, b] = devices as [Device, Device]
        const [kept, other] = seed % 2 ? [CATALOG, "s"] : ["s", CATALOG]
        if (random() < 0.5) await rate(b, kept!, 4)
        await merge(a, kept!, other!)
        await syncTimes(1, ...shuffled(devices, random))
        await syncTimes(2, a, b)
        const c = newDevice("C")
        await sync(c)
        const read = everywhere(kept!, "lastReadChapterNumber", a, b, c)
        const ended = sites(a, b, c)
        return {
            right: all(ended, [kept, "demo", "https://demo.example/manga/s", false]) && all(read, 9),
            ended: [ended, read]
        }
    })
})

describe("one value changed on both devices", () => {
    // Rates and syncs in any order, then one last rating: it must stand.
    async function lastRating(
        random: () => number,
        { loses = false, ahead = 0, apart = false, met = false }
    ): Promise<Ending> {
        const [a, b] = (await sharing(["A", "B"], title("t", { rating: 1 }))) as [Device, Device]
        const skew = ahead || (apart ? SKEWS[Math.floor(random() * 3)]! : 0)
        const syncs = (device: Device, mayLose = loses) =>
            anHourLater(device === a ? skew : 0, async () => {
                losePush = mayLose && random() < 0.5
                await on(device, runAccountSync)
                losePush = false
            })
        let last = 1
        const rates = (device: Device) =>
            anHourLater(device === a ? skew : 0, () => rate(device, "t", (last = 2 + Math.floor(random() * 4))))
        const either = () => (random() < 0.5 ? a : b)
        for (let i = 0; i < 5; i++) {
            const device = either()
            await (random() < 0.6 ? rates(device) : syncs(device))
        }
        if (met) for (const device of [a, b, a]) await syncs(device)
        await rates(either())
        for (const device of shuffled([a, b], random)) await syncs(device)
        for (const device of [a, b, a, b]) await syncs(device, false)
        return ends(everywhere("t", "rating", a, b), last)
    }

    scenario("the last rating stands, clocks minutes apart", random => lastRating(random, { apart: true }), {
        open: "no ticket yet",
        orders: [6, 7, 8]
    })
    scenario("the last rating stands when answers to a push get lost", random => lastRating(random, { loses: true }), {
        open: "WEEB-85",
        orders: [16, 17, 18, 19, 20]
    })
    // One device's clock says nothing about the order: the same orders end wrong as with both clocks right.
    scenario("the last rating stands with A's clock a day ahead", random => lastRating(random, { ahead: DAY }), {
        open: "no ticket yet",
        orders: [7, 8, 14]
    })
    scenario("the last rating stands on devices that had met, A's clock a day ahead", random =>
        lastRating(random, { ahead: DAY, met: true })
    )
    scenario("the last rating stands with both clocks right", random => lastRating(random, {}), {
        open: "no ticket yet",
        orders: [7, 8, 14]
    })
    // The account was left with times of a day from now by a device on an older version.
    scenario("the last edits stand on a title the account holds from the day after", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t", { latestChapterNumber: 9 }))) as [Device, Device]
        await readTo(a, "t", 3)
        await syncTimes(1, a, b)
        const late = Date.now() + DAY
        const stamps = { readingStatusUpdatedAt: late, progressResetAt: late, latestResetAt: late }
        const held = { ...account.rows.get("t")!, ...stamps, readingStatus: "paused", clientUpdatedAt: late }
        account.rows.set("t", { ...held, ...{ updatedAt: Date.now() }, seq: ++account.seq })
        await syncTimes(1, a, b)
        const acts = [
            (device: Device) => rate(device, "t", 5),
            (device: Device) => readTo(device, "t", 4),
            (device: Device) => checkFindsChapter(device, "t", 10),
            (device: Device) =>
                on(
                    device,
                    () => (tick(), send(libraryHandlers, { type: "library:status", mangaId: "t", status: "dropped" }))
                )
        ]
        for (const act of shuffled(acts, random)) {
            tick(HOUR)
            const device = random() < 0.5 ? a : b
            await act(device)
            await syncTimes(1, ...shuffled([a, b], random))
        }
        await syncTimes(2, a, b)
        const { seq } = account
        await syncTimes(1, a, b)
        const fields = ["rating", "lastReadChapterNumber", "latestChapterNumber", "readingStatus"]
        const ended = fields.map(field => everywhere("t", field, a, b))
        const wanted = [5, 4, 10, "dropped"]
        return { right: ended.every((values, i) => all(values, wanted[i])) && account.seq === seq, ended }
    })

    // Then one of them changes or clears the joined note: the text it had does not return.
    scenario("notes written on both devices for a title both added are joined", async (random, seed) => {
        const [a, b, c] = [newDevice("A"), newDevice("B"), newDevice("C")]
        await syncTimes(1, a, b)
        for (const device of [a, b]) {
            tick()
            device.stores["manga"] = [title("t")]
        }
        for (const device of shuffled([a, b], random)) await note(device, "t", `note ${device.name}`)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        await syncTimes(1, c)
        const joined = everywhere("t", "notes", a, b, c)
        const later = seed % 2 ? "changed" : ""
        await note(random() < 0.5 ? a : b, "t", later)
        await syncTimes(2, ...shuffled([a, b, c], random))
        const after = everywhere("t", "notes", a, b, c).map(text => text ?? "")
        return { right: all(joined, "note A\n\nnote B") && all(after, later), ended: [joined, after] }
    })
    // Then one of them takes a tag off: it does not return.
    scenario("tags put on both devices for a title both added are all kept", async (random, seed) => {
        const [a, b, c] = [newDevice("A"), newDevice("B"), newDevice("C")]
        await syncTimes(1, a, b)
        for (const device of [a, b]) {
            tick()
            device.stores["manga"] = [title("t")]
        }
        if (seed % 3 === 0) await sync(random() < 0.5 ? a : b)
        for (const device of shuffled([a, b], random)) await tag(device, "t", "both", `from ${device.name}`)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        await syncTimes(1, c)
        const sorted = () => everywhere("t", "categories", a, b, c).map(tags => [...((tags as string[]) ?? [])].sort())
        const joined = sorted()
        await tag(random() < 0.5 ? a : b, "t", "both", "from B")
        await syncTimes(2, ...shuffled([a, b, c], random))
        const after = sorted()
        const right = all(joined, ["both", "from A", "from B"]) && all(after, ["both", "from B"])
        return { right, ended: [joined, after] }
    })
    scenario(
        "of notes edited apart after a sync the later one stands",
        async random => {
            const [a, b] = (await sharing(["A", "B"], title("t", { notes: "base" }))) as [Device, Device]
            const [first, last] = shuffled([a, b], random) as [Device, Device]
            for (const device of [first, last]) await note(device, "t", `note ${device.name}`)
            await syncTimes(1, ...shuffled([a, b], random))
            await syncTimes(2, a, b)
            return ends(everywhere("t", "notes", a, b), `note ${last.name}`)
        },
        { open: "no ticket yet" }
    )
    scenario(
        "a note over the account's limit does not hold back the reading position",
        async () => {
            const limit = noteLimit()
            const [a, b] = (await sharing(["A", "B"], title("t", { lastReadChapterNumber: 5 }))) as [Device, Device]
            await note(a, "t", "n".repeat(limit + 1))
            await readTo(a, "t", 9)
            await syncTimes(2, a, b)
            return ends(everywhere("t", "lastReadChapterNumber", a, b), 9)
        },
        { orders: [1] }
    )
})

// What B sets on x and sends, at any time while A takes x out and brings it back as it was before.
describe("a title A removed and brought back before its next sync keeps what B set on it", () => {
    const old = () => title("x", { rating: 2, notes: "old" })
    const ends = async (random: () => number, a: Device, b: Device, ...bringBack: (() => Promise<unknown>)[]) => {
        const onA = [() => remove(a, "x"), ...bringBack]
        const onB = [() => rate(b, "x", 5), () => note(b, "x", "from B"), () => sync(b)]
        while (onA.length + onB.length > 0) {
            const next = random() < onA.length / (onA.length + onB.length) ? onA : onB
            await next.shift()!()
        }
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        const ended = [everywhere("x", "rating", a, b), everywhere("x", "notes", a, b), titlesEverywhere(a, b)]
        return { right: all(ended[0]!, 5) && all(ended[1]!, "from B") && all(ended[2]!, ["x"]), ended }
    }
    scenario("by hand and then from a library file", async random => {
        const [a, b] = (await sharing(["A", "B"], old(), title("y"))) as [Device, Device]
        const file = await on(a, exportDatabase)
        const addAgain = () => on(a, () => (tick(), db.manga.put(title("x"))))
        return ends(random, a, b, addAgain, () => importFile(a, file))
    })
    scenario("with the undo of a source change", async random => {
        const [a, b] = (await sharing(["A", "B"], old(), title("y"))) as [Device, Device]
        const backupId = await on(a, () => (tick(), createBackup("pre-source-change")))
        const undo = { type: "title:source-undo", mangaId: "x", backupId }
        return ends(random, a, b, () => on(a, () => (tick(), send(titleSourcesHandlers, undo))))
    })
})

describe("a library file imported on A", () => {
    scenario("from before A added the site of a title brings no second one", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t"), harbor(DETECTED, 3))) as [Device, Device]
        const file = await on(a, exportDatabase)
        await readTo(b, HARBOR_DETECTED, 7)
        await addSite(a)
        const steps = [
            () => sync(b),
            () => withSiteAdded(() => sync(a)),
            () => withSiteAdded(() => importFile(a, file))
        ]
        for (const step of shuffled(steps, random)) await step()
        const taken = titlesOf(a).map(({ id }) => id)
        for (const device of [a, b, a, b]) await (device === a ? withSiteAdded(() => sync(a)) : sync(b))
        const ended = [taken, everywhere(HARBOR, "lastReadChapterNumber", a), titlesEverywhere(a, b)]
        return { right: !taken.includes(HARBOR_DETECTED) && all(ended[1]!, 7) && all(ended[2]!, [HARBOR, "t"]), ended }
    })
    const undoImport = (device: Device) => goBack(device, "pre-import")

    scenario("keeps a rating that was not sent yet", async random => {
        const [a, b] = (await sharing(["A", "B"], title("x", { rating: 2 }), title("y"))) as [Device, Device]
        const file = await fileWith(b, title("imported"))
        for (const step of shuffled([() => rate(a, "x", 5), () => note(b, "x", "from B")], random)) await step()
        await sync(b)
        await importFile(a, file)
        await syncTimes(2, a, b)
        const values = [everywhere("x", "rating", a, b), everywhere("x", "notes", a, b)]
        return { right: all(values[0]!, 5) && all(values[1]!, "from B"), ended: values }
    })
    scenario("and undone after it synced is gone everywhere", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t"))) as [Device, Device]
        await importFile(a, await fileWith(a, title("imported")))
        await syncTimes(1, ...shuffled([a, b], random))
        if (random() < 0.5) await sync(a)
        await undoImport(a)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        return ends(titlesEverywhere(a, b), ["t"])
    })
    // Checks found a newer chapter, which changes the title on the account without the reader doing anything.
    scenario("and undone is gone everywhere, also with a chapter that came out since", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t"))) as [Device, Device]
        await importFile(a, await fileWith(a, title("imported")))
        await syncTimes(1, a, b)
        const steps = [() => checkFindsChapter(a, "imported", 21), () => checkFindsChapter(b, "imported", 22)]
        for (const step of shuffled([...steps, () => sync(b), () => sync(a)], random)) await step()
        await undoImport(a)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        return ends(titlesEverywhere(a, b), ["t"])
    })
    scenario("and undone when the account's answer to it was lost is gone everywhere", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t"))) as [Device, Device]
        await importFile(a, await fileWith(a, title("imported")))
        losePush = true
        await sync(a).catch(() => undefined)
        if (random() < 0.5) await sync(b)
        await undoImport(a)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        return ends(titlesEverywhere(a, b), ["t"])
    })
    // The account takes the rating before a change of A that is later, so A sends that without hearing of the rating.
    scenario("and rated on B just before A sent something of its own stays when it is undone", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t"))) as [Device, Device]
        await importFile(a, await fileWith(a, title("imported")))
        await syncTimes(1, a, b)
        await rate(b, "imported", 3)
        const [rated] = titlesOf(b).filter(({ id }) => id === "imported")
        await checkFindsChapter(a, "imported", 21)
        account.duringNextPush = async () => {
            const { rating, updatedAt: clientUpdatedAt } = rated!
            const names = { clientId: "imported", title: "imported", normalizedTitle: "imported" }
            const at = account.rules === 2 ? { at: { rating: clientUpdatedAt } } : {}
            account.apply([{ ...names, patch: true, rating, clientUpdatedAt, ...at }] as never)
        }
        await sync(a)
        await undoImport(a)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        return ends(everywhere("imported", "rating", a, b), 3)
    })
    scenario("and read or rated since, on any device, stays when it is undone", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t"))) as [Device, Device]
        await importFile(a, await fileWith(a, title("read"), title("rated"), title("untouched"), title("elsewhere")))
        await syncTimes(1, a, b)
        const acts = shuffled(
            [() => readTo(a, "read", 5), () => rate(a, "rated", 4), () => rate(b, "elsewhere", 3)],
            random
        )
        for (const act of acts) {
            await act()
            if (random() < 0.3) await sync(random() < 0.5 ? a : b)
        }
        await undoImport(a)
        const left = titlesOf(a).map(({ id }) => id)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        const ended = [
            titlesEverywhere(a, b),
            everywhere("read", "lastReadChapterNumber", a, b),
            everywhere("rated", "rating", a, b),
            everywhere("elsewhere", "rating", a, b)
        ]
        return {
            right:
                left.includes("read") &&
                left.includes("rated") &&
                !left.includes("untouched") &&
                all(ended[0]!, ["elsewhere", "rated", "read", "t"]) &&
                all(ended[1]!, 5) &&
                all(ended[2]!, 4) &&
                all(ended[3]!, 3),
            ended: [left, ...ended]
        }
    })
    scenario("and rated on B, which sends that only after the undo, stays", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t"))) as [Device, Device]
        await importFile(a, await fileWith(a, title("imported")))
        await syncTimes(1, a, b)
        await rate(b, "imported", 3)
        await undoImport(a)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        return ends(everywhere("imported", "rating", a, b), 3)
    })
    // With one time for a whole title, the account cannot tell B that the title went because of the import.
    scenario(
        "and rated on B, which sends that only after A sent a new chapter and the undo, stays",
        async random => {
            const [a, b] = (await sharing(["A", "B"], title("t"))) as [Device, Device]
            await importFile(a, await fileWith(a, title("imported")))
            await syncTimes(1, a, b)
            for (const step of shuffled(
                [() => rate(b, "imported", 3), () => checkFindsChapter(a, "imported", 21)],
                random
            ))
                await step()
            await sync(a)
            await undoImport(a)
            await syncTimes(1, a, b)
            await syncTimes(2, a, b)
            return ends(everywhere("imported", "rating", a, b), 3)
        },
        { open: "WEEB-104" }
    )
    scenario("that the account already had stays when it is undone", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t"))) as [Device, Device]
        await on(b, () => (tick(), db.manga.put(title("shared"))))
        const file = await fileWith(a, title("shared"), title("untouched"))
        for (const step of shuffled([() => sync(b), () => importFile(a, file)], random)) await step()
        await sync(b)
        await syncTimes(1, a, b)
        await undoImport(a)
        await syncTimes(2, ...shuffled([a, b], random))
        return ends(titlesEverywhere(a, b), ["shared", "t"])
    })
    scenario("on a new device brings no older note back", async (random, seed) => {
        const [a] = (await sharing(["A"], title("t", { notes: "one\n\ntwo" }))) as [Device]
        const file = await on(a, exportDatabase)
        const text = seed % 2 ? "two" : "three"
        await note(a, "t", text)
        const c = newDevice("C")
        await importFile(c, file)
        await syncTimes(2, ...shuffled([a, c], random))
        return ends(everywhere("t", "notes", a, c), text)
    })
    scenario("after a merge and a clear brings none of those titles back", async random => {
        const [a, b] = (await sharing(["A", "B"], title("x"), title("z"))) as [Device, Device]
        const file = await fileWith(a, title("imported"))
        await merge(a, "z", "x")
        if (random() < 0.3) await sync(a)
        await clearLibrary(a)
        await importFile(a, file)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        return ends(titlesEverywhere(a, b), ["imported"])
    })
    scenario("undone and put back is everywhere again", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t"))) as [Device, Device]
        await importFile(a, await fileWith(a, title("imported")))
        await syncTimes(1, ...shuffled([a, b], random))
        await undoImport(a)
        if (random() < 0.5) await syncTimes(1, ...shuffled([a, b], random))
        await undoImport(a)
        await syncTimes(2, ...shuffled([a, b], random))
        return ends(titlesEverywhere(a, b), ["imported", "t"])
    })
})

describe("an account that begins to date every value, or stops", () => {
    // What a device sent since the last look, as "GET ext/1", with the rows of each push.
    function requests() {
        const sent = fetchMock.mock.calls.flatMap(([input, init]) => {
            const { pathname, searchParams } = new URL(String(input))
            if (pathname !== "/api/sync/v2") return []
            const { items = [] } = JSON.parse(String(init?.body ?? "{}")) as { items?: Row[] }
            const asked = `${init?.method ?? "GET"} ${new Headers(init?.headers).get("X-SH-Sync")}`
            return [{ asked: searchParams.has("cursor") ? `${asked} on` : asked, items }]
        })
        fetchMock.mockClear()
        return sent
    }
    const asked = () => requests().map(request => request.asked)
    const rulesOf = (device: Device) => (device.profile as { rules?: number }).rules
    const shownTimes = (device: Device) => (device.stores["syncShadow"] as Row[]).filter(shadow => "at" in shadow)
    const pairOf = async (...titles: LibraryManga[]) => {
        await startOver()
        const pair = (await sharing(["A", "B"], ...titles)) as [Device, Device]
        requests()
        return pair
    }

    it("sends nothing new to an account that does not", async () => {
        const [a, b] = await pairOf(title("t"), title("gone"), title("m"), title("y"))
        await rate(a, "t", 4)
        await merge(a, "y", "m")
        await remove(a, "gone")
        await syncTimes(2, a, b)
        await clearLibrary(b)
        await syncTimes(2, b, a)
        const sent = requests()
        expect(new Set(sent.map(request => request.asked.replace(" on", "")))).toEqual(
            new Set(["GET ext/1", "POST ext/1"])
        )
        const items = sent.flatMap(request => request.items)
        expect(items.length).toBeGreaterThan(4)
        for (const item of items) {
            expect(item).not.toHaveProperty("at")
            expect(item).not.toHaveProperty("removed")
            if (item["deleted"]) expect(item).not.toHaveProperty("lastReadChapterNumber")
        }
        expect(rulesOf(a)).toBeUndefined()
    })

    it("is asked for its times with the next request, and gives all titles again", async () => {
        const [a] = await pairOf(title("t", { rating: 2 }))
        account.rules = 2
        await sync(a)
        expect(asked().slice(0, 2)).toEqual(["GET ext/1", "GET ext/2"])
        expect(rulesOf(a)).toBe(2)
        await rate(a, "t", 5)
        await sync(a)
        const sent = requests()
        expect(sent.map(request => request.asked)).toEqual(["GET ext/2 on", "POST ext/2"])
        expect(sent.at(-1)!.items).toMatchObject([{ clientId: "t", rating: 5, at: { rating: Date.now() - 1000 } }])
    })

    it("and first says so in the answer to a push, is asked with the next sync", async () => {
        const [a] = await pairOf(title("t", { rating: 2 }))
        await rate(a, "t", 5)
        const apply = account.apply.bind(account)
        account.apply = (items, client) => {
            account.rules = 2
            return apply(items, client)
        }
        await sync(a)
        account.apply = apply
        expect(account.rows.get("t")).toMatchObject({ rating: 5 })
        requests()
        await sync(a)
        expect(asked()[0]).toBe("GET ext/2")
        expect(shownTimes(a)).toHaveLength(1)
    })

    it("and stops is sent no time any more, not even in the sync that hears of it", async () => {
        const [a, b] = await pairOf(title("t", { rating: 2 }), title("gone"))
        account.rules = 2
        await syncTimes(2, a, b)
        expect(shownTimes(a)).not.toHaveLength(0)
        account.rules = 1
        await rate(a, "t", 5)
        await remove(a, "gone")
        requests()
        await sync(a)
        const sent = requests()
        expect(sent.map(request => request.asked)).toEqual(["GET ext/2 on", "POST ext/1", "POST ext/1"])
        for (const item of sent.flatMap(request => request.items)) {
            expect(item).not.toHaveProperty("at")
            expect(item).not.toHaveProperty("removed")
        }
        expect([rulesOf(a), shownTimes(a)]).toEqual([undefined, []])
        await syncTimes(1, b, a)
        expect(everywhere("t", "rating", a, b)).toEqual([5, 5, 5])
        expect(titlesEverywhere(a, b)).toEqual([["t"], ["t"], ["t"]])
    })

    it.each([1, 2] as const)(
        "keeps a note written later than another device's after a file joined its own (rules %i)",
        async rules => {
            const [a, b] = await pairOf(title("t", { notes: "old" }), title("y"))
            account.rules = rules
            await syncTimes(1, a, b)
            await note(b, "t", "from B")
            await sync(b)
            await note(a, "t", "from A")
            await importFile(a, await fileWith(a, title("t", { notes: "in the file" })))
            await syncTimes(2, a, b)
            for (const notes of everywhere("t", "notes", a, b)) expect(notes).toContain("from A")
        }
    )

    it.each([1, 2] as const)(
        "keeps a note not sent yet when the import that joined it is undone (rules %i)",
        async rules => {
            const [a, b] = await pairOf(title("t", { notes: "old" }), title("y"))
            account.rules = rules
            await syncTimes(1, a, b)
            const file = await fileWith(a, title("t", { notes: "in the file" }))
            await note(b, "t", "from B")
            await sync(b)
            await note(a, "t", "from A")
            await importFile(a, file)
            await goBack(a, "pre-import")
            await syncTimes(2, a, b)
            expect(everywhere("t", "notes", a, b)).toEqual(["from A", "from A", "from A"])
        }
    )

    it("lets a note from another device stand over the older one that a restore point puts back", async () => {
        const [a, b] = await pairOf(title("t", { notes: "old" }), title("y"))
        account.rules = 2
        await note(a, "t", "from A")
        await syncTimes(1, a, b)
        const file = await fileWith(a, title("t", { notes: "in the file" }))
        await note(b, "t", "from B")
        await importFile(a, file)
        await goBack(a, "pre-import")
        await syncTimes(2, b, a)
        expect(everywhere("t", "notes", a, b)).toEqual(["from B", "from B", "from B"])
    })

    // What was done while the account still went by the title goes out with the time it was done at.
    it.each(["A", "B"])("counts what was done before by when it was done, %s first", async first => {
        const [a, b] = await pairOf(title("t", { rating: 1, notes: "old" }), title("y"))
        await rate(a, "t", 2)
        await note(b, "t", "from B")
        await rate(b, "t", 5)
        await note(a, "t", "later from A")
        account.rules = 2
        await syncTimes(2, ...(first === "A" ? [a, b] : [b, a]))
        expect(everywhere("t", "rating", a, b)).toEqual([5, 5, 5])
        expect(everywhere("t", "notes", a, b)).toEqual(["later from A", "later from A", "later from A"])
    })

    // Each value is given on one device only, so its last one is right whatever the account goes by. Answers get lost.
    it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
        "begins and stops at any moment: every value ends as given last (order %i)",
        async seed => {
            await startOver()
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const devices = (await sharing(["A", "B", "C"], title("t"), title("gone"), title("y"))) as [
                Device,
                Device,
                Device
            ]
            const [a, b, c] = devices
            const last: Row = {}
            const acts = [
                () => rate(a, "t", (last["rating"] = 1 + Math.floor(random() * 5))),
                () => note(b, "t", (last["notes"] = `note ${Math.floor(random() * 100)}`)),
                () => readTo(c, "t", (last["lastReadChapterNumber"] = Number(last["lastReadChapterNumber"] ?? 0) + 1)),
                async () => void (account.rules = account.rules === 2 ? 1 : 2),
                async () => {
                    losePush = random() < 0.3
                    await on(devices[Math.floor(random() * 3)]!, runAccountSync)
                    losePush = false
                }
            ]
            for (let i = 0; i < 24; i++) {
                await acts[Math.min(4, Math.floor(random() * 7))]!()
                if (i === 12) await remove(devices[Math.floor(random() * 3)]!, "gone")
            }
            await syncTimes(3, ...devices)
            for (const [field, value] of Object.entries(last)) {
                expect(everywhere("t", field, ...devices), field).toEqual([value, value, value, value])
            }
            expect(titlesEverywhere(...devices)).toEqual([["t"], ["t"], ["t"], ["t"]])
        }
    )

    it("gets no more than 4 MB at once", async () => {
        const [a] = await pairOf(title("y"))
        account.rules = 2
        account.limits = { notes: 20_000 }
        await sync(a)
        requests()
        await on(a, () =>
            db.manga.bulkPut(Array.from({ length: 250 }, (_, i) => title(`t${i}`, { notes: "n".repeat(20_000) })))
        )
        await sync(a)
        const pushes = requests().flatMap(({ items }) => (items.length > 0 ? [JSON.stringify({ items }).length] : []))
        expect(pushes).toHaveLength(2)
        for (const size of pushes) expect(size).toBeLessThan(4_100_000)
        expect(account.live().size).toBe(251)
    })
})

// Seconds lie between the acts, and every device's clock is right or half a minute off: times the account takes although
// they have not come yet. What a device heard of came before what the reader does there, whatever the clocks say.
describe("devices with clocks up to half a minute apart", () => {
    const OFF = [0, 30_000, -30_000]
    const pushes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").length

    async function apart(random: () => number, ...titles: LibraryManga[]) {
        const devices = (await sharing(["A", "B", "C"], ...titles)) as [Device, Device, Device]
        const some = (of: readonly number[]) => of[Math.floor(random() * of.length)]!
        const clocks = new Map(devices.map(device => [device, some(OFF)]))
        const at = (device: Device, act: () => Promise<unknown>) => later(1000, clocks.get(device)!, act)
        const syncs = async (device: Device) => {
            losePush = random() < 0.3
            await at(device, () => on(device, runAccountSync))
            losePush = false
        }
        // Everyone hears of everything while the times are still ahead, and then nobody has anything to write.
        const settles = async (): Promise<boolean> => {
            for (let i = 0; i < 3; i++) for (const device of shuffled(devices, random)) await syncs(device)
            for (const device of [...devices, ...devices]) await at(device, () => sync(device))
            const before = [account.seq, pushes()]
            for (const device of [...devices, ...devices]) await at(device, () => sync(device))
            return JSON.stringify([account.seq, pushes()]) === JSON.stringify(before)
        }
        return { devices, clocks: [...clocks.values()], at, syncs, settles }
    }

    type Do = (device: Device) => Promise<unknown>
    const removes: Do = device => remove(device, "x")
    const adds: Do = device => on(device, () => (tick(), db.manga.put(title("x", { rating: 1 }))))
    const joins: Do = device => merge(device, "x", "l")
    const gone = (...devices: Device[]) => ends(titlesEverywhere(...devices), ["l"])
    const field =
        (name: string, wanted: unknown) =>
        (...devices: Device[]) =>
            ends(
                everywhere("x", name, ...devices).map(value => value || null),
                wanted
            )
    const heard: Record<string, [first: Do, second: Do, ending: (...devices: Device[]) => Ending]> = {
        "rated, then removed": [device => rate(device, "x", 5), removes, gone],
        "read, then removed": [device => readTo(device, "x", 9), removes, gone],
        "read, then the library cleared": [
            device => readTo(device, "x", 9),
            clearLibrary,
            (...devices) => ends(titlesEverywhere(...devices), [])
        ],
        "removed, then added again": [removes, adds, field("rating", 1)],
        "rated, then rated lower": [device => rate(device, "x", 5), device => rate(device, "x", 2), field("rating", 2)],
        "noted, then the note cleared": [
            device => note(device, "x", "a"),
            device => on(device, () => (tick(), setMangaNote("x", undefined))),
            field("notes", null)
        ],
        "removed and added again, then removed": [async device => (await removes(device), adds(device)), removes, gone],
        "removed and added again, then joined into another": [
            async device => (await removes(device), adds(device)),
            device => merge(device, "l", "x"),
            gone
        ],
        "another joined into it, then removed": [joins, removes, (...devices) => ends(titlesEverywhere(...devices), [])]
    }
    const secondStands = (name: string) => {
        const [first, second, ending] = heard[name]!
        const act: Act = async random => {
            const held = [title("x"), title("l"), title("y")]
            const { devices, clocks, at, syncs, settles } = await apart(random, ...held)
            const [a, b] = devices
            await at(a, () => first(a))
            await at(a, () => sync(a))
            await at(b, () => sync(b))
            await at(b, () => second(b))
            for (const device of shuffled(devices, random)) await syncs(device)
            const isQuiet = await settles()
            const { right, ended } = ending(...devices)
            return { right: right && isQuiet, ended: { clocks, isQuiet, ended } }
        }
        play(`${name} on a device that had heard of it: the second stands`, act, 2, { orders: MANY })
    }
    for (const name of Object.keys(heard)) secondStands(name)

    play(
        "a title joined into another after it was joined with a third stays when the remover knew only of the first",
        async random => {
            const held = [title("x"), title("l"), title("m", { lastReadChapterNumber: 9 }), title("y")]
            const { devices, clocks, at, syncs, settles } = await apart(random, ...held)
            const [a, b, c] = devices
            await at(a, () => joins(a))
            await at(a, () => sync(a))
            for (const device of [b, c]) await at(device, () => sync(device))
            await at(b, () => merge(b, "x", "m"))
            await at(b, () => sync(b))
            await at(c, () => removes(c))
            for (const device of shuffled(devices, random)) await syncs(device)
            const isQuiet = await settles()
            const { right, ended } = ends(everywhere("x", "lastReadChapterNumber", ...devices), 9)
            return { right: right && isQuiet, ended: { clocks, isQuiet, ended } }
        },
        2,
        { orders: MANY }
    )

    play(
        "a title removed after a join by a clock ahead stays when it was read on in the seconds after the removal",
        async random => {
            const devices = await sharing(["A", "B", "C"], title("x"), title("l"), title("y"))
            const [a, b, c] = devices as [Device, Device, Device]
            const onA = (act: () => Promise<unknown>) => later(1000, 30_000, act)
            await onA(() => joins(a))
            await onA(() => sync(a))
            await syncTimes(1, b, c)
            await removes(b)
            await readTo(c, "x", 6)
            for (const device of [...shuffled(devices, random), ...devices, ...devices])
                await (device === a ? onA(() => sync(a)) : sync(device))
            return ends(everywhere("x", "lastReadChapterNumber", ...devices), 6)
        },
        2,
        { orders: MANY }
    )

    play(
        "whatever the three do without hearing of each other ends the same everywhere, and nobody writes on",
        async random => {
            const { devices, clocks, at, syncs, settles } = await apart(random, title("x"), title("l"), title("y"))
            const some = <T>(of: readonly T[]) => of[Math.floor(random() * of.length)]!
            const acts: Do[] = [
                device => rate(device, "x", some([3, 4])),
                device => note(device, "x", some(["a", "b"])),
                device => tag(device, "x", some(["one", "two"])),
                device => hold(device, "x", some([true, false])),
                device => setStatus(device, "x", some(["paused", "dropped"])),
                device => readTo(device, "x", some([5, 6])),
                removes,
                adds,
                syncs,
                syncs
            ]
            for (let i = 0; i < 12; i++) {
                const [device, act] = [some(devices), some(acts)]
                const isHere = titlesOf(device).some(({ id }) => id === "x")
                if (act === syncs) await syncs(device)
                else if (isHere !== (act === adds)) await at(device, () => act(device))
            }
            const isQuiet = await settles()
            const ended = [
                titlesEverywhere(...devices),
                ...["rating", "notes", "categories", "onHold", "readingStatus", "lastReadChapterNumber"].map(name =>
                    everywhere("x", name, ...devices)
                )
            ]
            return {
                right: isQuiet && ended.every(values => all(values, values[0])),
                ended: { clocks, isQuiet, ended }
            }
        },
        2,
        { orders: Array.from({ length: 40 }, (_, i) => i + 1) }
    )
})

it("no order of a scenario broke off", () => {
    expect(stopped).toEqual([])
})
