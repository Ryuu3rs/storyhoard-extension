import {
    abortAniListSync,
    aniList,
    aniListStatusToLocal,
    chapterUrl,
    converge,
    db,
    fetchMock,
    getProtected,
    on,
    resolveStatusSync,
    runAniListSync,
    runDueAniListSync,
    setProtected,
    startWith,
    tick,
    title,
    titles,
    type Device
} from "./two-devices"
import { afterEach, beforeEach, expect, vi } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { FakeAniList, refused } from "./fake-anilist"

// The two devices of two-devices.ts with AniList: its answers given one by one, or one AniList account for both.

// One AniList pass on the loaded device, AniList answering `entry` for every title. `during` runs while AniList is
// asked about one.
export async function aniListPass(
    directions: { push: boolean; pull: boolean },
    entry: Record<string, unknown>,
    during?: () => Promise<void>
) {
    aniList.getAniListConfig.mockResolvedValue({
        token: "t",
        autoSync: false,
        syncMembership: false,
        statusPush: directions.push,
        statusPull: directions.pull
    })
    aniList.setAniListConfig.mockResolvedValue({})
    aniList.getViewerListEntry.mockImplementation(async () => {
        tick()
        await during?.()
        tick()
        return entry
    })
    aniList.saveMediaStatus.mockReset()
    aniList.saveMediaStatus.mockResolvedValue(undefined)
    const realTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void) => {
        fn()
        return 0
    }) as never
    try {
        return await runAniListSync()
    } finally {
        globalThis.setTimeout = realTimeout
    }
}

export let server: FakeAniList
export let kept: Map<Device, { config: unknown; round: unknown }>
const realSetTimeout = globalThis.setTimeout

// For the tests of a describe block: both devices sync with one AniList account, kept by `server`, and no wait is real.
export function onOneAniListAccount() {
    beforeEach(async () => {
        const real = await vi.importActual<typeof import("../features/anilist/anilist")>("../features/anilist/anilist")
        for (const name of Object.keys(aniList) as (keyof typeof aniList)[]) {
            aniList[name].mockReset().mockImplementation(real[name] as never)
        }
        server = new FakeAniList()
        kept = new Map()
        const other = fetchMock.getMockImplementation()!
        fetchMock.mockImplementation(async (input, init) =>
            String(input).startsWith("https://graphql.anilist.co") ? server.answer(init) : other(input, init)
        )
        vi.stubGlobal("setTimeout", (run: () => void) => {
            run()
            return 0
        })
    })
    afterEach(() => {
        vi.stubGlobal("setTimeout", realSetTimeout)
        for (const mock of Object.values(aniList)) mock.mockReset()
    })
}

export const link = (device: Device, switches: object) =>
    kept.set(device, {
        config: { token: device.name, autoSync: true, syncMembership: false, ...switches },
        round: undefined
    })

// One part of a sync on `device`, ended by the first `requests` answers when that is given.
export async function part(
    device: Device,
    cut?: { requests: number; how: "busy" | "silent" | "update" },
    during?: () => Promise<void>,
    run: () => Promise<unknown> = runAniListSync
) {
    const held = kept.get(device) ?? {
        config: { token: device.name, autoSync: true, syncMembership: true, statusPush: true, statusPull: true },
        round: undefined
    }
    await on(device, async () => {
        await setProtected("anilistConfig", held.config)
        await setProtected("anilistRound", held.round)
        let answered = 0
        server.before = async () => {
            tick()
            if (answered === 1) await during?.()
            if (cut === undefined || answered++ < cut.requests) return
            if (cut.how === "update") abortAniListSync()
            else if (cut.how === "busy") return refused(429, "Too Many Requests.")
            else throw new TypeError("Failed to fetch")
        }
        await run()
        server.before = undefined
        const { round } = (await getProtected("anilistConfig")) as { round?: { waitUntil?: number } }
        // The alarm waits as long as AniList has to be left alone.
        if (round?.waitUntil) vi.setSystemTime(Math.max(Date.now(), round.waitUntil))
        kept.set(device, { config: await getProtected("anilistConfig"), round: await getProtected("anilistRound") })
    })
    return (kept.get(device)!.config as { round?: { done: number } }).round
}

// The rounds go on until each device has done every title once more.
export async function finish(device: Device) {
    for (let parts = 0; await part(device); parts++) expect(parts, "a round ends").toBeLessThan(5)
    await part(device)
}

export const row = (id: string, anilistId: number, extra: Partial<LibraryManga> = {}) =>
    title(id, {
        anilistId,
        lastReadChapterNumber: 9,
        lastReadChapterUrl: chapterUrl(id, 9),
        lastReadAt: Date.now() - 10_000_000,
        latestChapterNumber: 60,
        ...extra
    })

// --- a status that goes back and forth ----------------------------------------------------------------------

export const MINUTE = 60_000
export const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE)
export const BOTH = { statusPush: true, statusPull: true }
export const PUSH = { statusPush: true }
export const PULL = { statusPull: true }
export type Status = LibraryManga["readingStatus"]
export const thereAs = (status: Status) => status?.toUpperCase() ?? "CURRENT"

// 0.35.3 with statuses going both ways, for the title "t". It goes by the time of the whole entry, which the
// number it sends first moves, and stamps what it takes over with the start of its sync.
export const oldVersionSync = (device: Device) =>
    on(device, async () => {
        const list = server.account(device.name)
        const startedAt = Date.now()
        const { lastReadChapterNumber = 0, lastReadAt = 0, ...manga } = (await db.manga.get("t"))!
        if (lastReadChapterNumber > list.get(7)!.progress) {
            tick()
            server.change(list, 7, { progress: lastReadChapterNumber })
        }
        const { status, updatedAt } = list.get(7)!
        const decision = resolveStatusSync({
            local: {
                kind: manga.readingStatus ?? "reading",
                ts: manga.readingStatusUpdatedAt ?? lastReadAt,
                explicit: manga.readingStatus !== undefined
            },
            remote: { status, ts: updatedAt * 1000 },
            push: true,
            pull: true
        })
        if (decision.action === "push") server.change(list, 7, { status: decision.status })
        if (decision.action !== "pullLocal") return
        const { readingStatus } = aniListStatusToLocal(decision.status)
        await titles.setReadingStatus("t", readingStatus ?? undefined, startedAt)
    })

export const syncing = (switches: object) => (device: Device) => {
    if (!kept.has(device)) link(device, switches)
    return part(device, undefined, undefined, runDueAniListSync)
}

export type AniListSync = (device: Device) => Promise<unknown>

export async function open(was: Status, ...more: LibraryManga[]) {
    const list = server.account("A", "reader")
    server.account("B", "reader")
    server.change(list, 7, { progress: 9, status: thereAs(was) })
    list.get(7)!.updatedAt -= 100_000
    const held = was ? { readingStatus: was, readingStatusUpdatedAt: Date.now() - 100_000_000 } : {}
    const [a, b] = await startWith(row("t", 7, { lastReadAt: Date.now() - 200_000_000, ...held }), ...more)
    const state = () => [...[a, b].map(d => d.manga[0]!.readingStatus), list.get(7)!.status]
    // Three hours, as the alarms of both go.
    const threeHours = async (syncA: AniListSync, syncB: AniListSync) => {
        await syncA(a)
        later(5)
        await syncB(b)
        later(5)
        await converge(a, b)
        later(170)
        return state()
    }
    return { a, b, list, state, threeHours }
}
