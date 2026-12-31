import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import type { SyncItem } from "./account"
import {
    type Device,
    type Ending,
    CATALOG,
    DETECTED,
    HARBOR,
    HARBOR_DETECTED,
    SITE,
    SKEWS,
    account,
    addSite,
    anHourLater,
    catalogTitle,
    everywhere,
    fileWith,
    goBack,
    harbor,
    importFile,
    merge,
    newDevice,
    on,
    openHarbor,
    pickSite,
    play,
    rate,
    remove,
    scenario,
    send,
    sharing,
    shuffled,
    startOver,
    sync,
    syncTimes,
    tick,
    title,
    titlesOf,
    withSiteAdded
} from "../../test-support/devices-in-any-order"

const { sourceRegistry } = await import("@amr/sources")
const { db } = await import("../../core/db/database")
const { toSyncItem } = await import("./account")
const { createBackup } = await import("../../core/repositories/backups")
const { workRowId, workRowUrl } = await import("../../core/work-identity")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { putArchProfile } = await import("../../core/repositories/sources")
const { initUserSources, registerReturnedSites } = await import("../sources/arch-sources")
const { libraryHandlers } = await import("../library/handlers")

// The reader keeps a title by hand ("Mark as manual") on one device. Every other device that does not have the
// title's source either has it so too then, with the source and the mark against checks together. One that has it on a
// site of its own, also one that is off, keeps that site (WEEB-298).

const HOST = "lost.example"
const LOST: Partial<LibraryManga> = {
    sourceId: HOST,
    sourceMangaId: "t",
    mangaUrl: `https://${HOST}/manga/t`,
    sourceUrl: `https://${HOST}/manga/t/chapter-3`,
    manualTracking: true
}
const { manualTracking: _mark, ...UNMARKED } = LOST

beforeEach(() => beginUserSourcesInit(async () => undefined))
afterEach(() => void vi.restoreAllMocks())

const keep = (device: Device, mangaId = "t") =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:dismiss", mangaId })))
const checks = (device: Device, isOn: boolean) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:manual", mangaId: "t", manual: !isOn })))
// 0.35.4 and older kept no time of it.
const keepUndated = (device: Device) =>
    on(device, () => {
        tick()
        const kept = { sourceId: "manual", manualTracking: true }
        return db.manga.update("t", {
            ...kept,
            "actedAt.source": undefined,
            "actedAt.manualTracking": undefined
        } as never)
    })

// While `act` runs the device has these sites.
async function reading<T>(sourceIds: readonly string[], act: () => Promise<T>): Promise<T> {
    for (const id of sourceIds)
        sourceRegistry.upsert({ manifest: { id, name: id, domains: [id] }, match: () => "none" } as never)
    try {
        return await act()
    } finally {
        for (const id of sourceIds) sourceRegistry.unregister(id)
    }
}

const siteOf = (id: string, ...devices: Device[]): string[] => {
    const [sources, marks] = ["sourceId", "manualTracking"].map(field => everywhere(id, field, ...devices))
    return sources!.map((source, i) => `${String(source)}${marks![i] ? ", no checks" : ""}`)
}
const profile = {
    profileFormat: 2,
    id: HOST,
    name: "Lost",
    engine: "generic",
    origin: `https://${HOST}`,
    domains: [HOST],
    languages: ["en"],
    capabilities: ["chapters", "manga"],
    numberingKind: "chapter",
    requestRateLimit: { requests: 50, intervalMs: 1000 },
    origins: [`https://${HOST}/*`],
    match: { manga: "^/manga/([a-z0-9-]+)/?$", chapter: "^/manga/([a-z0-9-]+)/chapter-([0-9.]+)/?$" },
    series: {
        urlTemplate: "/manga/{slug}",
        titlePattern: '<meta property="og:title" content="(?<title>[^"]+)"'
    },
    list: {
        itemPattern:
            '<a href="(?<chapterUrl>/manga/[a-z0-9-]+/chapter-(?<chapterNumber>[0-9.]+))">(?<chapterTitle>[^<]*)</a>'
    }
}
const KEPT = "manual, no checks"

