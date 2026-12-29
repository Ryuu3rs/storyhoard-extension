import {
    SEEDS,
    TOKEN,
    account,
    accountHandlers,
    aniList,
    cases,
    chapterUrl,
    converge,
    createBackup,
    ctx,
    dataSyncSettingsHandlers,
    db,
    exportDatabase,
    fetchMock,
    importDatabase,
    importHandlers,
    json,
    libraryHandlers,
    listChaptersForSource,
    newDevice,
    on,
    rateHere,
    readHere,
    relinkHere,
    removeHere,
    resetSyncBaseline,
    resolveSource,
    rng,
    runAccountSync,
    runAniListImport,
    setMangaNote,
    settled,
    shuffle,
    startNewAccount,
    startWith,
    sync,
    tick,
    title,
    titles,
    toSyncItem,
    trackExternalChapter,
    type Device
} from "../../test-support/two-devices"
import { aniListPass } from "../../test-support/two-anilist-devices"
import { describe, expect, it, vi } from "vitest"
import type { Item } from "../../test-support/fake-account"
import type { LibraryManga } from "../../core/db/database"

// "Open in StoryHoard" pressed on both devices before either has synced, or on one that has not pulled the
// title yet. Opening is not an edit: what the reader set on the other device stays (invariant 1), a removal and
// a later reopen both reach the account (3), and both devices end on one row each with nothing to send (7).
describe("a title opened from weeb.ltd on two devices", () => {
    const ID = "anilist:manga:555"
    const opens = (found: boolean) => async () => {
        tick()
        const best = { sourceId: "demo", sourceMangaId: "d", url: "https://demo.example/manga/d" }
        vi.mocked(resolveSource).mockResolvedValue(
            (found
                ? { matched: true, confidence: "high", best, candidates: [best] }
                : { matched: false, confidence: "none", candidates: [] }) as never
        )
        vi.mocked(listChaptersForSource).mockResolvedValue([
            { id: "demo:chapter:7", mangaId: ID, sourceId: "demo", title: "Ch 7", url: chapterUrl("d", 7), sortKey: 7 }
        ] as never)
        return importHandlers["site:open"]!({ type: "site:open", anilistId: 555, title: "Opened Title" }, ctx)
    }
    const only = (device: Device) => {
        expect(device.manga, device.name).toHaveLength(1)
        return device.manga[0]!
    }

    it.each(cases(["A found a source", "B found a source", "neither found one"] as const))(
        "opened on both before a sync ends as one title ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            const [a, b] = [newDevice("A"), newDevice("B")]
            const steps = shuffle(["A opens", "B opens"], random)
            const syncs = shuffle(["A syncs", "B syncs"], random)
            const mixed = random() < 0.5 ? [...steps, ...syncs] : [steps[0]!, syncs[0]!, steps[1]!, syncs[1]!]
            for (const step of mixed) {
                const device = step.startsWith("A") ? a : b
                if (step.endsWith("syncs")) await sync(device)
                else await on(device, opens(timing.startsWith(device.name)))
            }
            await converge(a, b)
            expect([...account.live().keys()]).toEqual([ID])
            for (const device of [a, b]) {
                expect(only(device)).toMatchObject({ id: ID, readingStatus: "planning" })
                await settled(device)
            }
        }
    )

    it.each(SEEDS)("opened on A after B read and dropped it keeps what B set (seed %i)", async seed => {
        const random = rng(seed)
        const [a, b] = [newDevice("A"), newDevice("B")]
        await on(b, opens(false))
        if (random() < 0.5) await sync(b)
        await on(b, async () => {
            await readHere(ID, 12)
            await libraryHandlers["library:status"]!(
                { type: "library:status", mangaId: ID, status: "dropped" } as never,
                ctx
            )
        })
        const openFirst = random() < 0.5
        if (openFirst) await on(a, opens(random() < 0.5))
        await sync(b)
        if (!openFirst) await on(a, opens(random() < 0.5))
        await converge(a, b)
        for (const device of [a, b]) {
            expect(only(device), device.name).toMatchObject({ readingStatus: "dropped", lastReadChapterNumber: 12 })
            await settled(device)
        }
    })

    it.each(SEEDS)("removed on A and opened again there comes back fresh on both (seed %i)", async seed => {
        const random = rng(seed)
        const [a, b] = [newDevice("A"), newDevice("B")]
        await on(a, opens(false))
        await on(a, () => readHere(ID, 12))
        await sync(a)
        await sync(b)
        await on(a, () => removeHere(ID))
        const removalSent = random() < 0.5
        if (removalSent) await sync(a)
        if (removalSent && random() < 0.5) await sync(b)
        await on(a, opens(false))
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)
        for (const device of [a, b]) {
            expect(only(device), device.name).toMatchObject({ id: ID, readingStatus: "planning" })
            expect(only(device).lastReadChapterNumber, device.name).toBeUndefined()
            await settled(device)
        }
    })

    const setsStatus = (id: string, status: string | null) => () => {
        tick()
        return libraryHandlers["library:status"]!({ type: "library:status", mangaId: id, status } as never, ctx)
    }
    // What an AniList list import leaves for a title being read there: no status and no status time.
    const reading = (extra: Partial<LibraryManga> = {}) => {
        const {
            sourceMangaId: _id,
            mangaUrl: _url,
            ...row
        } = title(ID, {
            title: "Opened Title",
            normalizedTitle: "opened title",
            anilistId: 555,
            sourceId: "anilist.co",
            sourceUrl: "https://anilist.co/manga/555",
            manualTracking: true,
            lastReadChapterNumber: 12,
            lastReadAt: Date.now(),
            ...extra
        })
        return row
    }

    // B holds the title from a list import. The status it sets stays, whichever of the two came first and whichever
    // device reaches the account first.
    it.each(
        ["A opens it first", "B sets it first"].flatMap(order =>
            ["A syncs first", "B syncs first"].flatMap(sync =>
                ["dropped", "paused"].map(status => ({ order, sync, status }))
            )
        )
    )("$status set on B stays when A opens the title ($order, $sync)", async ({ order, sync: first, status }) => {
        const [a, b] = [newDevice("A"), newDevice("B")]
        b.manga = [reading()]
        await sync(b)
        const steps = [() => on(a, opens(false)), () => on(b, setsStatus(ID, status))]
        for (const step of order === "A opens it first" ? steps : steps.reverse()) await step()
        await (first === "A syncs first" ? converge(a, b) : converge(b, a))
        expect(account.rows.get(ID)?.["readingStatus"]).toBe(status)
        for (const device of [a, b]) {
            expect(only(device).readingStatus, device.name).toBe(status)
            await settled(device)
        }
    })

    // A list or another app's file gives a status with no time. It is still the reader's, unlike the opened title's.
    it.each(["A syncs first", "B syncs first"])("a status B imported without a time stays (%s)", async first => {
        const [a, b] = [newDevice("A"), newDevice("B")]
        b.manga = [reading({ readingStatus: "dropped" })]
        if (first === "B syncs first") await sync(b)
        await on(a, opens(false))
        await converge(a, b)
        for (const device of [a, b]) expect(only(device).readingStatus, device.name).toBe("dropped")
    })

    it.each(["opened first", "dropped first"])("merged with the copy dropped here, stays dropped (%s)", async order => {
        const a = newDevice("A")
        a.manga = [title("mine", { title: "Its Other Name", normalizedTitle: "its other name" })]
        const steps = [() => on(a, opens(false)), () => on(a, setsStatus("mine", "dropped"))]
        for (const step of order === "opened first" ? steps : steps.reverse()) await step()
        await on(a, async () => {
            tick()
            await libraryHandlers["library:merge"]!(
                { type: "library:merge", primaryId: ID, loserIds: ["mine"] } as never,
                ctx
            )
        })
        expect(only(a).readingStatus).toBe("dropped")
    })

    describe("and then AniList status sync", () => {
        const directions = { "push only": { push: true, pull: false }, "both ways": { push: true, pull: true } }
        const onList = (status: string) => ({
            status,
            updatedAt: 1_700_000_000,
            totalChapters: 40,
            seriesFinished: true
        })

        it.each(
            (Object.keys(directions) as Array<keyof typeof directions>).flatMap(way =>
                ["COMPLETED", "DROPPED", "PAUSED", "CURRENT", "REPEATING"].map(status => ({ way, status }))
            )
        )("$way: leaves $status on AniList", async ({ way, status }) => {
            const a = newDevice("A")
            await on(a, opens(false))
            await on(a, () => aniListPass(directions[way], onList(status)))
            expect(aniList.saveMediaStatus.mock.calls).toEqual([])
        })

        it("leaves it also for a title removed and opened again, here and on the other device", async () => {
            const [a, b] = [newDevice("A"), newDevice("B")]
            await on(a, opens(false))
            await on(a, setsStatus(ID, "dropped"))
            await converge(a, b)
            await on(a, () => removeHere(ID))
            await on(a, opens(false))
            await converge(a, b)
            for (const device of [a, b]) {
                expect(only(device).readingStatus, device.name).toBe("planning")
                await on(device, () => aniListPass(directions["both ways"], onList("COMPLETED")))
                expect(aniList.saveMediaStatus.mock.calls, device.name).toEqual([])
            }
        })

        const plans = () => {
            tick()
            return libraryHandlers["library:quick-add"]!(
                { type: "library:quick-add", anilistId: 555, title: "Opened Title", mode: "planning" } as never,
                ctx
            )
        }
        const removedThen = async (again: () => Promise<unknown>, id = ID) => {
            const a = newDevice("A")
            a.manga = [title(id)]
            await sync(a)
            await on(a, () => removeHere(id))
            await on(a, again)
            await sync(a)
            expect(only(a)).toMatchObject({ id, readingStatus: "planning" })
            return a
        }

        it.each(Object.keys(directions) as Array<keyof typeof directions>)(
            "%s: a Plan to read chosen for a title removed before is the reader's",
            async way => {
                const a = await removedThen(plans)
                await on(a, () => aniListPass(directions[way], onList("DROPPED")))
                expect(aniList.saveMediaStatus.mock.calls).toEqual([["t", 555, "PLANNING"]])
                expect(only(a).readingStatus).toBe("planning")
            }
        )

        it.each(["merge", "relink"].flatMap(move => ["chosen", "default"].map(plan => ({ move, plan }))))(
            "a title moved onto an id removed before keeps its $plan Plan to read ($move)",
            async ({ move, plan }) => {
                const mine = async () => {
                    tick()
                    await db.manga.put(title("mine", { anilistId: 555, readingStatus: "planning" }))
                    if (plan === "chosen") await setsStatus("mine", "planning")()
                    tick()
                }
                const merges = async () => {
                    await opens(false)()
                    await mine()
                    await libraryHandlers["library:merge"]!(
                        { type: "library:merge", primaryId: ID, loserIds: ["mine"] } as never,
                        ctx
                    )
                }
                const relinks = async () => {
                    await mine()
                    await relinkHere("mine")
                }
                const a = await removedThen(
                    move === "merge" ? merges : relinks,
                    move === "merge" ? ID : "other:manga:n"
                )
                await on(a, () => aniListPass(directions["both ways"], onList("DROPPED")))
                expect(aniList.saveMediaStatus.mock.calls).toEqual(plan === "chosen" ? [["t", 555, "PLANNING"]] : [])
            }
        )

        it("still pushes a Plan to read the reader chose, and adds a title AniList does not list", async () => {
            const a = newDevice("A")
            await on(a, opens(false))
            await on(a, () => aniListPass(directions["push only"], {}))
            expect(aniList.saveMediaStatus.mock.calls).toEqual([["t", 555, "PLANNING"]])
            await on(a, setsStatus(ID, "planning"))
            await on(a, () => aniListPass(directions["push only"], onList("CURRENT")))
            expect(aniList.saveMediaStatus.mock.calls).toEqual([["t", 555, "PLANNING"]])
        })
    })

    // Random walks over both devices. HUNT_SEEDS widens them for a review.
    const WALKS = Array.from({ length: Number(process.env["HUNT_SEEDS"] ?? 40) }, (_, i) => i + 1)

    it.each(WALKS)("any order of opens, edits, removals and syncs ends the same on both (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = [newDevice("A"), newDevice("B")]
        const trace: string[] = []
        for (let n = 0; n < 10; n++) {
            const device = random() < 0.5 ? a : b
            const acts: Array<[string, () => Promise<unknown>]> = [
                ["opens", opens(random() < 0.5)],
                ["reads", () => readHere(ID, 1 + Math.floor(random() * 30))],
                ["sets", setsStatus(ID, ["paused", "dropped", null][Math.floor(random() * 3)]!)],
                ["removes", () => removeHere(ID)],
                ["rates", () => rateHere(ID, 4)]
            ]
            const pick = Math.floor(random() * 6)
            const act = device.manga.length === 0 ? acts[0] : acts[pick]
            trace.push(`${device.name} ${act?.[0] ?? "syncs"}`)
            await (act ? on(device, act[1]) : sync(device))
        }
        // A removal and a re-add on both devices can take three syncs each to settle.
        await converge(a, b)
        await converge(a, b)
        expect([a.manga.length, b.manga.length], trace.join(", ")).toEqual([account.live().size, account.live().size])
        for (const field of ["readingStatus", "rating", "lastReadChapterNumber"] as const)
            expect(a.manga[0]?.[field], `${field}: ${trace.join(", ")}`).toEqual(b.manga[0]?.[field])
        for (const device of [a, b]) await settled(device)
    })

    it.each(WALKS)("without removals, the last status set and the furthest read stay (seed %i)", async seed => {
        const random = rng(seed)
        const [a, b] = [newDevice("A"), newDevice("B")]
        if (random() < 0.5) {
            b.manga = [reading()]
            await sync(b)
        }
        let read = b.manga[0]?.lastReadChapterNumber
        let status: string | undefined
        const trace = [read === undefined ? "new" : "B has it"]
        for (let n = 0; n < 8; n++) {
            const device = random() < 0.5 ? a : b
            const pick = device.manga.length === 0 ? 0 : Math.floor(random() * 4)
            trace.push(`${device.name} ${["opens", "reads", "sets", "syncs"][pick]}`)
            if (pick === 0) await on(device, opens(random() < 0.5))
            else if (pick === 1) await on(device, () => readHere(ID, (read = (read ?? 0) + 1)))
            else if (pick === 2) await on(device, setsStatus(ID, (status = random() < 0.5 ? "paused" : "dropped")))
            else await sync(device)
        }
        await (random() < 0.5 ? converge(a, b) : converge(b, a))
        await converge(a, b)
        for (const device of [a, b]) {
            expect(only(device).lastReadChapterNumber, trace.join(", ")).toBe(read)
            if (status) expect(only(device).readingStatus, trace.join(", ")).toBe(status)
        }
    })

    it("rated and noted on B, then opened on A before A pulled it, keeps both", async () => {
        const [a, b] = [newDevice("A"), newDevice("B")]
        await on(b, opens(false))
        await on(b, () => rateHere(ID, 4))
        await on(b, () => setMangaNote(ID, "from B"))
        await sync(b)
        await on(a, opens(false))
        await converge(a, b)
        expect(account.rows.get(ID)).toMatchObject({ rating: 4, notes: "from B" })
        for (const device of [a, b]) {
            expect(only(device), device.name).toMatchObject({ rating: 4, notes: "from B" })
            await settled(device)
        }
    })
})

