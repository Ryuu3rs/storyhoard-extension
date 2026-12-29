import { describe } from "vitest"
import {
    type Act,
    type Device,
    type Ending,
    DAY,
    HOUR,
    account,
    everywhere,
    goBack,
    importFile,
    loseNextPush,
    newDevice,
    on,
    play,
    shuffled,
    sync,
    syncTimes,
    tag,
    tick,
    title
} from "../../test-support/devices-in-any-order"

const { createBackup, exportDatabase } = await import("../../core/repositories/backups")
const { runAccountSync } = await import("./account-handlers")

// Tags one device never sent are the reader's too: when its library is lost and restored, or a file brings them, they
// are joined with those another device put on meanwhile. The price: a tag the reader took off, which version 0.35.3 keeps
// off, comes back beside a new one when a file, a restore point or a push without an answer still had it. Nothing tells
// it from a tag that was never sent, and losing one is worse. But where the account has only some of them, the others
// count as taken off, as in 0.35.3.

const ORDERS = { orders: [1, 2, 3, 4, 5, 6] }
const pointOf = (device: Device) => on(device, async () => (tick(), void (await createBackup("auto"))))
const fileOf = (device: Device) => on(device, async () => (tick(), structuredClone(await exportDatabase())))
const loseLibrary = async (device: Device) => {
    device.stores["manga"] = []
    await goBack(device, "auto")
}
const inAnyOrder = async (random: () => number, ...devices: Device[]) => {
    for (const device of shuffled([...devices, ...devices], random)) await sync(device)
}
async function syncWithoutAnswer(device: Device) {
    loseNextPush(true)
    await on(device, () => (tick(), runAccountSync()))
    loseNextPush(false)
}
async function endsWith(tags: readonly string[], ...devices: Device[]): Promise<Ending> {
    await syncTimes(3, ...devices)
    const { seq } = account
    await syncTimes(1, ...devices)
    const held = everywhere("t", "categories", ...devices).map(all => [...((all as string[] | null) ?? [])].sort())
    const isQuiet = account.seq === seq
    const wanted = JSON.stringify([...tags].sort())
    return { right: isQuiet && held.every(all => JSON.stringify(all) === wanted), ended: { held, isQuiet } }
}
// `open`: what happens instead, by the rules of the account.
const both = (name: string, act: Act, open: { 1?: string; 2?: string } = {}) => {
    for (const rules of [1, 2] as const) {
        const orders = open[rules] ? { ...ORDERS, open: open[rules] } : ORDERS
        play(`rules ${rules}: ${name}`, act, rules, orders)
    }
}

// How A got its own tag, and whether the account showed A the title before that.
const GIVEN: Record<string, (a: Device) => unknown> = {
    "without a time": a => void (a.stores["manga"] = [title("t", { categories: ["own"], updatedAt: Date.now() })]),
    "with a time": a => tag(a, "t", "own")
}
const third = (seed: number) => (seed % 2 ? [newDevice("C")] : [])