// Every device and the account end with the title as `wanted`, the same address on each, and send nothing any more.
async function endsAs(wanted: string | undefined, devices: Device[], id = "t"): Promise<Ending> {
    await syncTimes(3, ...devices)
    const { seq } = account
    await syncTimes(1, ...devices)
    const sites = siteOf(id, ...devices)
    const rows = devices.flatMap(device => titlesOf(device).filter(row => row.id === id))
    const held = [...rows.map(toSyncItem), ...[account.live().get(id) ?? []].flat()] as SyncItem[]
    const addresses = [
        new Set(held.map(row => row.sourceMangaId ?? null)),
        new Set(held.map(row => row.mangaUrl ?? null))
    ]
    const isQuiet = account.seq === seq
    const right =
        sites.every(site => site === (wanted ?? sites[0])) && addresses.every(address => address.size <= 1) && isQuiet
    return { right, ended: { sites, addresses: addresses.map(address => [...address]), isQuiet } }
}

const both = async (row: Partial<LibraryManga> = LOST) =>
    (await sharing(["A", "B"], title("t", row))) as [Device, Device]
const inAnyOrder = async (steps: (() => Promise<unknown>)[], random: () => number) => {
    for (const step of shuffled(steps, random)) await step()
}

describe("kept by hand on A", () => {
    scenario("it is so on B and on a device linked later", async random => {
        const [a, b] = await both()
        await keep(a)
        await inAnyOrder([() => sync(a), () => sync(b)], random)
        return endsAs(KEPT, [a, b, newDevice("C")])
    })
    scenario("it is so on B when nobody had turned its checks off", async random => {
        const [a, b] = await both(UNMARKED)
        await keep(a)
        await inAnyOrder([() => sync(a), () => sync(b)], random)
        return endsAs(KEPT, [a, b])
    })
    scenario("a title whose series is not known is so on B, which keeps the address it has", async random => {
        const { mangaUrl: _url, sourceMangaId: _series, ...bare } = LOST
        const [a, b] = [newDevice("A", title("t")), newDevice("B")]
        titlesOf(a)[0] = { ...without(title("t"), "mangaUrl", "sourceMangaId"), ...bare } as LibraryManga
        await syncTimes(1, a, b)
        await keep(a)
        await inAnyOrder([() => sync(a), () => sync(b)], random)
        const ended = await endsAs(KEPT, [a, b])
        const opens = titlesOf(b)[0]!.sourceUrl
        return { right: siteOf("t", a, b).every(site => site === KEPT) && !!opens, ended: [ended, opens] }
    })
    scenario("while B, offline, rates it", async random => {
        const [a, b] = await both()
        await inAnyOrder([() => keep(a), () => rate(b, "t", 3), () => sync(a), () => sync(b)], random)
        const { right, ended } = await endsAs(KEPT, [a, b])
        const ratings = everywhere("t", "rating", a, b)
        return { right: right && ratings.every(rating => rating === 3), ended: [ended, ratings] }
    })
    scenario("and on B", async random => {
        const [a, b] = await both()
        await inAnyOrder([() => keep(a), () => keep(b), () => sync(a), () => sync(b)], random)
        return endsAs(KEPT, [a, b])
    })
    scenario("with the checks turned on again there, before or after B hears of it", async random => {
        const [a, b] = await both()
        await keep(a)
        if (random() < 0.5) await syncTimes(1, ...shuffled([a, b], random))
        await checks(a, true)
        await syncTimes(1, ...shuffled([a, b], random))
        return endsAs("manual", [a, b])
    })
    scenario("while B turned its checks on, the last of the two stands", async (random, seed) => {
        const [a, b] = await both()
        const isKeptLast = seed % 2 === 0
        const acts = [() => checks(b, true), () => keep(a)]
        for (const act of isKeptLast ? acts : acts.reverse()) {
            await act()
            // Without times the account cannot tell which came first, unless each goes out at once.
            if (account.rules === 1) await syncTimes(1, isKeptLast === (act === acts[0]) ? b : a, a, b)
        }
        await syncTimes(1, ...shuffled([a, b], random))
        return endsAs(isKeptLast ? KEPT : "manual", [a, b])
    })
    scenario("on three devices with clocks apart, one of them rates it", async (random, seed) => {
        const [a, b, c] = (await sharing(["A", "B", "C"], title("t", LOST))) as [Device, Device, Device]
        const skew = SKEWS[seed % SKEWS.length]!
        await inAnyOrder(
            [
                () => anHourLater(skew, () => keep(a)),
                () => anHourLater(-skew, () => rate(b, "t", 4)),
                () => sync(a),
                () => sync(b),
                () => sync(c)
            ],
            random
        )
        return endsAs(KEPT, [a, b, c])
    })
})