// WEEB-80. The same title added on both devices, one before it has pulled the other's. A device that just added the
// title never set its empty fields, so they erase nothing (invariant 1); a field cleared after it held a value still
// clears everywhere; and both devices end the same with nothing left to send (7).
describe("a title added on a device that has not pulled it yet", () => {
    type Way = { id: string; add: () => Promise<unknown>; sets?: Record<string, unknown> }
    const listed = { id: "anilist:manga:555", name: "Added Title" }
    const series = { sourceMangaId: "d", mangaUrl: "https://demo.example/manga/d" }
    const WAYS: Record<string, Way> = {
        "the weeb.ltd button": {
            id: listed.id,
            add: () => {
                vi.mocked(resolveSource).mockResolvedValue({
                    matched: false,
                    confidence: "none",
                    candidates: []
                } as never)
                return importHandlers["site:open"]!({ type: "site:open", anilistId: 555, title: listed.name }, ctx)
            }
        },
        "Discover, plan to read": {
            id: listed.id,
            add: () =>
                libraryHandlers["library:quick-add"]!(
                    { type: "library:quick-add", anilistId: 555, title: listed.name, mode: "planning" } as never,
                    ctx
                ),
            // Chosen by the reader with the add, so the newer choice wins.
            sets: { readingStatus: "planning" }
        },
        "Discover, already read": {
            id: listed.id,
            add: () =>
                libraryHandlers["library:quick-add"]!(
                    { type: "library:quick-add", anilistId: 555, title: listed.name, mode: "read" } as never,
                    ctx
                ),
            sets: { status: "completed" }
        },
        "a source's search result": {
            id: "demo:manga:d",
            add: () =>
                libraryHandlers["library:add"]!(
                    {
                        type: "library:add",
                        sourceId: "demo",
                        sourceMangaId: "d",
                        mangaUrl: series.mangaUrl,
                        title: listed.name
                    } as never,
                    ctx
                )
        },
        "reading it on its site": {
            id: "demo:manga:d",
            add: () => trackExternalChapter({ url: chapterUrl("d", 3), sourceId: "demo", number: 3, mangaInfo: series })
        },
        "a backup from another app": {
            id: listed.id,
            add: () =>
                importHandlers["import:reader"]!(
                    {
                        type: "import:reader",
                        format: "tachiyomi-json",
                        dataB64: btoa(
                            JSON.stringify({
                                version: 2,
                                mangas: [{ manga: ["/d", listed.name, 1, 0, 0], track: [{ s: 2, r: 555 }] }],
                                categories: [],
                                extensions: []
                            })
                        )
                    } as never,
                    ctx
                )
        },
        "an AniList list": {
            id: listed.id,
            add: () => {
                aniList.getAniListConfig.mockResolvedValue({ token: "t" })
                aniList.getViewerMangaList.mockResolvedValue([
                    { anilistId: 555, title: listed.name, status: "unknown", progress: 0, genres: [], nsfw: false }
                ])
                return runAniListImport()
            }
        }
    }

    const only = (device: Device) => {
        expect(device.manga, device.name).toHaveLength(1)
        return device.manga[0]!
    }
    const adds = (way: Way) => async () => {
        tick()
        await way.add()
        expect((await db.manga.toArray()).map(m => m.id)).toEqual([way.id])
    }
    // Two devices that synced before either had the title.
    async function pair(): Promise<[Device, Device]> {
        const devices: [Device, Device] = [newDevice("A"), newDevice("B")]
        for (const device of devices) await sync(device)
        return devices
    }

    // One reader edit per field, each through the write the app uses.
    const EDITS: Record<string, { set: (id: string) => Promise<unknown>; clear: (id: string) => Promise<unknown> }> = {
        rating: { set: id => titles.setRating(id, 4), clear: id => titles.setRating(id, undefined) },
        notes: { set: id => setMangaNote(id, "mine"), clear: id => setMangaNote(id, undefined) },
        categories: { set: id => titles.setCategories(id, ["fav"]), clear: id => titles.setCategories(id, []) },
        nsfw: { set: id => titles.setNsfw(id, true), clear: id => titles.setNsfw(id, false) },
        onHold: { set: id => titles.setOnHold(id, true), clear: id => titles.setOnHold(id, false) },
        ...Object.fromEntries(
            Object.entries({
                readingDirection: "rtl",
                pageFit: "height",
                pageWidthPct: 70,
                noGapContinuous: true,
                continuousScroll: true,
                readerTheme: "dark"
            }).map(([field, value]) => [
                field,
                {
                    set: (id: string) => titles.setReadingPrefs(id, { [field]: value }),
                    clear: (id: string) => titles.setReadingPrefs(id, { [field]: undefined })
                }
            ])
        )
    }
    const EDITED = {
        rating: 4,
        notes: "mine",
        categories: ["fav"],
        nsfw: true,
        onHold: true,
        readingDirection: "rtl",
        pageFit: "height",
        pageWidthPct: 70,
        noGapContinuous: true,
        continuousScroll: true,
        readerTheme: "dark"
    }
    const FOUND = {
        coverUrl: "https://covers.example/d.jpg",
        genres: ["Action"],
        status: "ongoing",
        anilistId: 777
    }
    async function setEverything(id: string) {
        for (const { set } of Object.values(EDITS)) {
            tick()
            await set(id)
        }
        tick()
        await titles.recordMetadataLookup(id, FOUND as never, Date.now())
        await readHere(id, 12)
        tick()
        await titles.setReadingStatus(id, "paused")
    }
    const SET = { ...EDITED, ...FOUND, readingStatus: "paused", lastReadChapterNumber: 12 }
    const anilistIdOf = (way: Way) => (way.id === listed.id ? 555 : FOUND.anilistId)

    // Nothing more goes out, however often either device syncs.
    async function quiet(a: Device, b: Device) {
        const sent = account.answers.length
        await converge(a, b)
        expect(account.answers.length, "pushes after both devices settled").toBe(sent)
        for (const device of [a, b]) await settled(device)
    }

    const orders = Object.keys(WAYS).flatMap(way => ["A syncs next", "B syncs next"].map(order => ({ way, order })))

    it.each(orders)("keeps every value B set when A adds it later ($way, $order)", async ({ way: name, order }) => {
        const way = WAYS[name]!
        const [a, b] = await pair()
        await on(b, adds(way))
        await on(b, () => setEverything(way.id))
        await sync(b)
        await on(a, adds(way))
        await (order === "A syncs next" ? converge(a, b) : converge(b, a))

        const expected = { ...SET, anilistId: anilistIdOf(way), ...way.sets }
        expect(account.rows.get(way.id)).toMatchObject(expected)
        for (const device of [a, b]) expect(only(device), device.name).toMatchObject(expected)
        await quiet(a, b)
    })

    // The other order: A sets the values first and has not synced, and the row B adds later reaches the account first.
    it.each(orders)("keeps every value A set when B adds it later ($way, $order)", async ({ way: name, order }) => {
        const way = WAYS[name]!
        const [a, b] = await pair()
        await on(a, adds(way))
        await on(a, () => setEverything(way.id))
        await on(b, adds(way))
        if (order === "B syncs next") await sync(b)
        await converge(a, b)

        const expected = { ...SET, anilistId: anilistIdOf(way), ...way.sets }
        expect(account.rows.get(way.id)).toMatchObject(expected)
        for (const device of [a, b]) expect(only(device), device.name).toMatchObject(expected)
        await quiet(a, b)
    })

    it.each(Object.keys(EDITS))("a %s cleared on purpose after both hold it clears everywhere", async field => {
        const way = WAYS["the weeb.ltd button"]!
        const [a, b] = await pair()
        await on(b, adds(way))
        await on(b, () => EDITS[field]!.set(way.id))
        await sync(b)
        await on(a, adds(way))
        await converge(a, b)
        expect(only(a)[field as keyof LibraryManga]).toEqual(EDITED[field as keyof typeof EDITED])

        tick()
        await on(a, () => EDITS[field]!.clear(way.id))
        await converge(b, a)
        expect(account.rows.get(way.id)?.[field] || null).toBeNull()
        for (const device of [a, b]) expect(only(device)[field as keyof LibraryManga], device.name).toBeUndefined()
        await quiet(a, b)
    })

    // A clear made here, then something that costs this device its copy of what the account showed before it synced.
    const unlink = (a: Device) => on(a, () => accountHandlers["account:unlink"]!({ type: "account:unlink" }, ctx))
    const link = (a: Device) =>
        on(a, () => accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx))
    async function relink(a: Device) {
        await unlink(a)
        tick()
        await link(a)
    }
    const FORGETS: Record<string, (a: Device) => Promise<unknown>> = {
        "a restore": a => on(a, () => resetSyncBaseline(async () => ({ undone: [], placed: [] }))),
        "a new link to the same account": relink
    }
    it.each(Object.keys(FORGETS))("a clear made before %s still clears everywhere, and B's rating stays", async how => {
        const [a, b] = await startWith(title("t", { notes: "old", nsfw: true }))
        tick()
        await on(b, () => titles.setRating("t", 5))
        await sync(b)
        tick()
        await on(a, () => setMangaNote("t", undefined))
        tick()
        await on(a, () => titles.setNsfw("t", false))
        await FORGETS[how]!(a)
        await converge(a, b)
        for (const device of [a, b]) {
            expect(only(device), device.name).toMatchObject({ rating: 5 })
            expect([only(device).notes, only(device).nsfw], device.name).toEqual([undefined, undefined])
        }
        await quiet(a, b)
    })

    it("a clear made after a push whose answer was lost still clears everywhere", async () => {
        const way = WAYS["the weeb.ltd button"]!
        const [a, b] = await pair()
        await on(a, adds(way))
        await on(a, () => rateHere(way.id, 4))
        account.loseNextAnswer = true
        tick()
        expect((await on(a, () => runAccountSync())).syncProblem).toBe("failed")
        expect(account.rows.get(way.id)).toMatchObject({ rating: 4 })
        await sync(b)
        await on(a, () => rateHere(way.id, 0))
        await converge(a, b)
        for (const device of [a, b]) expect(only(device).rating, device.name).toBeUndefined()
        await quiet(a, b)
    })

    async function failedSync(device: Device) {
        tick()
        expect((await on(device, () => runAccountSync())).syncProblem).toBe("failed")
    }
    // Pushes never reach the account, or the second page of a pull fails, while `act` runs.
    async function offline(what: "push" | "second page", act: () => Promise<unknown>) {
        const online = fetchMock.getMockImplementation()!
        let pages = 0
        fetchMock.mockImplementation(async (input, init) => {
            const push = init?.method === "POST"
            const page = !push && String(input).includes("/api/sync/v2")
            if (what === "push" ? push : page && ++pages === 2) throw new TypeError("offline")
            return online(input, init)
        })
        try {
            await act()
        } finally {
            fetchMock.mockImplementation(online)
        }
    }
    // The account holds a cleared note as an empty text.
    const everywhere = (field: string, id: string, ...devices: Device[]) => [
        ...devices.map(device => device.manga.find(m => m.id === id)?.[field as keyof LibraryManga]),
        (field === "notes" ? account.rows.get(id)?.[field] || null : account.rows.get(id)?.[field]) ?? undefined
    ]

    it("a rating set on a title whose first push failed survives another device adding the title", async () => {
        const way = WAYS["the weeb.ltd button"]!
        const [a, b] = await pair()
        await on(a, adds(way))
        await on(a, () => rateHere(way.id, 4))
        await offline("push", () => failedSync(a))
        expect(account.rows.size).toBe(0)
        await on(b, adds(way))
        await sync(b)
        await converge(a, b)
        expect(everywhere("rating", way.id, a, b)).toEqual([4, 4, 4])
        await quiet(a, b)
    })

    it("a rating set after a first push whose answer was lost survives B's edit of another field", async () => {
        const way = WAYS["the weeb.ltd button"]!
        const [a, b] = await pair()
        await on(a, adds(way))
        account.loseNextAnswer = true
        await failedSync(a)
        await on(a, () => rateHere(way.id, 4))
        await sync(b)
        tick()
        await on(b, () => setMangaNote(way.id, "from B"))
        await sync(b)
        await converge(a, b)
        expect(everywhere("rating", way.id, a, b)).toEqual([4, 4, 4])
        expect(everywhere("notes", way.id, a, b)).toEqual(["from B", "from B", "from B"])
        await quiet(a, b)
    })

    it.each(["a restore", "signing out and in"])(
        "a rating set on A before %s survives B's later edit of another field",
        async how => {
            const [a, b] = await startWith(title("t"))
            if (how === "signing out and in") await unlink(a)
            await on(a, () => rateHere("t", 4))
            tick()
            await on(b, () => setMangaNote("t", "from B"))
            await sync(b)
            tick()
            if (how === "a restore") await on(a, () => resetSyncBaseline(async () => ({ undone: [], placed: [] })))
            else await link(a)
            await converge(a, b)
            expect(everywhere("rating", "t", a, b)).toEqual([4, 4, 4])
            expect(everywhere("notes", "t", a, b)).toEqual(["from B", "from B", "from B"])
            await quiet(a, b)
        }
    )

    it.each([0, 3])(
        "a rating changed 3 to 4 to %i around a push whose answer was lost ends at the last",
        async last => {
            const [a, b] = await startWith(title("t", last ? { rating: 3 } : {}))
            await on(a, () => rateHere("t", 4))
            account.loseNextAnswer = true
            await failedSync(a)
            expect(account.rows.get("t")).toMatchObject({ rating: 4 })
            await on(a, () => rateHere("t", last))
            await converge(a, b)
            expect(everywhere("rating", "t", a, b)).toEqual(Array(3).fill(last || undefined))
            await quiet(a, b)
        }
    )

    it("a clear made before signing out and in stays when B edited another field after it", async () => {
        const [a, b] = await startWith(title("t", { notes: "old" }))
        tick()
        await on(a, () => setMangaNote("t", undefined))
        await on(b, () => rateHere("t", 5))
        await sync(b)
        await relink(a)
        await converge(a, b)
        expect(everywhere("notes", "t", a, b)).toEqual([undefined, undefined, undefined])
        expect(everywhere("rating", "t", a, b)).toEqual([5, 5, 5])
        await quiet(a, b)
    })

    it("a rating B cleared does not come back from A's unchanged copy after a restore and an edit on A", async () => {
        const [a, b] = await startWith(title("t", { rating: 4 }))
        await on(b, () => rateHere("t", 0))
        await sync(b)
        await on(a, () => resetSyncBaseline(async () => ({ undone: [], placed: [] })))
        await on(a, () => readHere("t", 3))
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([undefined, undefined, undefined])
        await quiet(a, b)
    })

    it.each(["rating", "notes", "categories", "readerTheme", "a clear on B", "a clear on A"])(
        "both changed a value while A was signed out: B's later edit wins (%s)",
        async what => {
            const field = what.startsWith("a clear") ? "rating" : what
            const values: Record<string, [unknown, unknown, unknown]> = {
                rating: [3, 4, 2],
                notes: ["first", "from A", "from B"],
                categories: [["first"], ["from A"], ["from B"]],
                readerTheme: ["auto", "light", "dark"],
                "a clear on B": [3, 4, undefined],
                "a clear on A": [3, undefined, 5]
            }
            const [shared, fromA, fromB] = values[what]!
            const [a, b] = await startWith(title("t", { [field]: shared }))
            await unlink(a)
            await on(a, () => write("t", field, fromA))
            vi.setSystemTime(Date.now() + 30 * 86_400_000)
            await on(b, () => write("t", field, fromB))
            await sync(b)
            tick()
            await link(a)
            await converge(a, b)
            expect(everywhere(field, "t", a, b)).toEqual([fromB, fromB, fromB])
            await quiet(a, b)
        }
    )

    it("both changed a rating while A was signed out: A's later edit wins", async () => {
        const [a, b] = await startWith(title("t", { rating: 3 }))
        await unlink(a)
        await on(b, () => rateHere("t", 2))
        await sync(b)
        await on(a, () => rateHere("t", 4))
        tick()
        await link(a)
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([4, 4, 4])
        await quiet(a, b)
    })

    async function backupHere(): Promise<() => Promise<void>> {
        await createBackup("pre-update")
        const backup = (await db.backups.toArray()).at(-1)!
        return async () => {
            await db.backups.put(structuredClone(backup))
            await dataSyncSettingsHandlers["data:backup:restore"]!(
                { type: "data:backup:restore", id: backup.id! } as never,
                ctx
            )
        }
    }
    async function importHere(file: unknown) {
        await dataSyncSettingsHandlers["data:import"]!(
            { type: "data:import", envelope: structuredClone(file), resolutions: {} } as never,
            ctx
        )
    }
    const RESTORES = [
        "a patch is on the network",
        "a push the account only partly takes is on the network",
        "a push the account refuses is on the network",
        "the second page of a pull is on the network"
    ] as const
    it.each(RESTORES)("a backup restored on A while %s does not bring old values back over B's", async when => {
        const [a, b] = await startWith(title("t", { notes: "old", rating: 2 }), title("u"), title("v"))
        let restore = async () => {}
        await on(a, async () => void (restore = await backupHere()))
        await on(b, () => setMangaNote("t", "new"))
        await on(b, () => rateHere("t", 5))
        await sync(b)
        await sync(a)
        expect(a.manga.find(m => m.id === "t")).toMatchObject({ notes: "new", rating: 5 })
        tick()
        if (when === "the second page of a pull is on the network") {
            for (const id of ["t", "u", "v"]) await on(b, () => titles.setCategories(id, ["from B"]))
            await sync(b)
            const online = fetchMock.getMockImplementation()!
            let pages = 0
            fetchMock.mockImplementation(async (input, init) => {
                const page = init?.method !== "POST" && String(input).includes("/api/sync/v2")
                if (page && ++pages === 2) await restore()
                return online(input, init)
            })
            await sync(a)
            expect(pages).toBeGreaterThan(2)
            fetchMock.mockImplementation(online)
        } else {
            await on(a, () => titles.setCategories("t", ["x"]))
            account.duringNextPush = restore
            const apply = account.apply.bind(account)
            vi.spyOn(account, "apply").mockImplementationOnce(items => {
                const answer = apply(items)
                const server = account.item(account.rows.get("t")!)
                if (when === "a patch is on the network") return answer
                if (when === "a push the account refuses is on the network") {
                    return { ...answer, accepted: [], rejected: [{ clientId: "t", reason: "held", server }] }
                }
                return { ...answer, adjusted: [{ clientId: "t", fields: ["categories"], server }] }
            })
            await sync(a)
        }
        await converge(a, b)
        expect(everywhere("notes", "t", a, b)).toEqual(["new", "new", "new"])
        expect(everywhere("rating", "t", a, b)).toEqual([5, 5, 5])
        await quiet(a, b)
    })

    it("a backup restored on A while the first push of a title is on the network does not undo B's later note", async () => {
        const [a, b] = await pair()
        a.manga = [title("t", { notes: "old" })]
        await on(a, async () => {
            account.duringNextPush = await backupHere()
        })
        tick()
        await on(a, () => setMangaNote("t", "mid"))
        await sync(a)
        await sync(b)
        tick()
        await on(b, () => setMangaNote("t", "new"))
        await sync(b)
        await converge(a, b)
        expect(everywhere("notes", "t", a, b)).toEqual(["new", "new", "new"])
        await quiet(a, b)
    })

    async function staysCleared(field: string, by: string, how: string) {
        const [a, b] = await startWith(title("t", { [field]: EDITED[field as keyof typeof EDITED] }))
        let rewrite = async () => {}
        await on(a, async () => {
            const restore = await backupHere()
            const file = await exportDatabase()
            rewrite = how === "a backup restored" ? restore : () => importHere(file)
        })
        tick()
        await on(by === "A" ? a : b, () => EDITS[field]!.clear("t"))
        await converge(a, b)
        tick()
        await on(a, rewrite)
        await converge(a, b)
        expect(everywhere(field, "t", a, b)).toEqual([undefined, undefined, undefined])
        await quiet(a, b)
    }
    it.each(
        Object.keys(EDITED).flatMap(field => [
            { field, by: "A", how: "a backup restored" },
            { field, by: "B", how: "a backup restored" },
            { field, by: "A", how: "a file imported" },
            { field, by: "B", how: "a file imported" }
        ])
    )("a $field cleared on $by and synced stays cleared after $how on A", ({ field, by, how }) =>
        staysCleared(field, by, how)
    )

    it("a title removed and added again does not get its old note back from a restore", async () => {
        const [a, b] = await startWith(title("t", { notes: "old" }))
        let restore = async () => {}
        await on(a, async () => void (restore = await backupHere()))
        await on(a, () => removeHere("t"))
        await sync(a)
        tick()
        await on(a, async () => void (await db.manga.put(title("t"))))
        await converge(a, b)
        tick()
        await on(a, restore)
        await converge(a, b)
        expect(everywhere("notes", "t", a, b)).toEqual([undefined, undefined, undefined])
        await quiet(a, b)
    })

    it("a re-add whose sync failed does not make a later restore beat what B set since", async () => {
        const [a, b] = await startWith(title("t", { rating: 2 }))
        let restore = async () => {}
        await on(a, async () => void (restore = await backupHere()))
        await on(a, () => removeHere("t"))
        tick()
        await on(a, async () => void (await db.manga.put(title("t", { rating: 1 }))))
        await offline("push", () => failedSync(a))
        tick()
        account.apply([
            { clientId: "t", patch: true, rating: 5, notes: "from B", clientUpdatedAt: Date.now() } as unknown as Item
        ])
        tick()
        await on(a, restore)
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([5, 5, 5])
        expect(everywhere("notes", "t", a, b)).toEqual(["from B", "from B", "from B"])
        await quiet(a, b)
    })

    // One sync with every kind of push in it: a removal before a re-add, edits, a first push, a re-add of a title
    // removed elsewhere and a parked removal.
    async function busy(): Promise<[Device, Device, () => Promise<void>]> {
        const ids = ["both", "edited", "gone", "readded", "removed"]
        const [a, b] = await startWith(...ids.map(id => title(id, { rating: 2, notes: "old" })))
        let restore = async () => {}
        await on(a, async () => void (restore = await backupHere()))
        await on(b, () => rateHere("both", 5))
        await on(b, () => readHere("edited", 9))
        await on(b, () => removeHere("gone"))
        await sync(b)
        await on(a, async () => {
            await rateHere("edited", 4)
            tick()
            await setMangaNote("both", "from A")
            await removeHere("removed")
            await removeHere("readded")
            tick()
            await db.manga.put(title("readded", { rating: 1 }))
            tick()
            await db.manga.put(title("fresh", { rating: 3 }))
            const now = Date.now()
            await db.manga.update("gone", { addedAt: now, placedAt: now, updatedAt: now, rating: 1 })
            tick()
        })
        return [a, b, restore]
    }
    const MOMENTS = Array.from({ length: 10 }, (_, i) => i + 1).flatMap(at =>
        ["before it arrives", "then it is taken", "after it is answered"].flatMap(when =>
            [1, 2].map(times => ({ at, when, times }))
        )
    )
    it.each(MOMENTS)(
        "a backup restored on A at request $at of a sync, $when ($times times), loses no title and none of B's edits",
        async ({ at, when, times }) => {
            const [a, b, restore] = await busy()
            const online = fetchMock.getMockImplementation()!
            let requests = 0
            fetchMock.mockImplementation(async (input, init) => {
                expect(++requests, "requests in one sync").toBeLessThan(80)
                const here = requests === at || (times === 2 && requests === at + 3)
                const aborted = () => {
                    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError")
                }
                if (here && when !== "after it is answered") await restore()
                if (here && when === "before it arrives") aborted()
                const answer = await online(input, init)
                if (here && when === "after it is answered") await restore()
                aborted()
                return answer
            })
            await sync(a)
            fetchMock.mockImplementation(online)
            await converge(a, b)
            await quiet(a, b)
            for (const device of [a, b]) await settled(device)
            for (const device of [a, b]) {
                const ids = device.manga.map(m => m.id)
                expect(ids, device.name).toEqual(expect.arrayContaining(["both", "edited", "readded"]))
            }
            expect(everywhere("rating", "both", a, b)).toEqual([5, 5, 5])
            expect(everywhere("lastReadChapterNumber", "edited", a, b)).toEqual([9, 9, 9])
        }
    )

    // Open: a value set back to what the account last showed looks unedited, so B's change stands.
    it.fails.each(["signed out", "after a restore"])("a rating set on A %s to the value both had stays", async when => {
        const [a, b] = await startWith(title("t", { rating: 3 }))
        let restore = async () => {}
        await on(a, async () => void (restore = await backupHere()))
        if (when === "signed out") await unlink(a)
        await on(b, () => rateHere("t", 5))
        await sync(b)
        tick()
        if (when === "after a restore") await on(a, restore)
        await on(a, () => rateHere("t", 1))
        await on(a, () => rateHere("t", 3))
        tick()
        if (when === "signed out") await link(a)
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([3, 3, 3])
    })

    // Open: A cannot tell a first push that was taken, and then cleared on B, from one that never arrived. It sends
    // the value again, since in the second case dropping it would lose it.
    it.fails("a rating B cleared stays cleared when the answer to A's first push of the title was lost", async () => {
        const [a, b] = await pair()
        a.manga = [title("t", { rating: 4 })]
        account.loseNextAnswer = true
        await failedSync(a)
        await sync(b)
        await on(b, () => rateHere("t", 0))
        await sync(b)
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([undefined, undefined, undefined])
    })

    // Open: the same doubt for a patch. The account shows what A last sent, so A takes it for its own.
    it.fails("a flag A sent offline and took back, then set on B, stays set", async () => {
        const [a, b] = await startWith(title("t"))
        tick()
        await on(a, () => titles.setOnHold("t", true))
        await offline("push", () => failedSync(a))
        tick()
        await on(a, () => titles.setOnHold("t", false))
        tick()
        await on(b, () => titles.setOnHold("t", true))
        await sync(b)
        await converge(a, b)
        expect(everywhere("onHold", "t", a, b)).toEqual([true, true, true])
    })

    // Open, on every release so far: A still holds what it sent, so B's change made on top of it looks older.
    it.fails("a rating B changed after a patch from A whose answer was lost stays B's", async () => {
        const [a, b] = await startWith(title("t", { rating: 3 }))
        await on(a, () => rateHere("t", 4))
        account.loseNextAnswer = true
        await failedSync(a)
        await sync(b)
        await on(b, () => rateHere("t", 2))
        await sync(b)
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([2, 2, 2])
    })

    it.each([1, 2] as const)("nothing the first account showed counts on another account (rules %i)", async rules => {
        account.rules = rules
        const a = newDevice("A")
        a.manga = [title("t", { notes: "first" })]
        await sync(a)
        tick()
        await on(a, () => setMangaNote("t", undefined))
        await unlink(a)
        startNewAccount()
        account.rules = rules
        account.apply([toSyncItem(title("t", { notes: "second", updatedAt: Date.now() - 60_000 })) as unknown as Item])
        const online = fetchMock.getMockImplementation()!
        fetchMock.mockImplementation(async (input, init) =>
            String(input).includes("/api/sync/status")
                ? json({ userId: "u2", name: "Two", image: null, itemCount: 0 })
                : online(input, init)
        )
        await link(a)
        await sync(a)
        expect(everywhere("notes", "t", a)).toEqual(["second", "second"])
    })

    // Invariant 3. A knew the title, removed it and added it again: that starts over, B's values with it.
    it.each(["before the removal synced", "after the removal synced", "after B pulled the removal"])(
        "removed and added again on A %s starts fresh on both",
        async when => {
            const way = WAYS["Discover, plan to read"]!
            const [a, b] = await pair()
            await on(b, adds(way))
            await on(b, () => setEverything(way.id))
            await sync(b)
            await sync(a)
            await on(a, () => removeHere(way.id))
            if (when !== "before the removal synced") await sync(a)
            if (when === "after B pulled the removal") await sync(b)
            await on(a, adds(way))
            await converge(a, b)
            for (const device of [a, b]) {
                expect(only(device), device.name).toMatchObject({ readingStatus: "planning" })
                for (const field of Object.keys(EDITS)) {
                    expect(only(device)[field as keyof LibraryManga], `${device.name} ${field}`).toBeUndefined()
                }
                expect(only(device).lastReadChapterNumber, device.name).toBeUndefined()
            }
            await quiet(a, b)
        }
    )

    // B removed the title for good; A, which never held it, adds it with a rating of its own.
    it("added on A after B removed it keeps A's values and does not bring B's back", async () => {
        const way = WAYS["the weeb.ltd button"]!
        const [a, b] = await pair()
        await on(b, adds(way))
        await on(b, () => setEverything(way.id))
        await sync(b)
        await on(b, () => removeHere(way.id))
        await sync(b)
        await on(a, adds(way))
        await on(a, () => rateHere(way.id, 2))
        await converge(a, b)
        for (const device of [a, b]) {
            expect(only(device), device.name).toMatchObject({ rating: 2 })
            expect(only(device).notes, device.name).toBeUndefined()
        }
        await quiet(a, b)
    })

    // Manual tracking goes with the source: a device that found a site for the title keeps checking it, also when the
    // other one added the title with no site.
    async function staysChecked(finder: "A" | "B") {
        const id = listed.id
        const [a, b] = await pair()
        const best = { sourceId: "demo", sourceMangaId: "d", url: series.mangaUrl }
        const found = async () => {
            tick()
            vi.mocked(resolveSource).mockResolvedValue({
                matched: true,
                confidence: "high",
                best,
                candidates: [best]
            } as never)
            vi.mocked(listChaptersForSource).mockResolvedValue([
                {
                    id: "demo:chapter:7",
                    mangaId: id,
                    sourceId: "demo",
                    title: "Ch 7",
                    url: chapterUrl("d", 7),
                    sortKey: 7
                }
            ] as never)
            await importHandlers["site:open"]!({ type: "site:open", anilistId: 555, title: listed.name }, ctx)
        }
        await on(b, finder === "B" ? found : adds(WAYS["the weeb.ltd button"]!))
        await sync(b)
        await on(a, finder === "A" ? found : adds(WAYS["the weeb.ltd button"]!))
        await converge(a, b)
        const device = finder === "A" ? a : b
        expect(only(device)).toMatchObject({ sourceId: "demo" })
        expect(only(device).manualTracking).toBeUndefined()
    }

    it("a title A found a site for after B added it without one stays checked on A", () => staysChecked("A"))

    it("a title B found a site for before A added it without one stays checked on B", () => staysChecked("B"))

    // B's row reaches the account between A's pull and A's push.
    async function bArrivesDuringAPush(b: Partial<LibraryManga>, rateOnA: boolean) {
        const way = WAYS["the weeb.ltd button"]!
        const [a, other] = await pair()
        const added = Date.now()
        await on(a, adds(way))
        if (rateOnA) await on(a, () => rateHere(way.id, 2))
        account.duringNextPush = async () => {
            account.apply([toSyncItem(title(way.id, { addedAt: added, updatedAt: added, ...b })) as unknown as Item])
        }
        await sync(a)
        await converge(a, other)
        return [only(a).rating, only(other).rating, account.rows.get(way.id)?.["rating"]]
    }

    it("a push refused because B's newer row arrived first keeps the rating set here", async () => {
        expect(await bArrivesDuringAPush({ updatedAt: Date.now() + 10_000 }, true)).toEqual([2, 2, 2])
    })

    // Open: the first push of a title states every field, and the account reads an empty one as a clear. Leaving empty
    // fields out would close it (the account keeps a field a row does not state), but changes the shared full-row
    // payload the site's contract tests pin.
    it.fails("B's rating reaching the account while A's first push of the title is on the way is kept", async () => {
        expect(await bArrivesDuringAPush({ rating: 4 }, false)).toEqual([4, 4, 4])
    })

    // A device's first link. A value set on it wins over an empty one on the account, also one cleared there before;
    // between two values the newer row wins.
    describe.each(["A links first", "B links first"])("values set before the first link (%s)", order => {
        const way = WAYS["the weeb.ltd button"]!
        const linkInTurn = (a: Device, b: Device) => (order === "A links first" ? converge(a, b) : converge(b, a))

        it.each(Object.keys(EDITS))("a %s set on one device survives the other's row without one", async field => {
            const [a, b] = [newDevice("A"), newDevice("B")]
            await on(a, adds(way))
            tick()
            await on(a, () => EDITS[field]!.set(way.id))
            await on(b, adds(way))
            await linkInTurn(a, b)
            const value = EDITED[field as keyof typeof EDITED]
            expect(everywhere(field, way.id, a, b)).toEqual([value, value, value])
            await quiet(a, b)
        })

        it("the newer row wins between two values", async () => {
            const [a, b] = [newDevice("A"), newDevice("B")]
            await on(a, adds(way))
            await on(a, () => rateHere(way.id, 4))
            await on(b, adds(way))
            await on(b, () => rateHere(way.id, 2))
            await linkInTurn(a, b)
            expect(everywhere("rating", way.id, a, b)).toEqual([2, 2, 2])
            await quiet(a, b)
        })

        it("a whole library keeps what each device set", async () => {
            account.pageSize = 3
            const [a, b] = [newDevice("A"), newDevice("B")]
            const ids = Array.from({ length: 8 }, (_, i) => `t${i}`)
            for (const device of [a, b]) {
                tick()
                device.manga = ids.map(id => title(id))
            }
            for (const [i, id] of ids.entries()) {
                await on(i % 2 ? a : b, () => rateHere(id, (i % 5) + 1))
                tick()
                await on(i % 2 ? b : a, () => setMangaNote(id, `note ${i}`))
            }
            await linkInTurn(a, b)
            for (const [i, id] of ids.entries()) {
                expect(everywhere("rating", id, a, b), id).toEqual(Array(3).fill((i % 5) + 1))
                expect(everywhere("notes", id, a, b), id).toEqual(Array(3).fill(`note ${i}`))
            }
            await quiet(a, b)
        })
    })

    it("a value set before the first link wins over one the account had already cleared", async () => {
        const [a, b] = [newDevice("A"), newDevice("B")]
        b.manga = [title("t", { rating: 3 }), title("u")]
        await sync(b)
        await on(a, async () => db.manga.put(title("t")))
        await on(a, () => rateHere("t", 4))
        await on(b, () => rateHere("t", 0))
        await sync(b)
        expect(account.rows.get("t")).toMatchObject({ rating: null })
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([4, 4, 4])
        await quiet(a, b)
    })

    // Open: the same as a first link from where A stands. It never saw the title, the value comes from the file, and
    // the account only shows an empty field, so the value set on the device wins here too.
    it.fails("a value cleared on B does not come back from a library file imported on A", async () => {
        const [a, b] = await pair()
        b.manga = [title("t")]
        await on(b, () => rateHere("t", 4))
        await sync(b)
        const file = await on(b, () => exportDatabase())
        await on(b, () => rateHere("t", 0))
        await sync(b)
        await on(a, async () => {
            await importDatabase(structuredClone(file))
            await resetSyncBaseline(async () => ({ undone: [], placed: [] }))
        })
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([undefined, undefined, undefined])
    })

    // Every field is edited by one of three devices only, so its last edit is what all of them must end with, however
    // their syncs fall and fail; then they go quiet.
    const CONDITIONS = [
        "nothing else",
        "edits during a push",
        "failed pulls",
        "lost answers",
        "offline pushes",
        "new links",
        "a first link"
    ] as const
    const VALUES: Record<string, readonly unknown[]> = {
        ...Object.fromEntries(Object.entries(EDITED).map(([field, value]) => [field, [value]])),
        rating: [2, 5],
        notes: ["one", "two"],
        categories: [["a"], ["b", "c"]],
        pageWidthPct: [70, 80],
        readerTheme: ["dark", "light"],
        readingStatus: ["paused", "dropped"]
    }
    const write = (id: string, field: string, value: unknown): Promise<unknown> => {
        tick()
        if (field === "readingStatus") return titles.setReadingStatus(id, value as never)
        if (value === undefined) return EDITS[field]!.clear(id)
        if (field === "rating") return titles.setRating(id, value as number)
        if (field === "notes") return setMangaNote(id, value as string)
        if (field === "categories") return titles.setCategories(id, value as string[])
        if (field === "nsfw" || field === "onHold") return EDITS[field]!.set(id)
        return titles.setReadingPrefs(id, { [field]: value })
    }
    it.each([...cases(CONDITIONS), ...cases(CONDITIONS).map(run => ({ ...run, seed: run.seed + 8 }))])(
        "each field ends at its last edit, with $timing (seed $seed)",
        async run => {
            const random = rng(run.seed * 7919 + CONDITIONS.indexOf(run.timing))
            const pick = <T>(from: readonly T[]) => from[Math.floor(random() * from.length)]!
            const ids = ["t0", "t1", "t2"]
            account.pageSize = 1 + Math.floor(random() * 2)
            const devices = ["A", "B", "C"].map(newDevice)
            const trySync = (device: Device) => {
                tick()
                return on(device, () => runAccountSync())
            }
            if (run.timing !== "a first link") for (const device of devices) await trySync(device)
            // Few fields, so the same one is often edited again before its last edit has arrived.
            const fields = shuffle(Object.keys(VALUES), random).slice(0, 4)
            const owner = new Map(fields.map(field => [field, pick(devices)]))
            const last = new Map(ids.map(id => [id, {} as Record<string, unknown>]))
            const nextEdit = (device: Device) => {
                const mine = [...owner].flatMap(([field, by]) => (by === device ? [field] : []))
                if (mine.length === 0 || device.manga.length === 0) return undefined
                const id = pick(device.manga).id
                const field = pick(mine)
                const value = random() < 0.35 ? undefined : pick(VALUES[field]!)
                return async () => {
                    await write(id, field, value)
                    last.get(id)![field] = value
                }
            }
            const nextAdd = (device: Device) => {
                const missing = ids.filter(id => !device.manga.some(manga => manga.id === id))
                if (missing.length === 0) return undefined
                const id = pick(missing)
                return async () => {
                    tick()
                    await db.manga.put(title(id))
                }
            }
            const disturb = async (device: Device) => {
                if (run.timing === "failed pulls") return offline("second page", () => trySync(device))
                if (run.timing === "offline pushes") return offline("push", () => trySync(device))
                if (run.timing === "new links") return relink(device)
                if (run.timing === "lost answers") account.loseNextAnswer = true
                if (run.timing === "edits during a push") account.duringNextPush = nextEdit(device)
                await trySync(device)
                account.loseNextAnswer = false
                account.duringNextPush = undefined
            }
            // Short runs too: a later edit would hide what an early loss did.
            for (let steps = 8 + Math.floor(random() * 24); steps > 0; steps--) {
                const device = pick(devices)
                const roll = random()
                const change =
                    roll < 0.15 ? nextAdd(device) : roll < 0.55 ? (nextEdit(device) ?? nextAdd(device)) : undefined
                if (change) await on(device, change)
                else if (roll < 0.75) await trySync(device)
                else await disturb(device)
            }
            for (let round = 0; round < 3; round++) for (const device of devices) await sync(device)
            const sent = account.answers.length
            for (const device of devices) {
                await sync(device)
                await settled(device)
                for (const manga of device.manga) {
                    const ended = Object.keys(last.get(manga.id)!).map(field => [
                        field,
                        manga[field as keyof LibraryManga]
                    ])
                    expect(Object.fromEntries(ended), `${device.name} ${manga.id}`).toEqual(last.get(manga.id))
                }
                expect(device.manga).toHaveLength(account.rows.size)
            }
            expect(account.answers.length, "pushes after the devices settled").toBe(sent)
        }
    )

    // Each device adds the title and makes three edits the other never makes, with syncs at random points between.
    // Whatever the order, all six survive on the account and on both devices.
    const SHUFFLES = Array.from({ length: 24 }, (_, i) => i + 1)
    it.each(SHUFFLES)("edits to different fields all survive, in any order (seed %i)", async seed => {
        const random = rng(seed)
        const ways = Object.values(WAYS)
        const first = ways[Math.floor(random() * ways.length)]!
        const sameTitle = ways.filter(way => way.id === first.id)
        const second = sameTitle[Math.floor(random() * sameTitle.length)]!
        const [a, b] = await pair()
        const fields = shuffle(Object.keys(EDITS), random)
        const plan = (device: Device, way: Way, mine: string[]) => [
            { device, act: adds(way) },
            ...mine.map(field => ({ device, act: () => (tick(), EDITS[field]!.set(way.id)) }))
        ]
        const queues = [plan(a, first, fields.slice(0, 3)), plan(b, second, fields.slice(3, 6))]
        while (queues.some(queue => queue.length > 0)) {
            const queue = queues[Math.floor(random() * 2)]!
            const step = queue.shift()
            if (step) {
                // A title already pulled is not added a second time.
                if (step.device.manga.length === 0 || queue.length < 3) await on(step.device, step.act as never)
                tick()
            }
            if (random() < 0.35) await sync(random() < 0.5 ? a : b)
        }
        for (const device of shuffle([a, b], random)) await sync(device)
        await converge(a, b)

        const expected = Object.fromEntries(
            fields.slice(0, 6).map(field => [field, EDITED[field as keyof typeof EDITED]])
        )
        expect(account.rows.get(first.id)).toMatchObject(expected)
        for (const device of [a, b]) expect(only(device), device.name).toMatchObject(expected)
        await quiet(a, b)
    })

    // A page shows the tags it read a while ago and sends only the change, so what a sync brought since stays.
    it.each(SHUFFLES)(
        "tags added and taken away on pages read earlier all count, in any order (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(title("t", { categories: ["old"] }))
            const tags = ["old"]
            for (let n = 0; n < 8; n++) {
                const [device, other] = random() < 0.5 ? [a, b] : [b, a]
                await sync(device)
                const gone = random() < 0.3 ? tags[Math.floor(random() * tags.length)] : undefined
                if (gone) tags.splice(tags.indexOf(gone), 1)
                else tags.push(`tag ${n}`)
                tick()
                await on(device, () =>
                    libraryHandlers["library:categories"]!(
                        {
                            type: "library:categories",
                            mangaId: "t",
                            ...(gone ? { remove: [gone] } : { add: [`tag ${n}`] })
                        },
                        ctx
                    )
                )
                await sync(device)
                if (random() < 0.4) await sync(other)
            }
            await converge(a, b)
            const expected = tags.length > 0 ? tags : undefined
            expect(everywhere("categories", "t", a, b)).toEqual([expected, expected, expected])
            await quiet(a, b)
        }
    )
})
