import { describe } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import {
    fetchMock,
    type Device,
    account,
    titlesOf,
    on,
    tick,
    later,
    sync,
    syncTimes,
    sharing,
    title,
    rate,
    note,
    tag,
    hold,
    setStatus,
    clearLibrary,
    merge,
    remove,
    readTo,
    everywhere,
    titlesEverywhere,
    all,
    shuffled,
    loseNextPush,
    MANY,
    type Ending,
    type Act,
    play,
    ends
} from "../../test-support/devices-in-any-order"

const { db } = await import("../../core/db/database")
const { setMangaNote } = await import("../../core/repositories/library")
const { runAccountSync } = await import("./account-handlers")

// Seconds lie between the acts, and every device's clock is right or half a minute off: times the account takes although
// they have not come yet. What a device heard of came before what the reader does there, whatever the clocks say.
describe("devices with clocks up to half a minute apart", () => {
    const OFF = [0, 30_000, -30_000]
    const pushes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").length

    async function apart(random: () => number, ...titles: LibraryManga[]) {
        const devices = (await sharing(["A", "B", "C"], ...titles)) as [Device, Device, Device]
        const some = (of: readonly number[]) => of[Math.floor(random() * of.length)]!
        const clocks = new Map(devices.map(device => [device, some(OFF)]))
        const at = (device: Device, act: () => Promise<unknown>) => later(1000, clocks.get(device)!, act)
        const syncs = async (device: Device) => {
            loseNextPush(random() < 0.3)
            await at(device, () => on(device, runAccountSync))
            loseNextPush(false)
        }
        // Everyone hears of everything while the times are still ahead, and then nobody has anything to write.
        const settles = async (): Promise<boolean> => {
            for (let i = 0; i < 3; i++) for (const device of shuffled(devices, random)) await syncs(device)
            for (const device of [...devices, ...devices]) await at(device, () => sync(device))
            const before = [account.seq, pushes()]
            for (const device of [...devices, ...devices]) await at(device, () => sync(device))
            return JSON.stringify([account.seq, pushes()]) === JSON.stringify(before)
        }
        return { devices, clocks: [...clocks.values()], at, syncs, settles }
    }

    type Do = (device: Device) => Promise<unknown>
    const removes: Do = device => remove(device, "x")
    const adds: Do = device => on(device, () => (tick(), db.manga.put(title("x", { rating: 1 }))))
    const joins: Do = device => merge(device, "x", "l")
    const gone = (...devices: Device[]) => ends(titlesEverywhere(...devices), ["l"])
    const field =
        (name: string, wanted: unknown) =>
        (...devices: Device[]) =>
            ends(
                everywhere("x", name, ...devices).map(value => value || null),
                wanted
            )
    const heard: Record<string, [first: Do, second: Do, ending: (...devices: Device[]) => Ending]> = {
        "rated, then removed": [device => rate(device, "x", 5), removes, gone],
        "read, then removed": [device => readTo(device, "x", 9), removes, gone],
        "read, then the library cleared": [
            device => readTo(device, "x", 9),
            clearLibrary,
            (...devices) => ends(titlesEverywhere(...devices), [])
        ],
        "removed, then added again": [removes, adds, field("rating", 1)],
        "rated, then rated lower": [device => rate(device, "x", 5), device => rate(device, "x", 2), field("rating", 2)],
        "noted, then the note cleared": [
            device => note(device, "x", "a"),
            device => on(device, () => (tick(), setMangaNote("x", undefined))),
            field("notes", null)
        ],
        "removed and added again, then removed": [async device => (await removes(device), adds(device)), removes, gone],
        "removed and added again, then joined into another": [
            async device => (await removes(device), adds(device)),
            device => merge(device, "l", "x"),
            gone
        ],
        "another joined into it, then removed": [joins, removes, (...devices) => ends(titlesEverywhere(...devices), [])]
    }
    const secondStands = (name: string) => {
        const [first, second, ending] = heard[name]!
        const act: Act = async random => {
            const held = [title("x"), title("l"), title("y")]
            const { devices, clocks, at, syncs, settles } = await apart(random, ...held)
            const [a, b] = devices
            await at(a, () => first(a))
            await at(a, () => sync(a))
            await at(b, () => sync(b))
            await at(b, () => second(b))
            for (const device of shuffled(devices, random)) await syncs(device)
            const isQuiet = await settles()
            const { right, ended } = ending(...devices)
            return { right: right && isQuiet, ended: { clocks, isQuiet, ended } }
        }
        play(`${name} on a device that had heard of it: the second stands`, act, 2, { orders: MANY })
    }
    for (const name of Object.keys(heard)) secondStands(name)

    play(
        "a title joined into another after it was joined with a third stays when the remover knew only of the first",
        async random => {
            const held = [title("x"), title("l"), title("m", { lastReadChapterNumber: 9 }), title("y")]
            const { devices, clocks, at, syncs, settles } = await apart(random, ...held)
            const [a, b, c] = devices
            await at(a, () => joins(a))
            await at(a, () => sync(a))
            for (const device of [b, c]) await at(device, () => sync(device))
            await at(b, () => merge(b, "x", "m"))
            await at(b, () => sync(b))
            await at(c, () => removes(c))
            for (const device of shuffled(devices, random)) await syncs(device)
            const isQuiet = await settles()
            const { right, ended } = ends(everywhere("x", "lastReadChapterNumber", ...devices), 9)
            return { right: right && isQuiet, ended: { clocks, isQuiet, ended } }
        },
        2,
        { orders: MANY }
    )

    play(
        "a title removed after a join by a clock ahead stays when it was read on in the seconds after the removal",
        async random => {
            const devices = await sharing(["A", "B", "C"], title("x"), title("l"), title("y"))
            const [a, b, c] = devices as [Device, Device, Device]
            const onA = (act: () => Promise<unknown>) => later(1000, 30_000, act)
            await onA(() => joins(a))
            await onA(() => sync(a))
            await syncTimes(1, b, c)
            await removes(b)
            await readTo(c, "x", 6)
            for (const device of [...shuffled(devices, random), ...devices, ...devices])
                await (device === a ? onA(() => sync(a)) : sync(device))
            return ends(everywhere("x", "lastReadChapterNumber", ...devices), 6)
        },
        2,
        { orders: MANY }
    )

    play(
        "whatever the three do without hearing of each other ends the same everywhere, and nobody writes on",
        async random => {
            const { devices, clocks, at, syncs, settles } = await apart(random, title("x"), title("l"), title("y"))
            const some = <T>(of: readonly T[]) => of[Math.floor(random() * of.length)]!
            const acts: Do[] = [
                device => rate(device, "x", some([3, 4])),
                device => note(device, "x", some(["a", "b"])),
                device => tag(device, "x", some(["one", "two"])),
                device => hold(device, "x", some([true, false])),
                device => setStatus(device, "x", some(["paused", "dropped"])),
                device => readTo(device, "x", some([5, 6])),
                removes,
                adds,
                syncs,
                syncs
            ]
            for (let i = 0; i < 12; i++) {
                const [device, act] = [some(devices), some(acts)]
                const isHere = titlesOf(device).some(({ id }) => id === "x")
                if (act === syncs) await syncs(device)
                else if (isHere !== (act === adds)) await at(device, () => act(device))
            }
            const isQuiet = await settles()
            const ended = [
                titlesEverywhere(...devices),
                ...["rating", "notes", "categories", "onHold", "readingStatus", "lastReadChapterNumber"].map(name =>
                    everywhere("x", name, ...devices)
                )
            ]
            return {
                right: isQuiet && ended.every(values => all(values, values[0])),
                ended: { clocks, isQuiet, ended }
            }
        },
        2,
        { orders: Array.from({ length: 40 }, (_, i) => i + 1) }
    )
})