describe("a title on no site of this device, kept by hand on A", () => {
    scenario("from the catalog", async random => {
        const [a, b] = (await sharing(["A", "B"], catalogTitle())) as [Device, Device]
        await keep(a, CATALOG)
        await inAnyOrder([() => sync(a), () => sync(b)], random)
        return endsAs(KEPT, [a, b, newDevice("C")], CATALOG)
    })
    const WORK = workRowId("w1")
    scenario("from the catalog by its Work alone", async random => {
        const row = {
            ...without(title(WORK), "mangaUrl", "sourceMangaId"),
            sourceId: "weeb.ltd",
            sourceUrl: workRowUrl("w1"),
            manualTracking: true
        } as LibraryManga
        const [a, b] = (await sharing(["A", "B"], row)) as [Device, Device]
        await keep(a, WORK)
        await inAnyOrder([() => sync(a), () => sync(b)], random)
        return endsAs(KEPT, [a, b, newDevice("C")], WORK)
    })
    scenario("only read at a site that is not added, and read on there by B", async random => {
        const [a, b] = (await sharing(["A", "B"], { ...harbor(DETECTED, 4), manualTracking: true })) as [Device, Device]
        await keep(a, HARBOR_DETECTED)
        await inAnyOrder([() => sync(a), () => sync(b)], random)
        await openHarbor(b, false, 5)
        const { right, ended } = await endsAs(KEPT, [a, b], HARBOR_DETECTED)
        const read = everywhere(HARBOR_DETECTED, "lastReadChapterNumber", a, b)
        return { right: right && read.every(number => number === 5), ended: [ended, read] }
    })
})

