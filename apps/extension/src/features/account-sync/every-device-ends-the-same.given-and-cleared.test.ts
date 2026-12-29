import { describe } from "vitest"
import {
    type Act,
    type Device,
    type Ending,
    HOUR,
    account,
    everywhere,
    fetchMock,
    hold,
    importFile,
    loseNextPush,
    merge,
    newDevice,
    note,
    on,
    play,
    rate,
    sync,
    syncTimes,
    tag,
    tick,
    title
} from "../../test-support/devices-in-any-order"

const { exportDatabase } = await import("../../core/repositories/backups")
const { setMangaNote } = await import("../../core/repositories/library")
const { runAccountSync } = await import("./account-handlers")

// One device gives a value and another one clears it, and nothing tells which of the two came last.

const ORDERS = { orders: [1, 2, 3, 4] }
const both = (name: string, act: Act, open?: string) => {
    for (const rules of [1, 2] as const)
        play(`rules ${rules}: ${name}`, act, rules, open ? { ...ORDERS, open } : ORDERS)
}
const VALUES = { rating: 5, notes: "mine", categories: ["own"], onHold: true }
const EMPTY = { rating: null, notes: null, categories: null, onHold: null }
const fileOf = (...args: Parameters<typeof title>) =>
    on(newDevice("made", title(...args)), async () => structuredClone(await exportDatabase()))
const clear = async (device: Device) => {
    await rate(device, "t", 0)
    await on(device, () => (tick(), setMangaNote("t", undefined)))
    await tag(device, "t")
    await hold(device, "t", false)
}
const plain = (value: unknown) => JSON.stringify(value || null)
async function endsWith(wanted: Record<string, unknown>, ...devices: Device[]): Promise<Ending> {
    await syncTimes(3, ...devices)
    const { seq } = account
    await syncTimes(1, ...devices)
    const isQuiet = account.seq === seq
    const held = Object.fromEntries(Object.keys(wanted).map(field => [field, everywhere("t", field, ...devices)]))
    const isRight = Object.entries(wanted).every(([field, value]) =>
        held[field]!.every(one => plain(one) === plain(value))
    )
    return { right: isRight && isQuiet, ended: { ...held, isQuiet } }
}
async function syncWithoutAnswer(device: Device) {
    loseNextPush(true)
    await on(device, () => (tick(), runAccountSync()))
    loseNextPush(false)
}
async function syncThatNeverArrives(device: Device) {
    const whole = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) =>
        init?.method === "POST" ? new Response("{}", { status: 504 }) : whole(input, init)
    )
    await on(device, () => (tick(), runAccountSync()))
    fetchMock.mockImplementation(whole)
}

describe("WEEB-293: values sent without an answer, which another device cleared", { timeout: 600_000 }, () => {
    const RETURNS = "WEEB-293: what B cleared comes back, nothing is lost"
    both(
        "A sent them, B got them and cleared them",
        async () => {
            const [a, b] = [newDevice("A", title("t", VALUES)), newDevice("B")]
            await syncWithoutAnswer(a)
            await sync(b)
            await clear(b)
            await sync(b)
            return endsWith(EMPTY, a, b)
        },
        RETURNS
    )
    both(
        "B cleared its own before its first sync, and the account has them from A",
        async () => {
            const [a, b] = [newDevice("A", title("t", VALUES)), newDevice("B", title("t", VALUES))]
            await sync(a)
            await clear(b)
            return endsWith(EMPTY, a, b)
        },
        RETURNS
    )
    // To A this looks the same as the first case. Whoever lets the clear win there loses the values of A here.
    both("the push of A never arrived, and B cleared values of its own", async () => {
        const [a, b] = [newDevice("A", title("t")), newDevice("B")]
        await syncTimes(1, a, b)
        await importFile(a, await fileOf("t", { ...VALUES, updatedAt: Date.now() }))
        await syncThatNeverArrives(a)
        await rate(b, "t", 1)
        await note(b, "t", "from B")
        await tag(b, "t", "B")
        await hold(b, "t", true)
        await sync(b)
        await clear(b)
        await sync(b)
        return endsWith(VALUES, a, b)
    })
})

describe("WEEB-297: a value given after another device cleared it", { timeout: 600_000 }, () => {
    const joined = "WEEB-297: the joined value has the time of the older one, so the clear takes both"
    const again = "WEEB-297: the value keeps the time it had before, so the clear takes it"
    const dated = (name: string, act: Act, open: string) => play(name, act, 2, { ...ORDERS, open })
    for (const [field, value] of [
        ["notes", "mine"],
        ["categories", ["own"]]
    ] as const) {
        dated(
            `${field} that the first sync of A joined with those of B, which B had cleared unsent`,
            async () => {
                const b = newDevice("B", title("t"))
                await sync(b)
                await note(b, "t", "from B")
                await tag(b, "t", "B")
                await sync(b)
                tick(HOUR)
                await clear(b)
                tick(HOUR)
                const given = { notes: "mine", categories: ["own"], updatedAt: Date.now() }
                const a = newDevice("A", title("t", given))
                await sync(a)
                await sync(b)
                return endsWith({ [field]: value }, a, b)
            },
            joined
        )
    }
    for (const way of ["import", "merge"]) {
        dated(
            `the same rating from a newer file (${way})`,
            async () => {
                const [a, b] = [newDevice("A", title("t")), newDevice("B")]
                await rate(a, "t", 5)
                await syncTimes(1, a, b)
                tick(HOUR)
                await rate(b, "t", 0)
                await sync(b)
                tick(HOUR)
                const id = way === "import" ? "t" : "u"
                await importFile(a, await fileOf(id, { rating: 5, updatedAt: Date.now() }))
                if (way === "merge") await merge(a, "t", "u")
                return endsWith({ rating: 5 }, a, b)
            },
            again
        )
    }
    dated(
        "the same rating from a newer file, on a device that never synced",
        async () => {
            const [a, b] = [newDevice("A", title("t")), newDevice("B", title("t"))]
            await rate(a, "t", 5)
            await rate(b, "t", 5)
            tick(HOUR)
            await rate(b, "t", 0)
            await sync(b)
            tick(HOUR)
            await importFile(a, await fileOf("t", { rating: 5, updatedAt: Date.now() }))
            return endsWith({ rating: 5 }, a, b)
        },
        again
    )
})
