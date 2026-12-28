import { describe } from "vitest"
import {
    HOUR,
    SKEWS,
    type Device,
    account,
    newDevice,
    titlesOf,
    on,
    tick,
    anHourLater,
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
    tag,
    clearLibrary,
    merge,
    remove,
    readTo,
    openHarbor,
    addSite,
    RELINKED,
    relink,
    checkFindsChapter,
    fileWith,
    importFile,
    goBack,
    everywhere,
    titlesEverywhere,
    all,
    shuffled,
    loseNextPush,
    scenario,
    ends
} from "../../test-support/devices-in-any-order"

const { db } = await import("../../core/db/database")
const { createBackup, exportDatabase } = await import("../../core/repositories/backups")
const { titleSourcesHandlers } = await import("../titles/handlers")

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
        loseNextPush(true)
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