describe("kept by hand on A, on a site for B", () => {
    scenario("stays there on B, and C, which has no such site, has it kept by hand", async random => {
        const [a, b, c] = (await sharing(["A", "B", "C"], title("t", UNMARKED))) as [Device, Device, Device]
        const syncB = () => reading([HOST], () => sync(b))
        await inAnyOrder([() => keep(a), () => sync(a), syncB, () => sync(c), () => rate(b, "t", 2)], random)
        for (let round = 0; round < 3; round++) await inAnyOrder([() => sync(a), syncB, () => sync(c)], random)
        const { seq } = account
        for (const again of [() => sync(a), syncB, () => sync(c)]) await again()
        const ended = siteOf("t", a, b, c)
        const right = JSON.stringify(ended) === JSON.stringify([KEPT, HOST, KEPT, KEPT]) && account.seq === seq
        return { right, ended }
    })
    scenario("picked there before or after: B reads it on and the account has the last act", async (random, seed) => {
        const [a, b] = await both()
        const isPickedLast = seed % 2 === 0
        const acts = [() => keep(a), () => pickSite(b, "t")]
        for (const act of isPickedLast ? acts : acts.reverse()) await act()
        const syncB = () => reading(["other"], () => sync(b))
        for (let round = 0; round < 3; round++) await inAnyOrder([() => sync(a), syncB], random)
        const { seq } = account
        for (const again of [() => sync(a), syncB]) await again()
        const [onA, onB, onAccount] = siteOf("t", a, b)
        const isLast = account.rules === 1 || onAccount === (isPickedLast ? "other" : KEPT)
        // An account without times can take B's "checks on" for A's title too, which has no source to check.
        const isKept = account.rules === 1 ? onA!.startsWith("manual") : onA === KEPT
        return { right: isKept && onB === "other" && isLast && account.seq === seq, ended: siteOf("t", a, b) }
    })
    scenario("which B added before it heard of that, is read on there by B", async random => {
        const row = { ...harbor(DETECTED, 4), manualTracking: true }
        const [a, b] = (await sharing(["A", "B"], row)) as [Device, Device]
        const syncB = () => withSiteAdded(() => sync(b))
        await inAnyOrder([() => keep(a, HARBOR_DETECTED).then(() => sync(a)), () => addSite(b).then(syncB)], random)
        await openHarbor(b, true, 5)
        for (let round = 0; round < 3; round++) await inAnyOrder([() => sync(a), syncB], random)
        const { seq } = account
        for (const again of [() => sync(a), syncB]) await again()
        const ended = [a, b].map(device =>
            titlesOf(device).map(({ id, sourceId, lastReadChapterNumber: read }) => [id, sourceId, read])
        )
        const onB = ended[1]!.find(([id]) => id === HARBOR)
        return { right: onB?.[1] === SITE && onB[2] === 5 && account.seq === seq, ended }
    })
    // Adding a site moves the titles read there under it, but none that is kept by hand, on A as little as on B.
    scenario("which one of them adds only after that, it stays kept by hand", async random => {
        const row = { ...harbor(DETECTED, 4), manualTracking: true }
        const [a, b] = (await sharing(["A", "B"], row)) as [Device, Device]
        await keep(a, HARBOR_DETECTED)
        await syncTimes(1, a, b)
        const [adds, other] = shuffled([a, b], random) as [Device, Device]
        await addSite(adds)
        await inAnyOrder([() => withSiteAdded(() => sync(adds)), () => sync(other)], random)
        return endsAs(KEPT, [a, b], HARBOR_DETECTED)
    })
    // Switched off by the reader, or its access could not be read: either way the site is still one of B's.
    scenario("which is off while B hears of it, stays on the site with its address", async (random, seed) => {
        const [a, b] = await both(UNMARKED)
        await on(b, () => putArchProfile(HOST, profile as never, "user"))
        let isOn = false
        vi.spyOn(fakeBrowser.permissions, "getAll").mockImplementation((async () => ({
            origins: isOn ? profile.origins : []
        })) as never)
        vi.spyOn(fakeBrowser.permissions, "contains").mockImplementation((async () => {
            if (!isOn && seed % 2) throw new Error("not read")
            return isOn
        }) as never)
        await keep(a)
        await on(a, () => db.manga.update("t", { mangaUrl: `https://${HOST}/en/manga/t` }))
        const where = () => {
            const { sourceId, mangaUrl, sourceUrl, manualTracking } = titlesOf(b)[0]!
            return { sourceId, mangaUrl, sourceUrl, manualTracking }
        }
        const before = where()
        await on(b, () => beginUserSourcesInit(initUserSources))
        const wasOff = sourceRegistry.get(HOST) === undefined
        await inAnyOrder([() => sync(a), () => sync(b)], random)
        await syncTimes(2, a, b)
        const whileOff = where()
        isOn = true
        await on(b, registerReturnedSites)
        const isBack = sourceRegistry.get(HOST) !== undefined
        await syncTimes(2, b, a)
        const { seq } = account
        await syncTimes(1, a, b)
        sourceRegistry.unregister(HOST)
        const stays = [whileOff, where()].every(site => JSON.stringify(site) === JSON.stringify(before))
        const right = wasOff && isBack && stays && siteOf("t", a)[0] === KEPT && account.seq === seq
        return { right, ended: { wasOff, isBack, whileOff, after: where() } }
    })
    it("stays as it is while the added sites are not known", async () => {
        for (const rules of [1, 2] as const) {
            await startOver()
            account.rules = rules
            const [a, b] = await both(UNMARKED)
            await keep(a)
            await sync(a)
            await beginUserSourcesInit(async () => false)
            await sync(b)
            expect(siteOf("t", b)[0]).toBe(HOST)
            await beginUserSourcesInit(async () => undefined)
            await rate(b, "t", 3)
            await syncTimes(2, b)
            expect(siteOf("t", b)[0]).toBe(KEPT)
        }
    })
})