describe("a tag of A's own that was never sent, and another one from B", { timeout: 600_000 }, () => {
    for (const [how, give] of Object.entries(GIVEN)) {
        both(`given ${how}, the library lost and restored`, async (random, seed) => {
            const [a, b] = [newDevice("A", title("t")), newDevice("B", title("t"))] as const
            const more = third(seed)
            await give(a)
            await pointOf(a)
            await sync(b)
            tick(HOUR)
            await tag(b, "t", "new")
            await sync(b)
            await loseLibrary(a)
            await inAnyOrder(random, a, b, ...more)
            return endsWith(["own", "new"], a, b, ...more)
        })
        both(`given ${how}, by a file on a new device`, async (random, seed) => {
            const made = newDevice("made", title("t"))
            await give(made)
            const file = await fileOf(made)
            const [a, b, more] = [newDevice("A"), newDevice("B", title("t")), third(seed)] as const
            await sync(b)
            tick(HOUR)
            await tag(b, "t", "new")
            await sync(b)
            await importFile(a, file)
            await inAnyOrder(random, a, b, ...more)
            return endsWith(["own", "new"], a, b, ...more)
        })
        both(`given ${how}, by a file on a device that had the title`, async (random, seed) => {
            const made = newDevice("made", title("t"))
            await give(made)
            const file = await fileOf(made)
            const [a, b, more] = [newDevice("A"), newDevice("B", title("t")), third(seed)] as const
            await syncTimes(1, b, a)
            tick(HOUR)
            await tag(b, "t", "new")
            await sync(b)
            if (seed % 3 === 0) await sync(a)
            await importFile(a, file)
            await inAnyOrder(random, a, b, ...more)
            return endsWith(["own", "new"], a, b, ...more)
        })
    }
    both("the account had shown A the title before", async (random, seed) => {
        const [a, b, more] = [newDevice("A", title("t")), newDevice("B"), third(seed)] as const
        await syncTimes(1, a, b, ...more)
        await tag(a, "t", "own")
        await pointOf(a)
        tick(HOUR)
        await tag(b, "t", "new")
        await sync(b)
        await loseLibrary(a)
        await inAnyOrder(random, a, b, ...more)
        return endsWith(["own", "new"], a, b, ...more)
    })
    both("the title came from a file before, and A put the tag on since", async (random, seed) => {
        const file = await fileOf(newDevice("made", title("t", { notes: "from the file" })))
        const [a, b, more] = [newDevice("A"), newDevice("B"), third(seed)] as const
        await importFile(a, file)
        await syncTimes(1, a, b, ...more)
        await tag(a, "t", "own")
        tick(HOUR)
        await tag(b, "t", "new")
        await sync(b)
        await inAnyOrder(random, a, b, ...more)
        return endsWith(["own", "new"], a, b, ...more)
    })
    for (const [how, give] of Object.entries(GIVEN)) {
        both(`given ${how}, and the first push did not get through`, async (random, seed) => {
            const [a, b, more] = [newDevice("A", title("t")), newDevice("B", title("t")), third(seed)] as const
            await give(a)
            // The pull gets its answer. The push after it gets none, and the account never has it.
            account.duringNextPush = () => Promise.reject(new TypeError("no connection"))
            await on(a, () => (tick(), runAccountSync()))
            tick(HOUR)
            await tag(b, "t", "new")
            await sync(b)
            await inAnyOrder(random, a, b, ...more)
            return endsWith(["own", "new"], a, b, ...more)
        })
    }
    both("A imported a file of other titles in between", async (random, seed) => {
        const file = await fileOf(newDevice("made", title("u")))
        const [a, b, more] = [newDevice("A", title("t")), newDevice("B"), third(seed)] as const
        await syncTimes(1, a, b, ...more)
        await tag(a, "t", "own")
        await importFile(a, file)
        tick(HOUR)
        await tag(b, "t", "new")
        await sync(b)
        await inAnyOrder(random, a, b, ...more)
        return endsWith(["own", "new"], a, b, ...more)
    })
})

const ONLY_SOME = "as in 0.35.3: the account has only some of the tags of the file, so the others count as taken off"
const RETURNS_THERE_TOO = "the old tag comes back beside the new one; 0.35.3 keeps only the old one"
const RETURNS = "unlike 0.35.3, which keeps it off: the old tag comes back beside the new one"

