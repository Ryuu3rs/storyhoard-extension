import { describe } from "vitest"
import {
    type Device,
    account,
    titlesOf,
    on,
    anHourLater,
    sync,
    syncBreaksAfter,
    sharing,
    title,
    DETECTED,
    HARBOR,
    HARBOR_DETECTED,
    harbor,
    withSiteAdded,
    rate,
    note,
    tag,
    hold,
    remove,
    openHarbor,
    addSite,
    everywhere,
    titlesEverywhere,
    all,
    shuffled,
    scenario,
    ends
} from "../../test-support/devices-in-any-order"

const { setChapterNumbers } = await import("../../core/repositories/titles")
const { toSyncItem } = await import("./account")
const { runAccountSync } = await import("./account-handlers")

describe("a detected title moves under its site", () => {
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

    scenario(
        "removed on B after the move on A, it goes",
        async random =>
            ends(titlesEverywhere(...(await movedOnA(random, b => remove(b, HARBOR_DETECTED), "after"))), []),
        { open: "WEEB-143" }
    )
})