describe("kept by hand on A while on B", () => {
    scenario("another title is merged into it", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t", LOST), title("s", UNMARKED))) as [Device, Device]
        await inAnyOrder([() => keep(a), () => merge(b, "t", "s"), () => sync(a), () => sync(b)], random)
        return endsAs(KEPT, [a, b])
    })
    scenario("it is removed, all have it kept so or none has it", async random => {
        const [a, b] = await both()
        await inAnyOrder([() => keep(a).then(() => sync(a)), () => remove(b, "t"), () => sync(b)], random)
        const ended = await endsAs(undefined, [a, b])
        const isTold = ["no title", KEPT].some(end => siteOf("t", a, b).every(site => site.startsWith(end)))
        return { right: ended.right && isTold, ended }
    })
    scenario("a library file from before is imported", async random => {
        const [a, b] = await both()
        const file = await fileWith(b, ...titlesOf(b))
        await inAnyOrder([() => keep(a), () => importFile(b, file), () => sync(a), () => sync(b)], random)
        return endsAs(KEPT, [a, b])
    })
    scenario("a restore point from before is put back", async random => {
        const [a, b] = await both()
        await on(b, () => createBackup("auto"))
        await inAnyOrder([() => keep(a), () => goBack(b, "auto"), () => sync(a), () => sync(b)], random)
        return endsAs(KEPT, [a, b])
    })
    // What the account has since the point was made stands, as with every other value.
    scenario("nothing is done, and A itself goes back to before it", async random => {
        const [a, b] = await both()
        await on(a, () => createBackup("auto"))
        await keep(a)
        await syncTimes(1, ...shuffled([a, b], random))
        await goBack(a, "auto")
        await inAnyOrder([() => sync(a), () => sync(b)], random)
        return endsAs(KEPT, [a, b])
    })
})

describe("with a device on an older release", () => {
    scenario("that kept it by hand", async random => {
        const [a, b] = await both()
        await keepUndated(a)
        await inAnyOrder([() => sync(a), () => sync(b)], random)
        return endsAs(KEPT, [a, b])
    })
    scenario("as old as 0.35.3 that kept it by hand", async random => {
        const [a, b] = await both()
        tick()
        const act = { patch: true, clientUpdatedAt: Date.now(), sourceId: "manual", manualTracking: true }
        await inAnyOrder(
            [
                async () => void account.apply([{ clientId: "t", ...act }] as never, "ext/1"),
                () => sync(a),
                () => sync(b)
            ],
            random
        )
        return endsAs(KEPT, [a, b])
    })
})

play(
    "a whole row of an older release, which names the old source, does not undo it",
    async random => {
        const [a, b] = await both()
        const old = toSyncItem(titlesOf(b)[0]!)
        await keep(a)
        await sync(a)
        tick()
        account.apply([{ ...old, rating: 3, clientUpdatedAt: Date.now() }], "ext/2")
        await inAnyOrder([() => sync(a), () => sync(b)], random)
        return endsAs(KEPT, [a, b])
    },
    2,
    { orders: [1, 2, 3, 4] }
)

function without<T extends object>(row: T, ...fields: string[]): Partial<T> {
    return Object.fromEntries(Object.entries(row).filter(([field]) => !fields.includes(field))) as Partial<T>
}
