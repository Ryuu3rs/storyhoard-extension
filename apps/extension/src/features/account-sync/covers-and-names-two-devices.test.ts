import {
    SEEDS,
    account,
    chapterUrl,
    cleanSavedNames,
    converge,
    ctx,
    db,
    fetchCoverBlob,
    fetchMock,
    json,
    libraryHandlers,
    nameTitleFromPage,
    newDevice,
    on,
    rateHere,
    readHere,
    refreshExternalMangaMetadata,
    release,
    removeHere,
    resolveCoverFor,
    resolveMangaMetadata,
    resolveMetadata,
    rng,
    settled,
    shuffle,
    sourceRegistry,
    startNewAccount,
    startWith,
    sync,
    tick,
    title,
    titles,
    type Device
} from "../../test-support/two-devices"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { LibraryManga } from "../../core/db/database"

// Both devices look for covers by themselves, on visits and in the cover pass, and what each finds is synced. A cover
// found is no edit of the reader's: it may never count as newer than one, and two devices that see different things
// (another library, an image host only one of them may download from) must not undo each other forever.
describe("covers found on two devices", () => {
    const SITE = "https://demo.example"
    const LOGO = `${SITE}/static/share-card.png`
    const CDN = "https://cdn.demo.example"
    const catalogCover = (id: string) => `https://s4.anilist.co/cover/${id}.jpg`

    // What the site's series page names as the cover of each title, and the titles a catalog has.
    let site: Record<string, string>
    let catalog: string[]
    let cdnReaders: string[]
    let acted: Device

    const clocks = async () => (await db.manga.toArray()).map(m => [m.id, m.updatedAt])
    const keepsClocks = async (look: () => Promise<unknown>) => {
        const before = await clocks()
        await look()
        expect(await clocks(), "clocks after looking for covers").toEqual(before)
    }
    const backfill = () =>
        keepsClocks(() =>
            libraryHandlers["library:covers:backfill"]!(
                { type: "library:covers:backfill", automatic: true } as never,
                ctx
            )
        )
    const visit = (id: string) =>
        keepsClocks(() =>
            refreshExternalMangaMetadata("demo", { sourceMangaId: id, mangaUrl: `${SITE}/manga/${id}` }, id)
        )
    const act = async (device: Device, step: () => Promise<unknown>) => {
        tick()
        acted = device
        await on(device, step)
    }
    const coversOf = (device: Device) => Object.fromEntries(device.manga.map(m => [m.id, m.coverUrl]).sort())

    beforeEach(() => {
        site = {}
        catalog = []
        cdnReaders = ["A", "B"]
        sourceRegistry.upsert({ manifest: { id: "demo", domains: ["demo.example"] }, resolveCover: vi.fn() } as never)
        vi.mocked(resolveCoverFor).mockImplementation(async m => site[m.sourceMangaId!])
        vi.mocked(resolveMangaMetadata).mockImplementation(async m => ({
            title: `Title ${m.sourceMangaId}`,
            ...(site[m.sourceMangaId!] ? { coverUrl: site[m.sourceMangaId!]! } : {})
        }))
        vi.mocked(fetchCoverBlob).mockImplementation(async url =>
            url.startsWith(CDN) && !cdnReaders.includes(acted.name) ? undefined : new Blob([`image of ${url}`])
        )
        vi.mocked(resolveMetadata).mockImplementation(async m =>
            catalog.includes(m.sourceMangaId!) ? { coverUrl: catalogCover(m.sourceMangaId!) } : null
        )
        const sync = fetchMock.getMockImplementation()!
        fetchMock.mockImplementation(async (input, init) => {
            const url = String(input instanceof Request ? input.url : input)
            if (url.includes("/api/sync/")) return await sync(input, init)
            if (url.includes("/api/cover/find")) return json({ coverUrl: null })
            return json({}, 404)
        })
    })

    afterEach(() => sourceRegistry.unregister("demo"))

    async function settle(devices: Device[]) {
        for (let round = 0; round < 3; round++) {
            for (const device of devices) {
                await act(device, backfill)
                await sync(device)
            }
        }
    }

    // Further visits, passes and syncs on both devices send nothing and change nothing.
    async function staysSettled(a: Device, b: Device, random: () => number) {
        const seq = account.seq
        const before = [a, b].map(coversOf)
        for (let round = 0; round < 2; round++) {
            for (const device of shuffle([a, b], random)) {
                for (const m of shuffle(device.manga, random)) await act(device, () => visit(m.id))
                await act(device, backfill)
                await sync(device)
            }
        }
        expect([a, b].map(coversOf)).toEqual(before)
        expect(account.seq, "rows the account took").toBe(seq)
        expect(coversOf(a)).toEqual(coversOf(b))
        for (const device of [a, b]) await settled(device)
    }

    it.each(SEEDS)("settle, without touching an edit made on the other device (seed %i)", async seed => {
        const random = rng(seed)
        // Two titles the site shows its logo for, one of them in the catalog; one with a cover of its own.
        site = { x: LOGO, y: LOGO, z: `${SITE}/covers/z.jpg` }
        catalog = ["y"]
        const [a, b] = await startWith(title("x"), title("y"), title("z"))

        const steps = shuffle(
            [a, b].flatMap(device => [
                ...["x", "y", "z"].map(id => () => act(device, () => visit(id))),
                () => act(device, backfill),
                () => sync(device),
                () => sync(device)
            ]),
            random
        )
        steps.splice(Math.floor(random() * steps.length), 0, () => act(b, () => rateHere("z", 4)))
        for (const step of steps) await step()
        await settle(shuffle([a, b], random))

        expect(coversOf(a)).toMatchObject({ y: catalogCover("y"), z: `${SITE}/covers/z.jpg` })
        for (const device of [a, b]) {
            expect(device.manga.find(m => m.id === "z")?.rating, device.name).toBe(4)
        }
        await staysSettled(a, b, random)
    })

    it.each(SEEDS)("settle when only one device may download from the image host (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: `${CDN}/x.jpg`, y: `${CDN}/y.jpg` }
        catalog = ["x", "y"]
        cdnReaders = ["A"]
        const contains = vi
            .spyOn(fakeBrowser.permissions, "contains")
            .mockImplementation(
                (async ({ origins }: { origins: string[] }) =>
                    cdnReaders.includes(acted.name) || !origins[0]!.startsWith(CDN)) as never
            )
        try {
            const [a, b] = await startWith(title("x", { coverUrl: `${CDN}/x.jpg` }), title("y"))
            const steps = shuffle(
                [a, b].flatMap(device => [
                    () => act(device, () => visit("y")),
                    () => act(device, backfill),
                    () => sync(device)
                ]),
                random
            )
            for (const step of steps) await step()
            await settle(shuffle([a, b], random))
            expect(coversOf(a)["x"]).toBe(`${CDN}/x.jpg`)
            await staysSettled(a, b, random)
        } finally {
            contains.mockRestore()
        }
    })

    it.each(SEEDS)("a cover changed on one device wins, and the other's image follows it (seed %i)", async seed => {
        const random = rng(seed)
        const wrong = `${SITE}/covers/other-series.jpg`
        const right = `${SITE}/covers/x.jpg`
        site = { x: wrong }
        const [a, b] = await startWith(title("x", { coverUrl: wrong }))
        await act(a, backfill)
        await act(b, backfill)
        await act(b, () => titles.setCover("x", right))
        const steps = shuffle(
            [
                () => act(a, () => visit("x")),
                () => act(a, backfill),
                () => sync(a),
                () => act(b, () => visit("x")),
                () => act(b, backfill),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await settle([b, a])
        for (const device of [a, b]) {
            expect(coversOf(device), device.name).toEqual({ x: right })
            expect(await device.covers[0]?.blob.text(), device.name).toBe(`image of ${right}`)
        }
        await staysSettled(a, b, random)
    })

    const down = async () => {
        const { SourceError } = await import("@amr/source-sdk")
        return new SourceError("request-failed", "blocked")
    }

    it.each(SEEDS)(
        "the site's cover survives a blocked series page on the device without access (seed %i)",
        async seed => {
            const random = rng(seed)
            site = { x: `${CDN}/x.jpg` }
            catalog = ["x"]
            cdnReaders = ["A"]
            const contains = vi
                .spyOn(fakeBrowser.permissions, "contains")
                .mockImplementation(
                    (async ({ origins }: { origins: string[] }) =>
                        cdnReaders.includes(acted.name) || !origins[0]!.startsWith(CDN)) as never
                )
            try {
                const [a, b] = await startWith(title("x", { coverUrl: `${CDN}/x.jpg` }))
                const error = await down()
                vi.mocked(resolveCoverFor).mockImplementation(async m => {
                    if (acted.name === "B") throw error
                    return site[m.sourceMangaId!]
                })
                const steps = shuffle(
                    [a, b].flatMap(device => [() => act(device, backfill), () => sync(device), () => sync(device)]),
                    random
                )
                for (const step of steps) await step()
                await settle([b, a])
                expect([coversOf(a), coversOf(b)]).toEqual([{ x: `${CDN}/x.jpg` }, { x: `${CDN}/x.jpg` }])
            } finally {
                contains.mockRestore()
            }
        }
    )

    it.each(SEEDS)("random failures: settle, keep a rating, no endless sync (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: LOGO, y: LOGO, z: `${SITE}/covers/z.jpg` }
        catalog = ["y", "z"]
        const [a, b] = await startWith(title("x"), title("y"), title("z"))
        const error = await down()
        const normal = vi.mocked(resolveCoverFor).getMockImplementation()!
        vi.mocked(resolveCoverFor).mockImplementation(async m => {
            if (random() < 0.5) throw error
            return site[m.sourceMangaId!]
        })
        const steps = shuffle(
            [a, b].flatMap(device => [
                ...["x", "y", "z"].map(id => () => act(device, () => visit(id))),
                () => act(device, backfill),
                () => act(device, backfill),
                () => sync(device),
                () => sync(device)
            ]),
            random
        )
        steps.splice(Math.floor(random() * steps.length), 0, () => act(b, () => rateHere("z", 4)))
        for (const step of steps) await step()
        vi.mocked(resolveCoverFor).mockImplementation(normal)
        await settle(shuffle([a, b], random))
        for (const device of [a, b]) expect(device.manga.find(m => m.id === "z")?.rating, device.name).toBe(4)
        await staysSettled(a, b, random)
    })

    it.each(SEEDS)(
        "a title removed on one device is not brought back by a cover found on the other (seed %i)",
        async seed => {
            const random = rng(seed)
            site = { x: `${SITE}/covers/x.jpg` }
            const [a, b] = await startWith(title("x"), title("k"))
            await act(a, () => removeHere("x"))
            const steps = shuffle(
                [
                    () => act(b, () => visit("x")),
                    () => act(b, backfill),
                    () => sync(b),
                    () => sync(b),
                    () => sync(a),
                    () => sync(a)
                ],
                random
            )
            for (const step of steps) await step()
            await sync(a)
            await sync(b)
            await sync(a)
            for (const device of [a, b])
                expect(
                    device.manga.map(m => m.id),
                    device.name
                ).toEqual(["k"])
        }
    )

    it("a cover pass on B does not undo a removal made earlier on A", async () => {
        site = { x: `${SITE}/covers/x.jpg` }
        const [a, b] = await startWith(title("x"), title("k"))
        await act(a, () => removeHere("x"))
        await act(b, backfill)
        await sync(b)
        await sync(a)
        await sync(b)
        for (const device of [a, b])
            expect(
                device.manga.map(m => m.id),
                device.name
            ).toEqual(["k"])
    })

    it("without the cover pass the removal holds", async () => {
        const [a, b] = await startWith(title("x"), title("k"))
        await act(a, () => removeHere("x"))
        await sync(b)
        await sync(a)
        await sync(b)
        for (const device of [a, b])
            expect(
                device.manga.map(m => m.id),
                device.name
            ).toEqual(["k"])
    })

    it.each(SEEDS)("a cover survives on both devices when one cannot reach the site at all (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: `${SITE}/covers/x.jpg` }
        catalog = ["x"]
        const [a, b] = await startWith(title("x", { coverUrl: site["x"]! }))
        const error = await down()
        vi.mocked(resolveCoverFor).mockImplementation(async m => {
            if (acted.name === "B") throw error
            return site[m.sourceMangaId!]
        })
        const fetchGood = vi.mocked(fetchCoverBlob).getMockImplementation()!
        vi.mocked(fetchCoverBlob).mockImplementation(async url =>
            acted.name === "B" && url.startsWith(SITE) ? undefined : fetchGood(url)
        )
        const steps = shuffle(
            [a, b].flatMap(device => [() => act(device, backfill), () => sync(device), () => sync(device)]),
            random
        )
        for (const step of steps) await step()
        await settle([b, a])
        expect([coversOf(a), coversOf(b)]).toEqual([{ x: site["x"] }, { x: site["x"] }])
    })

    it.each(SEEDS)("a found cover reaches the other device, whatever its clock says (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: `${SITE}/covers/x.jpg`, y: `${SITE}/covers/y.jpg` }
        const [a, b] = await startWith(title("x"), title("y"))
        const skewed = (ms: number, step: () => Promise<unknown>) => async () => {
            vi.setSystemTime(Date.now() + ms)
            await step()
            vi.setSystemTime(Date.now() - ms)
        }
        const skew = [0, 7_200_000, -7_200_000][seed % 3]!
        const steps = shuffle(
            [
                () => act(a, () => visit("x")),
                () => act(a, backfill),
                () => sync(a),
                () => sync(a),
                skewed(skew, () => act(b, () => rateHere("x", 4))),
                skewed(skew, () => act(b, () => rateHere("y", 3))),
                skewed(skew, () => sync(b)),
                skewed(skew, () => sync(b)),
                skewed(skew, () => act(b, () => visit("y")))
            ],
            random
        )
        for (const step of steps) await step()
        for (let i = 0; i < 3; i++) {
            await act(a, backfill)
            await sync(a)
            await skewed(skew, () => sync(b))()
        }
        vi.setSystemTime(Date.now() + 8_000_000)
        for (let i = 0; i < 2; i++) for (const d of [a, b]) await sync(d)
        for (const d of [a, b]) {
            expect(coversOf(d), d.name).toEqual(site)
            expect(d.manga.map(m => [m.id, m.rating]).sort(), d.name).toEqual([
                ["x", 4],
                ["y", 3]
            ])
        }
        await staysSettled(a, b, random)
    })

    it("a removal holds against a cover found together with genres", async () => {
        site = { x: `${SITE}/covers/x.jpg` }
        const [a, b] = await startWith(title("x"), title("k"))
        await act(a, () => removeHere("x"))
        await act(b, backfill)
        await act(b, () => titles.setGenres("x", ["Drama"]))
        await sync(b)
        await sync(a)
        await sync(b)
        for (const device of [a, b])
            expect(
                device.manga.map(m => m.id),
                device.name
            ).toEqual(["k"])
    })

    it.each([...SEEDS, 11, 12, 13, 14, 15, 16])(
        "settle whatever the order of visits, passes, failures and syncs (seed %i)",
        async seed => {
            const random = rng(seed)
            site = { w: `${SITE}/covers/s.jpg`, x: `${SITE}/covers/s.jpg`, y: LOGO, v: LOGO, z: `${CDN}/z.jpg` }
            catalog = random() < 0.5 ? ["v"] : ["v", "z"]
            const list = random() < 0.5 ? ["A"] : ["A", "B"]
            cdnReaders = list
            const contains = vi
                .spyOn(fakeBrowser.permissions, "contains")
                .mockImplementation(
                    (async ({ origins }: { origins: string[] }) =>
                        cdnReaders.includes(acted.name) || !origins[0]!.startsWith(CDN)) as never
                )
            try {
                const [a, b] = await startWith(...["v", "w", "x", "y", "z"].map(id => title(id)))
                const error = await down()
                const normal = vi.mocked(resolveCoverFor).getMockImplementation()!
                vi.mocked(resolveCoverFor).mockImplementation(async m => {
                    if (random() < 0.3) throw error
                    return site[m.sourceMangaId!]
                })
                const steps = shuffle(
                    [a, b].flatMap(d => [
                        ...["v", "w", "x", "y", "z"].map(id => () => act(d, () => visit(id))),
                        () => act(d, backfill),
                        () => act(d, backfill),
                        () => sync(d),
                        () => sync(d),
                        () => sync(d)
                    ]),
                    random
                )
                steps.splice(Math.floor(random() * steps.length), 0, () => act(b, () => rateHere("z", 4)))
                for (const step of steps) await step()
                vi.mocked(resolveCoverFor).mockImplementation(normal)
                for (let i = 0; i < 3; i++) {
                    vi.setSystemTime(Date.now() + 86_400_000)
                    await settle(shuffle([a, b], random))
                }
                for (const d of [a, b])
                    expect(
                        d.manga.find(m => m.id === "z"),
                        d.name
                    ).toMatchObject({
                        rating: 4,
                        coverUrl: expect.stringMatching(catalog.includes("z") ? /z.jpg$/ : /demo.example.z.jpg$/)
                    })
                await staysSettled(a, b, random)
            } finally {
                contains.mockRestore()
            }
        }
    )

    it.each(SEEDS)("a removal holds against everything a lookup finds (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: `${SITE}/covers/x.jpg` }
        const [a, b] = await startWith(title("x"), title("k"))
        await act(a, () => removeHere("x"))
        const steps = shuffle(
            [
                () => act(b, backfill),
                () => act(b, () => titles.setGenres("x", ["Drama"])),
                () => act(b, () => titles.setAnilistId("x", 77)),
                () => act(b, () => titles.recordMetadataLookup("x", { status: "completed" }, Date.now())),
                () => sync(b),
                () => sync(b),
                () => sync(a),
                () => sync(a)
            ],
            random
        )
        for (const step of steps) await step()
        for (const device of [a, b, a]) await sync(device)
        for (const device of [a, b]) {
            expect(
                device.manga.map(m => m.id),
                device.name
            ).toEqual(["k"])
        }
    })

    it.each(SEEDS)("a later edit of the reader's still outranks a removal (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: `${SITE}/covers/x.jpg` }
        const [a, b] = await startWith(title("x"), title("k"))
        await act(a, () => removeHere("x"))
        const steps = shuffle([() => act(b, backfill), () => act(b, () => rateHere("x", 4))], random)
        for (const step of steps) await step()
        for (const device of [b, a, b]) await sync(device)
        for (const device of [a, b]) {
            expect(device.manga.find(m => m.id === "x")?.rating, device.name).toBe(4)
        }
    })

    it("a real cover comes back once the other name of the series is gone", async () => {
        site = { x: `${SITE}/covers/s.jpg`, y: `${SITE}/covers/s.jpg` }
        const [a] = await startWith(title("x", { coverUrl: site["x"]! }), title("y", { coverUrl: site["y"]! }))
        await act(a, backfill)
        await act(a, () => removeHere("y"))
        await act(a, backfill)
        await act(a, backfill)
        expect(coversOf(a)).toEqual({ x: site["x"] })
    })

    it("leave the cover the reader chose on the account alone", async () => {
        const chosen = "https://weeb.example/covers/chosen.jpg"
        site = { x: `${SITE}/covers/x.jpg` }
        const [a, b] = await startWith(title("x"))
        const row = account.rows.get("x")!
        account.rows.set("x", { ...row, displayCoverUrl: chosen, seq: ++account.seq })
        for (const device of [a, b]) await act(device, () => visit("x"))
        await settle([a, b])
        for (const device of [a, b]) {
            expect(device.manga[0], device.name).toMatchObject({ displayCoverUrl: chosen, coverUrl: site["x"] })
        }
        expect(account.rows.get("x")).toMatchObject({ displayCoverUrl: chosen })
        await staysSettled(a, b, rng(1))
    })

    it.each([
        ["another image host", "https://cdn1.demo.example/c/x.jpg", "https://cdn2.demo.example/c/x.jpg"],
        ["another size", `${CDN}/c/x.jpg?w=300`, `${CDN}/c/x.jpg?w=600`],
        ["another file", `${CDN}/c/x-small.jpg`, `${CDN}/c/x.jpg`]
    ])("settle when the site names %s to each device", async (_name, forA, forB) => {
        const contains = vi
            .spyOn(fakeBrowser.permissions, "contains")
            .mockImplementation((async ({ origins }: { origins: string[] }) => !origins[0]!.includes("//cdn")) as never)
        vi.mocked(fetchCoverBlob).mockImplementation(async () => undefined)
        vi.mocked(resolveCoverFor).mockImplementation(async () => (acted.name === "A" ? forA : forB))
        const days = async (count: number) => {
            for (let day = 0; day < count; day++) {
                for (const device of [a, b]) {
                    await act(device, backfill)
                    await sync(device)
                }
                vi.setSystemTime(Date.now() + 86_400_000)
            }
        }
        const [a, b] = await startWith(title("x"))
        try {
            await days(10)
            const seq = account.seq
            await days(20)
            expect(account.seq, "rows the account took").toBe(seq)
            expect(coversOf(a)).toEqual(coversOf(b))
            expect([forA, forB]).toContain(coversOf(a)["x"])
        } finally {
            contains.mockRestore()
        }
    })
})

