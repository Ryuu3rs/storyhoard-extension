import { describe, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import {
    type Device,
    type Ending,
    HOUR,
    SITE,
    account,
    everywhere,
    all,
    merge,
    note,
    on,
    rate,
    remove,
    scenario,
    send,
    setStatus,
    sharing,
    shuffled,
    sync,
    syncTimes,
    tag,
    tick,
    title,
    titlesEverywhere,
    titlesOf
} from "../../test-support/devices-in-any-order"

const { sourceRegistry } = await import("@amr/sources")
const { findSource, listChaptersForSource } = await import("../sources/sources")
const { findSameSeries, KEPT_APART_KEY } = await import("../library/same-series")
const { libraryHandlers } = await import("../library/handlers")
const { readerHandlers } = await import("../on-page/handlers")

// A series saved without the number its site puts behind the name, and again with it. The reader says on one device or on
// both whether they are one, while the other device goes on. The titles and what is known of them end the same everywhere.

// Until 2026-12-28 the account did not say into which title a removed one went (WEEB-142). With the dates it does.
const BEFORE_DATES = "the account before the dates only says that a title was removed"

const idOf = (slug: string) => `${SITE}:manga:${slug}`
const [PLAIN, NUMBERED] = [idOf("quiet-harbor"), idOf("quiet-harbor_142")]
const pageOf = (slug: string) => `https://${SITE}/manga/${slug}`
const quiet = (slug: string, lastRead: number, more: Partial<LibraryManga> = {}) =>
    title(idOf(slug), {
        title: "Quiet Harbor",
        normalizedTitle: "quiet harbor",
        sourceId: SITE,
        sourceMangaId: slug,
        mangaUrl: pageOf(slug),
        sourceUrl: `${pageOf(slug)}/chapter-${lastRead}`,
        lastReadChapterNumber: lastRead,
        lastReadAt: Date.now(),
        ...more
    })

const slugOf = (url: URL) =>
    url.hostname === SITE ? /^\/manga\/([^/]+)\/chapter-\d+$/.exec(url.pathname)?.[1] : undefined
const adapter = {
    manifest: { id: SITE, name: "Reader", domains: [SITE] },
    match: (url: URL) => (slugOf(url) ? "chapter" : "none"),
    parseMangaUrl: (url: URL) => {
        const slug = slugOf(url)
        return slug ? { sourceMangaId: slug, mangaUrl: pageOf(slug) } : undefined
    }
} as unknown as NonNullable<ReturnType<typeof findSource>>

// A chapter opened in a tab, filed as a visit files it.
const reads = (device: Device, slug: string, n: number) =>
    on(device, async () => {
        tick()
        vi.mocked(findSource).mockImplementation(url => (url.hostname === SITE ? adapter : undefined))
        sourceRegistry.upsert(adapter)
        const url = `${pageOf(slug)}/chapter-${n}`
        try {
            return await send(readerHandlers, { type: "chapter:track", url }, { tab: { id: 10, url } })
        } finally {
            sourceRegistry.unregister(SITE)
            vi.mocked(findSource).mockReset()
        }
    })

// Another series page of the same site, picked for the title by hand.
const picks = (device: Device, mangaId: string, slug: string) =>
    on(device, () => {
        tick()
        const url = `${pageOf(slug)}/chapter-1`
        vi.mocked(listChaptersForSource).mockResolvedValueOnce([
            { id: `${SITE}:chapter:${slug}:1`, mangaId, sourceId: SITE, title: "Chapter 1", url, sortKey: 1 }
        ] as never)
        const place = { sourceId: SITE, sourceMangaId: slug, mangaUrl: pageOf(slug) }
        return send(libraryHandlers, { type: "library:switch", mangaId, ...place })
    })

const pairOn = (device: Device) => {
    const kept = (device.storage[KEPT_APART_KEY] as string[] | undefined) ?? []
    return findSameSeries(titlesOf(device)).find(({ address }) => !kept.includes(address))
}
// What the buttons of the question do. Without the question there is nothing to press.
const saysYes = async (device: Device) => {
    const pair = pairOn(device)
    if (!pair) return
    const ids = { primaryId: pair.numbered.id, loserIds: [pair.plain.id] }
    await on(device, () => (tick(), send(libraryHandlers, { type: "library:merge", ...ids, keepsAddress: true })))
}
const saysNo = async (device: Device) => {
    const pair = pairOn(device)
    if (pair) device.storage = { ...device.storage, [KEPT_APART_KEY]: [pair.address] }
}

const start = (plain: Partial<LibraryManga> = {}, numbered: Partial<LibraryManga> = {}) =>
    sharing(
        ["A", "B"],
        title("y"),
        quiet("quiet-harbor", 30, plain),
        quiet("quiet-harbor_142", 5, numbered)
    ) as Promise<[Device, Device]>
const settle = async (random: () => number, a: Device, b: Device) => {
    await syncTimes(1, ...shuffled([a, b], random))
    await syncTimes(3, a, b)
}
const endsAs = (a: Device, b: Device, ids: string[], values: Record<string, unknown> = {}): Ending => {
    const wanted = { sourceMangaId: "quiet-harbor_142", mangaUrl: pageOf("quiet-harbor_142"), ...values }
    const ended = Object.fromEntries(
        Object.keys(wanted).map(field => [
            field,
            // The address is each device's own, so the account's word for it is left out.
            everywhere(NUMBERED, field, a, b).slice(0, field in values ? 3 : 2)
        ])
    )
    const titles = titlesEverywhere(a, b)
    const right =
        all(titles, ids) && Object.entries(wanted).every(([field, value]) => all(ended[field]!, value)) && !!account
    return { right, ended: { titles, ...ended } }
}
const maybe = (random: () => number, device: Device) => async () => void (random() < 0.5 && (await sync(device)))

describe("two titles that can be one series, asked about on two devices", () => {
    scenario("yes on A is one title on both, with what each had", async random => {
        const [a, b] = await start(
            { rating: 4, categories: ["Sea"], notes: "of the first" },
            { readingStatus: "paused", readingStatusUpdatedAt: Date.now(), categories: ["Boats"] }
        )
        await saysYes(a)
        await settle(random, a, b)
        const got = everywhere(NUMBERED, "categories", a, b).map(tags => [...(tags as string[])].sort())
        const ended = endsAs(a, b, [NUMBERED], {
            lastReadChapterNumber: 30,
            rating: 4,
            readingStatus: "paused",
            notes: "of the first"
        })
        return { right: ended.right && all(got, ["Boats", "Sea"]), ended: { ...(ended.ended as object), got } }
    })

    for (const [slug, open] of [
        ["quiet-harbor", BEFORE_DATES],
        ["quiet-harbor_142", undefined]
    ] as const) {
        scenario(
            `yes on A while B reads on at ${slug}`,
            async random => {
                const [a, b] = await start()
                const steps = [() => saysYes(a), () => reads(b, slug, 31), maybe(random, a), maybe(random, b)]
                for (const step of shuffled(steps, random)) await step()
                await settle(random, a, b)
                return endsAs(a, b, [NUMBERED], { lastReadChapterNumber: 31 })
            },
            open ? { open } : {}
        )
    }

    scenario("yes on A and no on B", async random => {
        const [a, b] = await start()
        const steps = [
            () => saysYes(a),
            () => saysNo(b),
            () => reads(b, "quiet-harbor_142", 31),
            maybe(random, a),
            maybe(random, b)
        ]
        for (const step of shuffled(steps, random)) await step()
        await settle(random, a, b)
        return endsAs(a, b, [NUMBERED], { lastReadChapterNumber: 31 })
    })

    scenario("yes on both", async random => {
        const [a, b] = await start({ notes: "of the first" })
        const steps = [
            () => saysYes(a),
            () => saysYes(b),
            () => reads(a, "quiet-harbor_142", 32),
            () => reads(b, "quiet-harbor_142", 31),
            maybe(random, a),
            maybe(random, b)
        ]
        for (const step of shuffled(steps, random)) await step()
        await settle(random, a, b)
        return endsAs(a, b, [NUMBERED], { lastReadChapterNumber: 32, notes: "of the first" })
    })

    scenario("yes on A while B changes the title that stays", async random => {
        const [a, b] = await start()
        const steps = [
            () => saysYes(a),
            () => rate(b, NUMBERED, 5),
            () => tag(b, NUMBERED, "Mine"),
            () => note(b, NUMBERED, "from B"),
            maybe(random, a)
        ]
        for (const step of shuffled(steps, random)) await step()
        await setStatus(b, NUMBERED, "dropped")
        await settle(random, a, b)
        return endsAs(a, b, [NUMBERED], {
            lastReadChapterNumber: 30,
            rating: 5,
            categories: ["Mine"],
            notes: "from B",
            readingStatus: "dropped"
        })
    })

    scenario("yes on A while B removes the title that goes", async random => {
        const [a, b] = await start()
        const steps = [() => saysYes(a), () => remove(b, PLAIN)]
        for (const step of shuffled(steps, random)) await step()
        await settle(random, a, b)
        return endsAs(a, b, [NUMBERED], { lastReadChapterNumber: 30 })
    })

    scenario("no on both leaves both titles as they are", async random => {
        const [a, b] = await start()
        for (const step of shuffled([() => saysNo(a), () => saysNo(b), () => reads(b, "quiet-harbor_142", 6)], random))
            await step()
        await settle(random, a, b)
        const asked = [a, b].map(device => pairOn(device) !== undefined)
        const read = everywhere(PLAIN, "lastReadChapterNumber", a, b)
        const { right, ended } = endsAs(a, b, [PLAIN, NUMBERED].sort(), { lastReadChapterNumber: 6 })
        return { right: right && all(asked, false) && all(read, 30), ended: { ...(ended as object), asked, read } }
    })

    const readAtTheOldAddress = async (random: () => number) => {
        const [a, b] = await start()
        await saysYes(a)
        await syncTimes(1, a, b)
        await reads(b, "quiet-harbor", 31)
        await settle(random, a, b)
        return [a, b] as const
    }
    scenario(
        "a yes stands when B opens the old address after it heard of it",
        async random => {
            const [a, b] = await readAtTheOldAddress(random)
            return endsAs(a, b, [NUMBERED], { lastReadChapterNumber: 31 })
        },
        { open: BEFORE_DATES }
    )
    scenario(
        "a title that came back by that is asked about again, and a yes makes it one with all reading",
        async random => {
            const [a, b] = await readAtTheOldAddress(random)
            const same = all(titlesEverywhere(a, b), titlesEverywhere(a)[0])
            await saysYes(random() < 0.5 ? a : b)
            await settle(random, a, b)
            const { right, ended } = endsAs(a, b, [NUMBERED], { lastReadChapterNumber: 31 })
            return { right: right && same, ended }
        }
    )
})

// A merge the other device hears of takes the address the series has now, also when its site dropped the number.
describe.each([
    ["old-harbor", "new-harbor"],
    ["quiet-harbor_142", "quiet-harbor"]
])("a series its site moved from %s to %s, merged into the copy that was there", (before, now) => {
    const [OLD, NEW] = [idOf(before), idOf(now)]
    const movedOn = async (random: () => number, isRead: boolean) => {
        const file = (slug: string, lastRead: number): LibraryManga => {
            const { lastReadChapterNumber, lastReadAt, ...unread } = quiet(slug, lastRead)
            return isRead ? ({ ...unread, lastReadChapterNumber, lastReadAt } as LibraryManga) : unread
        }
        const [a, b] = (await sharing(["A", "B"], title("y"), file(before, 30))) as [Device, Device]
        tick(HOUR)
        a.stores["manga"]!.push({ ...file(now, 5), addedAt: Date.now() })
        await syncTimes(1, a, b)
        const steps = [() => merge(a, OLD, NEW), maybe(random, a), maybe(random, b)]
        if (isRead) steps.push(() => reads(b, now, 31))
        for (const step of shuffled(steps, random)) await step()
        await settle(random, a, b)
        const titles = titlesEverywhere(a, b)
        const address = everywhere(OLD, "mangaUrl", a, b).slice(0, 2)
        const chapter = everywhere(OLD, "lastReadChapterNumber", a, b)
        const right = all(titles, [OLD]) && all(address, pageOf(now)) && all(chapter, isRead ? 31 : null)
        return { right, ended: { titles, address, chapter } }
    }

    scenario(`${before}: neither copy read`, random => movedOn(random, false), { open: BEFORE_DATES })
    scenario(`${before}: B reads on at the new address`, random => movedOn(random, true), { open: BEFORE_DATES })

    // The page B picked is newer than anything the merge says, so it stands on B and on the account.
    const picked = async (random: () => number, isThere: boolean, order: "B first" | "A first") => {
        const at = isThere ? { sourceMangaId: now, mangaUrl: pageOf(now) } : {}
        const [a, b] = (await sharing(["A", "B"], title("y"), { ...quiet(before, 30), ...at })) as [Device, Device]
        tick(HOUR)
        a.stores["manga"]!.push({ ...quiet(now, 5), addedAt: Date.now() })
        await syncTimes(1, a, b)
        const merges = async () => (await merge(a, OLD, NEW), await sync(a))
        const steps = [merges, () => picks(b, OLD, "third-harbor")]
        for (const step of order === "A first" ? steps : steps.reverse()) await step()
        await syncTimes(1, ...shuffled([b, a], random))
        await syncTimes(3, a, b)
        const titles = titlesEverywhere(a, b)
        const [, address, onAccount] = everywhere(OLD, "sourceMangaId", a, b)
        const right = all(titles, [OLD]) && all([address, onAccount], "third-harbor")
        return { right, ended: { titles, address, onAccount } }
    }

    scenario(`${before}: B picks another page, then A merges`, random => picked(random, false, "B first"))
    scenario(`${before}: A merges, then B picks another page`, random => picked(random, false, "A first"))
    scenario(`${before}: B left the new address by hand, then A merges`, random => picked(random, true, "B first"))
})