describe("a tag that was taken off, or looks like it", { timeout: 600_000 }, () => {
    both("B took one of the tags off that A had sent, and A restores them", async (random, seed) => {
        const [a, b, more] = [newDevice("A", title("t")), newDevice("B"), third(seed)] as const
        await tag(a, "t", "one", "two")
        await syncTimes(1, a, b, ...more)
        await pointOf(a)
        tick(HOUR)
        await tag(b, "t", "two", "new")
        await sync(b)
        if (seed % 3 === 0) await sync(a)
        await loseLibrary(a)
        await inAnyOrder(random, a, b, ...more)
        return endsWith(["two", "new"], a, b, ...more)
    })
    both("B took one off that a file made on B gives A", async (random, seed) => {
        const [a, b, more] = [newDevice("A"), newDevice("B", title("t")), third(seed)] as const
        await tag(b, "t", "one", "two")
        await sync(b)
        const file = await fileOf(b)
        tick(DAY)
        await tag(b, "t", "two")
        await sync(b)
        await importFile(a, file)
        await inAnyOrder(random, a, b, ...more)
        return endsWith(["two"], a, b, ...more)
    })
    for (const [what, left] of [
        ["took it off", []],
        ["replaced it", ["now"]]
    ] as const) {
        both(`A sent a tag without an answer and then ${what}`, async (random, seed) => {
            const [a, b, more] = [newDevice("A", title("t")), newDevice("B", title("t")), third(seed)] as const
            await sync(b)
            await tag(a, "t", "sent")
            await syncWithoutAnswer(a)
            await tag(a, "t", ...left)
            await inAnyOrder(random, a, b, ...more)
            return endsWith(left, a, b, ...more)
        })
    }
    both(
        "A replaced the tag it had sent without an answer, and B put another one beside that",
        async (random, seed) => {
            const [a, b, more] = [newDevice("A", title("t")), newDevice("B"), third(seed)] as const
            await syncTimes(1, a, b, ...more)
            await tag(a, "t", "sent")
            await syncWithoutAnswer(a)
            await sync(b)
            tick(HOUR)
            await tag(b, "t", "sent", "new")
            await sync(b)
            await tag(a, "t", "now")
            await inAnyOrder(random, a, b, ...more)
            return endsWith(["new", "now"], a, b, ...more)
        }
    )
    both("A replaced its tag, sent that, and restores the point from before", async (random, seed) => {
        const [a, b, more] = [newDevice("A", title("t")), newDevice("B"), third(seed)] as const
        await tag(a, "t", "old")
        if (seed % 2) await sync(a)
        await pointOf(a)
        tick(HOUR)
        await tag(a, "t", "now")
        await syncTimes(1, a, b, ...more)
        await loseLibrary(a)
        await inAnyOrder(random, a, b, ...more)
        return endsWith(["now"], a, b, ...more)
    })
    both(
        "A took its tag off, sent that, and restores the point from before",
        async (random, seed) => {
            const [a, b, more] = [newDevice("A", title("t")), newDevice("B"), third(seed)] as const
            await tag(a, "t", "old")
            await syncTimes(1, a, b)
            await pointOf(a)
            tick(HOUR)
            await tag(a, "t")
            await syncTimes(1, a, b)
            await loseLibrary(a)
            if (seed % 3) await tag(b, "t", "new")
            await inAnyOrder(random, a, b, ...more)
            return endsWith(seed % 3 ? ["new"] : [], a, b, ...more)
        },
        { 1: RETURNS, 2: RETURNS }
    )
    both(
        "B replaced a tag that a file made before still has, and A imports the file",
        async (random, seed) => {
            const [a, b, more] = [newDevice("A"), newDevice("B", title("t")), third(seed)] as const
            await tag(b, "t", "old")
            await sync(b)
            const file = await fileOf(b)
            tick(HOUR)
            await tag(b, "t", "new")
            await sync(b)
            await importFile(a, file)
            await inAnyOrder(random, a, b, ...more)
            return endsWith(["new"], a, b, ...more)
        },
        { 1: RETURNS, 2: RETURNS }
    )
    both(
        "B replaced a tag that A had sent without an answer",
        async (random, seed) => {
            const [a, b, more] = [newDevice("A", title("t")), newDevice("B"), third(seed)] as const
            await syncTimes(1, a, b, ...more)
            await tag(a, "t", "sent")
            await syncWithoutAnswer(a)
            await sync(b)
            tick(HOUR)
            await tag(b, "t", "new")
            await sync(b)
            await inAnyOrder(random, a, b, ...more)
            return endsWith(["new"], a, b, ...more)
        },
        { 1: RETURNS_THERE_TOO, 2: RETURNS }
    )
    both(
        "a file has a tag of B's and one that was never sent",
        async (random, seed) => {
            const [a, b, more] = [newDevice("A"), newDevice("B", title("t")), third(seed)] as const
            await tag(b, "t", "shared")
            await sync(b)
            await importFile(a, await fileOf(newDevice("made", title("t", { categories: ["shared", "own"] }))))
            await inAnyOrder(random, a, b, ...more)
            return endsWith(["shared", "own"], a, b, ...more)
        },
        { 2: ONLY_SOME }
    )
})