// Version 0.35.3 cut "Online" off a name when the address did not spell it. The whole name is for new titles only.
describe("a name an older version cut, on two devices", () => {
    const pageUrl = "https://demo.example/novel/4821-sword-world-online/chapter-5"
    const nameIt = (mangaId: string) => {
        tick()
        const signals = { url: pageUrl, ogTitle: "Sword World Online Chapter 5", heading: "Sword World Online" }
        const executeScript = async () => [{ result: signals }]
        vi.stubGlobal("browser", { ...fakeBrowser, scripting: { executeScript } })
        return nameTitleFromPage({ tabId: 1, pageUrl, mangaId, sourceMangaId: "4821-sword-world-online" }).finally(() =>
            vi.stubGlobal("browser", fakeBrowser)
        )
    }
    const row = (named: string) =>
        title("sword", {
            title: named,
            normalizedTitle: named.toLowerCase(),
            sourceMangaId: "4821-sword-world-online",
            mangaUrl: "https://demo.example/novel/4821-sword-world-online"
        })

    it.each(SEEDS)("keeps the cut name everywhere, and sends nothing (seed %i)", async seed => {
        const [a, b] = await startWith(row("Sword World"))
        const sent = account.answers.length
        const steps = [
            () => on(a, () => nameIt("sword")),
            () => on(b, () => nameIt("sword")),
            () => sync(a),
            () => sync(b)
        ]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        for (const rows of [a.manga, b.manga, [...account.rows.values()]]) {
            expect(rows.map(r => r.title)).toEqual(["Sword World"])
        }
        expect(account.answers.length).toBe(sent)
    })

    it.each(SEEDS)("one device still cutting it, the other not: one title, one name (seed %i)", async seed => {
        const [a, b] = await startWith(row("4821 Sword World Online"))
        const cutIt = () => {
            tick()
            return titles.setSeriesDetails("sword", { name: { title: "Sword World", normalizedTitle: "sword world" } })
        }
        const steps = [() => on(a, cutIt), () => on(b, () => nameIt("sword")), () => sync(a), () => sync(b)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        const names = [a.manga, b.manga, [...account.rows.values()]].map(rows => rows.map(r => r.title))
        expect(names[0]).toHaveLength(1)
        expect(["Sword World", "Sword World Online"]).toContain(names[0]![0])
        expect(names).toEqual([names[0], names[0], names[0]])
        for (const device of [a, b]) await settled(device)
    })
})

describe("one series on two sites, on a device with this version and one that still cuts the name", () => {
    const nameHere = (id = "here", slug = "55511") => {
        tick()
        const pageUrl = `https://demo.example/novel/${slug}/chapter-5`
        const signals = { url: pageUrl, ogTitle: "Sword World Online Chapter 5", heading: "Sword World Online" }
        vi.stubGlobal("browser", { ...fakeBrowser, scripting: { executeScript: async () => [{ result: signals }] } })
        return nameTitleFromPage({ tabId: 1, pageUrl, mangaId: id, sourceMangaId: slug }).finally(() =>
            vi.stubGlobal("browser", fakeBrowser)
        )
    }
    const unnamed = (id = "here", slug = "55511", sourceId = "demo") =>
        title(id, { title: slug, normalizedTitle: slug, sourceMangaId: slug, sourceId })
    const names = (device: Device) => device.manga.map(row => row.title).sort()
    const cutThere = async () => {
        tick()
        await db.manga.put(title("there", { title: "Sword World", normalizedTitle: "sword world", sourceId: "other" }))
    }

    it.each(SEEDS)("is one entry whichever name came first (seed %i)", async seed => {
        const [a, b] = await startWith(title("here", { title: "55511", normalizedTitle: "55511" }))
        const steps = [() => on(a, () => nameHere()), () => on(b, cutThere), () => sync(a), () => sync(b)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        const both = [
            ["here", "Sword World"],
            ["there", "Sword World"]
        ]
        for (const { manga } of [a, b]) expect(manga.map(row => [row.id, row.title]).sort()).toEqual(both)
        expect([...account.rows.values()].map(row => [row.clientId, row.title]).sort()).toEqual(both)
        for (const device of [a, b]) await settled(device)
    })

    it.each(["A", "a third device"])(
        "a title removed on B stays removed when the cut name comes from %s",
        async from => {
            const [a, b] = await startWith(unnamed())
            await on(a, () => nameHere())
            await converge(a, b)
            await on(b, () => removeHere("here"))
            const c = from === "A" ? a : newDevice("C")
            if (c !== a) await sync(c)
            await on(c, cutThere)
            if (c !== a) await sync(c)
            await sync(a)
            await converge(a, b)
            for (const { manga } of [a, b]) expect(manga.map(row => row.id)).toEqual(["there"])
            const live = [...account.rows.values()].filter(row => !row.deleted)
            expect(live.map(row => row.clientId)).toEqual(["there"])
        }
    )

    it.each(SEEDS)("two sites each named on another device both take the cut name (seed %i)", async seed => {
        const [a, b] = await startWith(unnamed(), unnamed("second", "66611", "second"))
        const steps = [
            () => on(a, () => nameHere()),
            () => on(b, () => nameHere("second", "66611")),
            () => on(a, () => readHere("here", 7)),
            () => sync(a),
            () => sync(b)
        ]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        for (const device of [a, b]) expect(names(device)).toEqual(["Sword World Online", "Sword World Online"])
        await on(a, cutThere)
        await converge(a, b)
        await converge(a, b)
        for (const device of [a, b]) {
            expect(names(device)).toEqual(["Sword World", "Sword World", "Sword World"])
            expect(device.manga.find(row => row.id === "here")!.lastReadChapterNumber).toBe(7)
            await settled(device)
        }
        expect([...account.rows.values()].map(row => row.title)).toEqual(names(a))
    })

    it("the whole name given back on another device is not cut again", async () => {
        const [a, b] = await startWith(unnamed())
        await on(a, () => nameHere())
        await on(a, cutThere)
        await converge(a, b)
        expect(names(a)).toEqual(["Sword World", "Sword World"])
        await on(b, () => {
            tick()
            const name = { title: "Sword World Online", normalizedTitle: "sword world online" }
            return titles.setSeriesDetails("here", { name })
        })
        await converge(a, b)
        for (const { manga } of [a, b]) {
            expect(manga.find(row => row.id === "here")!.title).toBe("Sword World Online")
        }
    })

    it.each(["A", "B"])("nor when both devices had it from the page, given back on %s", async on_ => {
        const [a, b] = await startWith(unnamed())
        for (const device of [a, b]) await on(device, () => nameHere())
        await converge(a, b)
        await on(a, cutThere)
        await converge(a, b)
        for (const device of [a, b]) expect(names(device)).toEqual(["Sword World", "Sword World"])
        await on(on_ === "A" ? a : b, () => {
            tick()
            const name = { title: "Sword World Online", normalizedTitle: "sword world online" }
            return titles.setSeriesDetails("here", { name })
        })
        await converge(a, b)
        for (const { manga } of [a, b]) {
            expect(manga.find(row => row.id === "here")!.title).toBe("Sword World Online")
        }
    })
})

describe("a title saved with its site's words around the name", () => {
    const SLUG = "lantern-keeper"
    const SAVED = "[Manga]: Manga Lantern Keeper Read"
    const NAME = "Lantern Keeper"
    const named = (name: string) => ({ title: name, normalizedTitle: name.toLowerCase() })
    const saved = (more: Partial<LibraryManga> = {}) =>
        title(SLUG, { ...named(SAVED), sourceMangaId: SLUG, lastReadChapterNumber: 4, lastReadAt: 1, ...more })
    const nameOn = ({ manga }: Device) => manga.find(row => row.id === SLUG)?.title
    const names = (...devices: Device[]) => [...devices.map(nameOn), account.rows.get(SLUG)?.title]
    const clean = (device: Device) =>
        on(device, () => {
            tick()
            return cleanSavedNames()
        })
    const asReleased = async <T>(act: () => Promise<T>): Promise<T> => {
        release.old = true
        return act().finally(() => (release.old = false))
    }
    const syncReleased = (device: Device) => asReleased(() => sync(device))
    // Both devices hold the saved name, synced by 0.35.3.
    const startReleased = async (...rows: LibraryManga[]) => {
        const devices = await asReleased(() => startWith(saved(), ...rows))
        expect(names(...devices)).toEqual([SAVED, SAVED, SAVED])
        return devices
    }
    // A chapter opened on 0.35.3: a name equal to the address is traded for the one its series page has.
    const visitReleased = (device: Device, chapter: number) =>
        on(device, async () => {
            await readHere(SLUG, chapter)
            if ((await db.manga.get(SLUG))!.title === NAME) await titles.setSeriesDetails(SLUG, { name: named(SAVED) })
        })

    it.each(SEEDS)("gets one real name everywhere, with nothing left to send (seed %i)", async seed => {
        const [a, b] = await startReleased()
        const steps = [
            () => clean(a),
            () => clean(b),
            () => sync(a),
            () => sync(b),
            () => on(b, () => readHere(SLUG, 9))
        ]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        expect(names(a, b)).toEqual([NAME, NAME, NAME])
        for (const device of [a, b]) {
            expect(device.manga[0]!.lastReadChapterNumber).toBe(9)
            await settled(device)
        }
    })

    it.each(SEEDS)("stays removed when B removes it while A cleans it (seed %i)", async seed => {
        const [a, b] = await startReleased()
        const steps = [() => clean(a), () => on(b, () => removeHere(SLUG)), () => sync(a), () => sync(b)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        expect([a.manga.length, b.manga.length, account.live().size]).toEqual([0, 0, 0])
    })

    it("stays removed when the clean name reaches the account before the removal, and after it", async () => {
        for (const removedFirst of [true, false]) {
            startNewAccount()
            const [a, b] = await startReleased()
            await on(b, () => removeHere(SLUG))
            await clean(a)
            for (const device of removedFirst ? [b, a] : [a, b]) await sync(device)
            await converge(b, a)
            const left = [a.manga.length, b.manga.length, account.live().size]
            expect(left, `removal sent first: ${removedFirst}`).toEqual([0, 0, 0])
        }
    })

    it("keeps its place in the list on the other device", async () => {
        const [a, b] = await startReleased(title("later"))
        const placeOn = ({ manga }: Device) => manga.find(row => row.id === SLUG)!.updatedAt
        const before = placeOn(b)
        await clean(a)
        expect(placeOn(a)).toBe(before)
        await converge(a, b)
        expect(names(a, b)).toEqual([NAME, NAME, NAME])
        expect(placeOn(b)).toBeLessThanOrEqual(before + 1)
    })

    it("is clean again after every sync beside a device on 0.35.3, which sends nothing without a visit", async () => {
        const [a, released] = await startReleased()
        await sync(a)
        await syncReleased(released)
        for (const chapter of [5, 6, 7]) {
            await visitReleased(released, chapter)
            await syncReleased(released)
            await sync(a)
            await syncReleased(released)
            expect(names(a, released), `chapter ${chapter}`).toEqual([NAME, NAME, NAME])
        }
        const sent = account.answers.length
        for (let round = 0; round < 3; round++) {
            await sync(a)
            await syncReleased(released)
        }
        expect(account.answers.length).toBe(sent)
        await converge(a, released)
        expect(names(a, released)).toEqual([NAME, NAME, NAME])
        for (const device of [a, released]) await settled(device)
    })

    it("is cleaned on a device linked afterwards, though the account's row is newer", async () => {
        const [, released] = await startReleased()
        await on(released, () => readHere(SLUG, 9))
        await syncReleased(released)
        const a = newDevice("A")
        a.manga = [saved({ addedAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000 })]
        await clean(a)
        expect(nameOn(a)).toBe(NAME)
        await sync(a)
        await sync(a)
        expect(names(a)).toEqual([NAME, NAME])
        expect(a.manga[0]!.lastReadChapterNumber).toBe(9)
    })

    // The account's own job (weeb-ltd lib/library-titles.ts) gives a title a cleaner name to show, made out of the saved
    // one. The device's own name for the title stays as it was sent.
    const showOnAccount = async () => {
        const { title, displayTitle, ...row } = account.rows.get(SLUG)!
        const shown = String(title)
            .replace(/^read\s+manga\s+/i, "")
            .replace(/\s+-\s+[^-]*scans$/i, "")
        if (row.deleted || displayTitle || shown === title) return
        account.rows.set(SLUG, { ...row, title, displayTitle: shown, seq: ++account.seq })
    }
    const shownOn = ({ manga: [row] }: Device) => row!.displayTitle ?? row!.title
    const OF_THE_ACCOUNT = [
        [`Read Manga ${NAME} Online`, `${NAME} Online`],
        [`[Manga] ${NAME} - Paper Lamp Scans`, `[Manga] ${NAME}`]
    ] as const

    describe.each(OF_THE_ACCOUNT)("%s, which the account shows as %s", (name, shown) => {
        it.each(SEEDS)("gets its real name everywhere, whenever the account names it (seed %i)", async seed => {
            const [a, b] = await asReleased(() => startWith(saved(named(name))))
            const steps = [
                showOnAccount,
                showOnAccount,
                () => clean(a),
                () => clean(b),
                () => sync(a),
                () => sync(b),
                () => on(b, () => readHere(SLUG, 9))
            ]
            for (const step of shuffle(steps, rng(seed))) await step()
            await showOnAccount()
            await converge(a, b)
            await showOnAccount()
            await converge(a, b)
            expect([shownOn(a), shownOn(b)]).toEqual([NAME, NAME])
            expect(new Set(names(a, b)).size).toBe(1)
            for (const device of [a, b]) await settled(device)
        })

        it("gets it at the update when both devices already show the account's name", async () => {
            const devices = await asReleased(async () => {
                const started = await startWith(saved(named(name)))
                await showOnAccount()
                await converge(...started)
                return started
            })
            expect(devices.map(shownOn)).toEqual([shown, shown])
            for (const device of devices) {
                await clean(device)
                expect(shownOn(device)).toBe(NAME)
                expect(device.manga[0]!.displayTitle).toBeUndefined()
            }
            await converge(...devices)
            expect(names(...devices)).toEqual([NAME, NAME, NAME])
            for (const device of devices) await settled(device)
        })

        it("does not show the account's name of before once a device has cleaned it", async () => {
            const [a] = await asReleased(() => startWith(saved(named(name))))
            await clean(a)
            const cleaned = shownOn(a)
            await showOnAccount()
            await sync(a)
            expect(shownOn(a)).toBe(NAME)
            expect(cleaned).toContain(NAME)
        })
    })

    it.each(SEEDS)("leaves a name of the account's that says something else (seed %i)", async seed => {
        const [a, b] = await asReleased(() => startWith(saved()))
        account.rows.set(SLUG, { ...account.rows.get(SLUG)!, displayTitle: "My Lantern", seq: ++account.seq })
        const steps = [() => sync(a), () => clean(a), () => sync(b), () => clean(b)]
        await sync(a)
        await sync(b)
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        expect([shownOn(a), shownOn(b)]).toEqual(["My Lantern", "My Lantern"])
        expect(names(a, b)).toEqual([SAVED, SAVED, SAVED])
        for (const device of [a, b]) await settled(device)
    })

    // Titles with one name are one entry in the account's list, which then shows the furthest chapter of the two.
    describe("beside another title of its site", () => {
        type Saved = { slug: string; as: string; share?: string; heading: string }
        const visit = (device: Device, { slug, as, share = as, heading }: Saved, chapter: number) =>
            on(device, async () => {
                await readHere(slug, chapter)
                const pageUrl = chapterUrl(slug, chapter)
                const signals = {
                    url: pageUrl,
                    ogTitle: `${share} Chapter ${chapter}`,
                    heading: `${heading} Chapter ${chapter}`
                }
                const executeScript = async () => [{ result: signals }]
                vi.stubGlobal("browser", { ...fakeBrowser, scripting: { executeScript } })
                await nameTitleFromPage({ tabId: 1, pageUrl, mangaId: slug, sourceMangaId: slug }).finally(() =>
                    vi.stubGlobal("browser", fakeBrowser)
                )
            })
        // A title whose page was read once is not read again while the background runs, whichever device it is on.
        const novelOf = (seed: number) => `${SLUG}-novel-3f9c2b7${seed}`
        const mangaOf = (seed: number) => `${SLUG}-3f9c2b6${seed}`
        const pairsOf = (seed: number): [string, [Saved, string], [Saved, string]][] => [
            [
                "a manga and a novel",
                [{ slug: SLUG, as: SAVED, share: `Manga ${NAME} Read`, heading: NAME }, NAME],
                [{ slug: `${SLUG}-novel`, as: `[Novel] ${NAME}`, share: NAME, heading: NAME }, `[Novel] ${NAME}`]
            ],
            [
                "a manga and a novel that only their pages name",
                [{ slug: "48213", as: `${NAME} Manga`, heading: NAME }, `${NAME} Manga`],
                [{ slug: "48214", as: `${NAME} Novel`, heading: NAME }, `${NAME} Novel`]
            ],
            [
                "a series called the same but for an 'Online'",
                [{ slug: "blade-song", as: "Blade Song", heading: "Blade Song" }, "Blade Song"],
                [
                    { slug: "blade-song-online-4821", as: "Blade Song Online Manga", heading: "Blade Song Online" },
                    "Blade Song Online"
                ]
            ],
            [
                "a manga and a novel still called after its address",
                [{ slug: SLUG, as: SAVED, share: `Manga ${NAME} Read`, heading: NAME }, NAME],
                [{ slug: novelOf(seed), as: `${NAME} Novel`, heading: NAME }, `${NAME} Novel`]
            ],
            [
                "a manga that only its page names and a novel still called after its address",
                [{ slug: mangaOf(seed), as: `${NAME} Manga`, heading: NAME }, NAME],
                [{ slug: novelOf(seed), as: `${NAME} Novel`, share: NAME, heading: NAME }, `${NAME} Novel`]
            ]
        ]
        it.each(SEEDS.flatMap(seed => pairsOf(seed).map(([kind, one, two]) => [kind, seed, one, two] as const)))(
            "%s: both keep a name of their own everywhere (seed %i)",
            async (_, seed, [one, oneEnds], [two, twoEnds]) => {
                const rows = [one, two].map(({ slug, as }) => title(slug, { ...named(as), lastReadChapterNumber: 1 }))
                const [a, b] = await asReleased(() => startWith(...rows))
                const steps = [
                    () => clean(a),
                    () => clean(b),
                    () => visit(a, one, 12),
                    () => visit(b, two, 201),
                    () => visit(a, two, 200),
                    () => sync(a),
                    () => sync(b)
                ]
                for (const step of shuffle(steps, rng(seed))) await step()
                await converge(a, b)
                for (const device of [a, b]) {
                    await visit(device, two, 202)
                    await visit(device, one, 13)
                }
                await converge(a, b)
                for (const { manga } of [a, b]) {
                    const nameOf = ({ slug }: Saved) => manga.find(row => row.id === slug)!.title
                    expect([nameOf(one), nameOf(two)]).toEqual([oneEnds, twoEnds])
                }
                const listed = [one, two].map(({ slug }) => account.rows.get(slug)!)
                expect(listed.map(row => row["title"])).toEqual([oneEnds, twoEnds])
                expect(listed.map(row => row["lastReadChapterNumber"])).toEqual([13, 202])
                for (const device of [a, b]) await settled(device)
            }
        )
    })

    // The series page's own heading has a word of the site's that the chapter page's has not.
    it.each(SEEDS)("keeps one name when a site's two pages disagree on it (seed %i)", async seed => {
        const [a, b] = await startReleased()
        const visit = (device: Device, chapter: number) =>
            on(device, async () => {
                await readHere(SLUG, chapter)
                vi.mocked(resolveMangaMetadata).mockResolvedValueOnce({ title: `${NAME} Manga` } as never)
                const mangaUrl = `https://demo.example/manga/${SLUG}`
                await refreshExternalMangaMetadata("demo", { sourceMangaId: SLUG, mangaUrl }, SLUG)
                vi.mocked(resolveMangaMetadata).mockReset()
                const pageUrl = chapterUrl(SLUG, chapter)
                const signals = {
                    url: pageUrl,
                    ogTitle: `${NAME} Manga Chapter ${chapter}`,
                    heading: `${NAME} Chapter ${chapter}`
                }
                vi.stubGlobal("browser", {
                    ...fakeBrowser,
                    scripting: { executeScript: async () => [{ result: signals }] }
                })
                await nameTitleFromPage({ tabId: 1, pageUrl, mangaId: SLUG, sourceMangaId: SLUG }).finally(() =>
                    vi.stubGlobal("browser", fakeBrowser)
                )
            })
        const steps = [5, 6, 7, 8].map(chapter => () => visit(chapter % 2 ? a : b, chapter))
        for (const step of shuffle([...steps, () => sync(a), () => sync(b)], rng(seed))) await step()
        await converge(a, b)
        expect(names(a, b)).toEqual([NAME, NAME, NAME])
        for (const device of [a, b]) await settled(device)
    })
})
