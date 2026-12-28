import { describe } from "vitest"
import {
    type Device,
    account,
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
    addSite,
    fileWith,
    importFile,
    goBack,
    everywhere,
    titlesEverywhere,
    all,
    shuffled,
    scenario,
    noteLimit,
    ends
} from "../../test-support/devices-in-any-order"

const { createBackup } = await import("../../core/repositories/backups")
const { libraryHandlers } = await import("../library/handlers")

describe("a detected title moves under its site", () => {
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
})
