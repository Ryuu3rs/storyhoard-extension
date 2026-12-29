import {
    SEEDS,
    account,
    aniList,
    converge,
    ctx,
    db,
    fetchCoverBlob,
    fetchMock,
    json,
    libraryHandlers,
    on,
    resolveCoverFor,
    rng,
    settled,
    shuffle,
    sourceRegistry,
    startWith,
    sync,
    tick,
    title,
    type Device
} from "../../test-support/two-devices"
import { coverRecheckSettled } from "../library/cover-recheck"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Both devices look again at a cover the old lookup by name got wrong, in any order and with different answers.
describe("an old wrong cover on two devices", () => {
    const coverOf = (id: number) => `https://s4.anilist.co/file/anilistcdn/media/manga/cover/large/bx${id}-a.jpg`
    const SITE_COVER = "https://demo.example/covers/x.jpg"
    const entry = (id: number, name: string) => ({
        id,
        title: { english: name },
        format: "MANGA",
        popularity: 4200,
        coverImage: { extraLarge: coverOf(id) }
    })
    type Entry = ReturnType<typeof entry>
    const WRONG = entry(2, "Demon Tailor Chronicles")
    const RIGHT = entry(1, "Title x")

    // What AniList answers each device: its entries, or nothing at all.
    let entries: Record<string, Entry[] | undefined>
    let siteCover: string | undefined
    let acting: Device

    const pass = async (device: Device) => {
        tick()
        acting = device
        await on(device, async () => {
            const clocks = async () => (await db.manga.toArray()).map(row => row.updatedAt)
            const before = await clocks()
            const message = { type: "library:covers:backfill", automatic: true } as never
            await libraryHandlers["library:covers:backfill"]!(message, ctx)
            await coverRecheckSettled()
            expect(await clocks()).toEqual(before)
        })
    }
    const shownOn = (device: Device) => device.manga[0]?.coverUrl

    beforeEach(() => {
        aniList.getAniListConfig.mockResolvedValue({ autoSync: false, syncMembership: false })
        siteCover = undefined
        sourceRegistry.upsert({ manifest: { id: "demo", domains: ["demo.example"] }, resolveCover: vi.fn() } as never)
        vi.mocked(resolveCoverFor).mockImplementation(async () => siteCover)
        vi.mocked(fetchCoverBlob).mockImplementation(async url => new Blob([`image of ${url}`]))
        const syncs = fetchMock.getMockImplementation()!
        fetchMock.mockImplementation(async (input, init) => {
            const url = String(input instanceof Request ? input.url : input)
            if (url.includes("/api/sync/")) return await syncs(input, init)
            if (url.includes("/api/cover/find")) return json({ coverUrl: null })
            const media = entries[acting.name]
            if (!media) return json({}, 500)
            const { ids } = (JSON.parse(String(init?.body)) as { variables: { ids: number[] } }).variables
            return json({ data: { Page: { media }, held: { media: media.filter(held => ids.includes(held.id)) } } })
        })
    })
    afterEach(() => sourceRegistry.unregister("demo"))

    const start = () => startWith(title("x", { coverUrl: coverOf(2), genres: ["x"], status: "completed" }))

    async function lookInAnyOrder(seed: number, [a, b]: [Device, Device]) {
        const random = rng(seed)
        const steps = [a, b].flatMap(device => [
            () => pass(device),
            () => pass(device),
            () => sync(device),
            () => sync(device)
        ])
        for (const step of shuffle(steps, random)) await step()
        await converge(a, b)
        const [found, rows] = [shownOn(a), account.seq]
        expect(shownOn(b)).toBe(found)
        for (const device of shuffle([a, b, a, b], random)) {
            await pass(device)
            await sync(device)
        }
        expect([shownOn(a), shownOn(b)]).toEqual([found, found])
        expect(account.seq, "rows the account took").toBe(rows)
        for (const device of [a, b]) await settled(device)
        return found
    }

    it.each(SEEDS)("both find the right one (order %i)", async seed => {
        entries = { A: [WRONG, RIGHT], B: [WRONG, RIGHT] }
        expect(await lookInAnyOrder(seed, await start())).toBe(coverOf(1))
    })

    it.each(SEEDS)("one gets no answer from AniList (order %i)", async seed => {
        entries = { A: [WRONG, RIGHT], B: undefined }
        expect(await lookInAnyOrder(seed, await start())).toBe(coverOf(1))
    })

    it.each(SEEDS)("one is told of no series with the name (order %i)", async seed => {
        entries = { A: [WRONG, RIGHT], B: [WRONG] }
        siteCover = SITE_COVER
        expect(await lookInAnyOrder(seed, await start())).toBe(coverOf(1))
    })
})
