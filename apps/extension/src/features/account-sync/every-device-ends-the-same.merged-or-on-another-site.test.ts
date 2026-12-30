import { describe, expect, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import {
    type Device,
    type Row,
    account,
    newDevice,
    titlesOf,
    on,
    tick,
    sync,
    syncTimes,
    sharing,
    title,
    SITE,
    DETECTED,
    HARBOR,
    HARBOR_DETECTED,
    harbor,
    withSiteAdded,
    send,
    rate,
    note,
    merge,
    remove,
    readTo,
    openHarbor,
    addSite,
    RELINKED,
    relink,
    pickSite,
    checkFindsChapter,
    CATALOG,
    catalogTitle,
    onSite,
    everywhere,
    titlesEverywhere,
    shuffled,
    loseNextPush,
    scenario,
    ends,
    all
} from "../../test-support/devices-in-any-order"

const { db } = await import("../../core/db/database")
const { toSyncItem } = await import("./account")
const { runAccountSync } = await import("./account-handlers")
const { answerRequest } = await import("../../background/dispatch")
const { libraryHandlers } = await import("../library/handlers")
const { findSource } = await import("../sources/sources")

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

    // The account said until 2026-12-28 that one title was removed and another added, not that they are the same one.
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
                    loseNextPush(true)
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
