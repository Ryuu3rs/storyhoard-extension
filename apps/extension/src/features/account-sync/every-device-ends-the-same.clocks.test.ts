import { describe, expect, it } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import {
    HOUR,
    DAY,
    SKEWS,
    fetchMock,
    type Device,
    type Row,
    account,
    newDevice,
    on,
    tick,
    anHourLater,
    sync,
    syncTimes,
    sharing,
    title,
    send,
    rate,
    note,
    tag,
    setStatus,
    clearLibrary,
    merge,
    remove,
    readTo,
    checkFindsChapter,
    fileWith,
    importFile,
    goBack,
    everywhere,
    titlesEverywhere,
    all,
    rng,
    shuffled,
    startOver,
    loseNextPush,
    MANY,
    type Ending,
    stopped,
    type Act,
    scenario,
    play,
    noteLimit,
    ends,
    later
} from "../../test-support/devices-in-any-order"

const { db } = await import("../../core/db/database")
const { setMangaNote } = await import("../../core/repositories/library")
const { setChapterNumbers } = await import("../../core/repositories/titles")
const { runAccountSync } = await import("./account-handlers")
const { libraryHandlers } = await import("../library/handlers")

// C sets a title back by a clock half a minute ahead and everyone hears of it. A goes on from there, and hears its own row
// again. Then a device sends the same reset once more: C, whose first message got no answer, or B, which lost what the
// account had shown it.
describe("what came after a reset by a clock half a minute ahead", () => {
    const AHEAD = 30_000
    const values = {
        "chapter read": ["lastReadChapterNumber", "progressResetAt"],
        "newest chapter": ["latestChapterNumber", "latestResetAt"]
    } as const
    const goesOn =
        (what: keyof typeof values, offA: readonly number[]): Act =>
        async (random, seed) => {
            const [field, reset] = values[what]
            const devices = await sharing(["A", "B", "C"], title("x", { [field]: 9 }), title("y"))
            const [a, b, c] = devices as [Device, Device, Device]
            const off = offA[Math.floor(random() * offA.length)]!
            const at = (device: Device, act: () => Promise<unknown>) =>
                later(1000, device === c ? AHEAD : device === a ? off : 0, act)
            const sets = (device: Device, number: number, isReset = false) =>
                on(device, () => {
                    const now = Date.now()
                    const read = what === "chapter read" ? { lastReadAt: now } : {}
                    return db.manga.update("x", {
                        [field]: number,
                        ...read,
                        ...(isReset ? { [reset]: now } : {}),
                        updatedAt: now
                    })
                })
            await at(c, async () => {
                await sets(c, 5, true)
                loseNextPush(seed % 2 === 0)
                await on(c, runAccountSync)
                loseNextPush(false)
            })
            for (const device of shuffled([a, b], random)) await at(device, () => sync(device))
            await at(a, () => sets(a, 6))
            for (let i = 0; i < 2; i++) await at(a, () => sync(a))
            if (seed % 2) b.stores["syncShadow"] = []
            const sender = seed % 2 ? b : c
            await at(sender, () => sync(sender))
            for (let i = 0; i < 2; i++)
                for (const device of shuffled(devices, random)) await at(device, () => sync(device))
            return ends(everywhere("x", field, ...devices), 6)
        }
    const [ANY, orders] = [[0, AHEAD], MANY]
    for (const what of ["chapter read", "newest chapter"] as const) {
        play(`the ${what} stays`, goesOn(what, ANY), 2, { orders })
    }
    play("the newest chapter stays on the account before the dates", goesOn("newest chapter", ANY), 1, { orders })
    play("the chapter read by a clock as far ahead stays there", goesOn("chapter read", [AHEAD]), 1, { orders })
    play("the chapter read by a clock that is right stays there", goesOn("chapter read", [0]), 1, {
        orders,
        open: "the account before the dates takes it as read before the reset"
    })
})

// B sets a title back by a clock that is ahead, and A by its own right after it heard of that: the later one stands.
describe("a chapter set back right after another device with a clock ahead did so", () => {
    const setsBack =
        (typed: "lastReadChapterNumber" | "latestChapterNumber"): Act =>
        async (random, seed) => {
            const devices = await sharing(["A", "B", "C"], title("x", { [typed]: 9 }), title("y"))
            const [a, b, c] = devices as [Device, Device, Device]
            const off = [2, 30, 59, 7200][seed % 4]! * 1000
            const [behind, ahead] = seed % 3 === 0 ? [-off, 0] : [0, off]
            const at = (device: Device, act: () => Promise<unknown>) =>
                later(500, device === a ? behind : device === b ? ahead : 0, act)
            const sets = (device: Device, number: number) =>
                at(device, () => on(device, () => setChapterNumbers("x", { [typed]: number })))
            await sets(b, 5)
            for (const device of [b, a, ...(random() < 0.5 ? [c] : [])]) await at(device, () => sync(device))
            await sets(a, 3)
            for (let i = 0; i < 3; i++)
                for (const device of shuffled(devices, random)) await at(device, () => sync(device))
            return ends(everywhere("x", typed, ...devices), 3)
        }
    scenario("ends where it was set last", setsBack("lastReadChapterNumber"), { orders: MANY })
    scenario("lists what was set last", setsBack("latestChapterNumber"), { orders: MANY })

    // An older version left the account with resets of a day from now, which it takes for the time of their last write.
    const onLateRow =
        (typed: "lastReadChapterNumber" | "latestChapterNumber"): Act =>
        async random => {
            const [a, b] = (await sharing(["A", "B"], title("x", { [typed]: 9 }))) as [Device, Device]
            await syncTimes(1, a, b)
            const late = Date.now() + DAY
            const held = {
                ...account.rows.get("x")!,
                progressResetAt: late,
                latestResetAt: late,
                clientUpdatedAt: late
            }
            account.rows.set("x", { ...held, ...{ updatedAt: Date.now() }, seq: ++account.seq })
            await syncTimes(1, ...shuffled([a, b], random))
            for (const number of [7, 5, 3]) {
                const device = random() < 0.5 ? a : b
                await on(device, () => (tick(), setChapterNumbers("x", { [typed]: number })))
                await syncTimes(1, device, ...shuffled([a, b], random))
            }
            return ends(everywhere("x", typed, a, b), 3)
        }
    // C sets it back and gets no answer. A hears of it, goes on, and then C sends its message again.
    const goesOnAfterLostAnswer =
        (typed: "lastReadChapterNumber" | "latestChapterNumber"): Act =>
        async (random, seed) => {
            const devices = await sharing(["A", "B", "C"], title("x", { [typed]: 9 }))
            const [a, , c] = devices as [Device, Device, Device]
            await syncTimes(1, ...devices)
            // Not C hours behind on such a row as well: what it sends is cut to a new time each time.
            const isLate = seed % 2 === 1
            const off = [0, 30, 7200, isLate ? 0 : -7200][Math.floor(random() * 4)]! * 1000
            if (isLate) {
                const late = Date.now() + DAY
                const held = { ...account.rows.get("x")!, progressResetAt: late, latestResetAt: late }
                account.rows.set("x", { ...held, ...{ updatedAt: Date.now() }, seq: ++account.seq })
                await syncTimes(1, ...shuffled(devices, random))
            }
            const between = [1000, 20_000, 200_000][seed % 3]!
            const at = (device: Device, act: () => Promise<unknown>) => later(between, device === c ? off : 0, act)
            await at(c, async () => {
                await on(c, () => setChapterNumbers("x", { [typed]: 5 }))
                loseNextPush(true)
                await on(c, runAccountSync)
                loseNextPush(false)
            })
            await at(a, () => sync(a))
            await at(a, () => on(a, () => setChapterNumbers("x", { [typed]: 6 })))
            await at(a, () => sync(a))
            for (let i = 0; i < 2; i++)
                for (const device of [c, ...shuffled(devices, random)]) await at(device, () => sync(device))
            return ends(everywhere("x", typed, ...devices), 6)
        }
    play("what was read after it stays when it is sent again", goesOnAfterLostAnswer("lastReadChapterNumber"), 2, {
        orders: MANY
    })
    play("what was listed after it stays when it is sent again", goesOnAfterLostAnswer("latestChapterNumber"), 2, {
        orders: MANY
    })

    // All held a reset by a right clock. Then that of A falls two hours behind, so what the others reset since has not come
    // yet there.
    scenario("ends the same everywhere, and quiet, once a clock has fallen behind", async random => {
        const devices = await sharing(["A", "B", "C"], title("x", { lastReadChapterNumber: 9 }))
        const [a, b, c] = devices as [Device, Device, Device]
        await on(b, () => (tick(), setChapterNumbers("x", { lastReadChapterNumber: 8 })))
        await syncTimes(2, ...devices)
        const at = (device: Device, act: () => Promise<unknown>) => later(5000, device === a ? -2 * HOUR : 0, act)
        const syncAll = async () => {
            for (const device of shuffled(devices, random)) await at(device, () => sync(device))
        }
        const setBack = (device: Device, n: number) =>
            at(device, () => on(device, () => setChapterNumbers("x", { lastReadChapterNumber: n })))
        await setBack(a, 6)
        await syncAll()
        await setBack(c, 5)
        await syncAll()
        await setBack(a, 3)
        await syncAll()
        await setBack(a, 1)
        await syncAll()
        await at(b, () => readTo(b, "x", 2))
        for (let i = 0; i < 3; i++) await syncAll()
        const { seq } = account
        await syncAll()
        const ended = [...everywhere("x", "lastReadChapterNumber", ...devices), account.seq - seq]
        return { right: ended.join() === "2,2,2,2,0", ended }
    })

    scenario("ends where it was set last on a row of the day after", onLateRow("lastReadChapterNumber"))
    scenario("lists what was set last on a row of the day after", onLateRow("latestChapterNumber"))
})

// All devices are synced before each step, so nothing but the clock can be in the way.
describe("a title on A, whose clock is hours behind, that another device used a moment ago", () => {
    const startSynced = async (random: () => number, seed: number) => {
        const names = seed % 2 ? ["A", "B"] : ["A", "B", "C"]
        const devices = await sharing(names, title("y"), title("x", { lastReadChapterNumber: 2 }))
        const [a, b] = devices as [Device, Device]
        const onA = (act: () => Promise<unknown>) => {
            const behind = -HOUR * (2 + Math.floor(random() * 5))
            return anHourLater(behind, act)
        }
        const syncs = (device: Device) => (device === a ? onA(() => sync(a)) : sync(device))
        const settle = async () => {
            for (let i = 0; i < 2; i++) for (const device of shuffled(devices, random)) await syncs(device)
        }
        return { a, b, devices, onA, settle }
    }

    scenario("is gone everywhere once A removes it", async (random, seed) => {
        const { a, b, devices, onA, settle } = await startSynced(random, seed)
        await readTo(b, "x", 5)
        await sync(b)
        await onA(() => sync(a))
        await onA(() => remove(a, "x"))
        await settle()
        return ends(titlesEverywhere(...devices), [])
    })

    scenario("stays when A adds it again after B removed it", async (random, seed) => {
        const { a, b, devices, onA, settle } = await startSynced(random, seed)
        await remove(b, "x")
        await sync(b)
        await onA(() => sync(a))
        await onA(() => on(a, () => db.manga.put(title("x", { lastReadChapterNumber: 1 }))))
        await settle()
        return ends(titlesEverywhere(...devices), ["x"])
    })

    scenario("is gone everywhere once B removes it", async (random, seed) => {
        const { a, b, devices, onA, settle } = await startSynced(random, seed)
        await onA(() => sync(a))
        await remove(b, "x")
        await sync(b)
        await onA(() => sync(a))
        const { right } = ends(titlesEverywhere(a, b), [])
        await settle()
        const { right: isGone, ended } = ends(titlesEverywhere(...devices), [])
        return { right: right && isGone, ended }
    })

    scenario("stays with what B read when A removes it without having heard of that", async (random, seed) => {
        const { a, b, devices, onA, settle } = await startSynced(random, seed)
        await onA(() => sync(a))
        await readTo(b, "x", 5)
        await sync(b)
        await onA(() => remove(a, "x"))
        await settle()
        return ends(everywhere("x", "lastReadChapterNumber", ...devices), 5)
    })

    scenario("has what A gives it after hearing of what B gave it", async (random, seed) => {
        const { a, b, devices, onA, settle } = await startSynced(random, seed)
        await rate(b, "x", 5)
        await note(b, "x", "theirs")
        await setStatus(b, "x", "paused")
        await sync(b)
        await onA(() => sync(a))
        await onA(() => rate(a, "x", 2))
        await onA(() => on(a, () => setMangaNote("x", undefined)))
        await onA(() => setStatus(a, "x", "dropped"))
        await settle()
        const ended = ["rating", "notes", "readingStatus"].map(name => everywhere("x", name, ...devices))
        const wanted = [2, null, "dropped"]
        return { right: ended.every((values, i) => values.every(value => (value || null) === wanted[i])), ended }
    })
})

describe("one value changed on both devices", () => {
    // Rates and syncs in any order, then one last rating: it must stand.
    async function lastRating(
        random: () => number,
        { loses = false, ahead = 0, apart = false, met = false }
    ): Promise<Ending> {
        const [a, b] = (await sharing(["A", "B"], title("t", { rating: 1 }))) as [Device, Device]
        const skew = ahead || (apart ? SKEWS[Math.floor(random() * 3)]! : 0)
        const syncs = (device: Device, mayLose = loses) =>
            anHourLater(device === a ? skew : 0, async () => {
                loseNextPush(mayLose && random() < 0.5)
                await on(device, runAccountSync)
                loseNextPush(false)
            })
        let last = 1
        const rates = (device: Device) =>
            anHourLater(device === a ? skew : 0, () => rate(device, "t", (last = 2 + Math.floor(random() * 4))))
        const either = () => (random() < 0.5 ? a : b)
        for (let i = 0; i < 5; i++) {
            const device = either()
            await (random() < 0.6 ? rates(device) : syncs(device))
        }
        if (met) for (const device of [a, b, a]) await syncs(device)
        await rates(either())
        for (const device of shuffled([a, b], random)) await syncs(device)
        for (const device of [a, b, a, b]) await syncs(device, false)
        return ends(everywhere("t", "rating", a, b), last)
    }

    scenario("the last rating stands, clocks minutes apart", random => lastRating(random, { apart: true }), {
        open: "no ticket yet",
        orders: [6, 7, 8]
    })
    scenario("the last rating stands when answers to a push get lost", random => lastRating(random, { loses: true }), {
        open: "WEEB-85",
        orders: [16, 17, 18, 19, 20]
    })
    // One device's clock says nothing about the order: the same orders end wrong as with both clocks right.
    scenario("the last rating stands with A's clock a day ahead", random => lastRating(random, { ahead: DAY }), {
        open: "no ticket yet",
        orders: [7, 8, 14]
    })
    scenario("the last rating stands on devices that had met, A's clock a day ahead", random =>
        lastRating(random, { ahead: DAY, met: true })
    )
    scenario("the last rating stands with both clocks right", random => lastRating(random, {}), {
        open: "no ticket yet",
        orders: [7, 8, 14]
    })
    // The account was left with times of a day from now by a device on an older version.
    scenario("the last edits stand on a title the account holds from the day after", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t", { latestChapterNumber: 9 }))) as [Device, Device]
        await readTo(a, "t", 3)
        await syncTimes(1, a, b)
        const late = Date.now() + DAY
        const stamps = { readingStatusUpdatedAt: late, progressResetAt: late, latestResetAt: late }
        const held = { ...account.rows.get("t")!, ...stamps, readingStatus: "paused", clientUpdatedAt: late }
        account.rows.set("t", { ...held, ...{ updatedAt: Date.now() }, seq: ++account.seq })
        await syncTimes(1, a, b)
        const acts = [
            (device: Device) => rate(device, "t", 5),
            (device: Device) => readTo(device, "t", 4),
            (device: Device) => checkFindsChapter(device, "t", 10),
            (device: Device) =>
                on(
                    device,
                    () => (tick(), send(libraryHandlers, { type: "library:status", mangaId: "t", status: "dropped" }))
                )
        ]
        for (const act of shuffled(acts, random)) {
            tick(HOUR)
            const device = random() < 0.5 ? a : b
            await act(device)
            await syncTimes(1, ...shuffled([a, b], random))
        }
        await syncTimes(2, a, b)
        const { seq } = account
        await syncTimes(1, a, b)
        const fields = ["rating", "lastReadChapterNumber", "latestChapterNumber", "readingStatus"]
        const ended = fields.map(field => everywhere("t", field, a, b))
        const wanted = [5, 4, 10, "dropped"]
        return { right: ended.every((values, i) => all(values, wanted[i])) && account.seq === seq, ended }
    })

    // Then one of them changes or clears the joined note: the text it had does not return.
    scenario("notes written on both devices for a title both added are joined", async (random, seed) => {
        const [a, b, c] = [newDevice("A"), newDevice("B"), newDevice("C")]
        await syncTimes(1, a, b)
        for (const device of [a, b]) {
            tick()
            device.stores["manga"] = [title("t")]
        }
        for (const device of shuffled([a, b], random)) await note(device, "t", `note ${device.name}`)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        await syncTimes(1, c)
        const joined = everywhere("t", "notes", a, b, c)
        const later = seed % 2 ? "changed" : ""
        await note(random() < 0.5 ? a : b, "t", later)
        await syncTimes(2, ...shuffled([a, b, c], random))
        const after = everywhere("t", "notes", a, b, c).map(text => text ?? "")
        return { right: all(joined, "note A\n\nnote B") && all(after, later), ended: [joined, after] }
    })
    // Then one of them takes a tag off: it does not return.
    scenario("tags put on both devices for a title both added are all kept", async (random, seed) => {
        const [a, b, c] = [newDevice("A"), newDevice("B"), newDevice("C")]
        await syncTimes(1, a, b)
        for (const device of [a, b]) {
            tick()
            device.stores["manga"] = [title("t")]
        }
        if (seed % 3 === 0) await sync(random() < 0.5 ? a : b)
        for (const device of shuffled([a, b], random)) await tag(device, "t", "both", `from ${device.name}`)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        await syncTimes(1, c)
        const sorted = () => everywhere("t", "categories", a, b, c).map(tags => [...((tags as string[]) ?? [])].sort())
        const joined = sorted()
        await tag(random() < 0.5 ? a : b, "t", "both", "from B")
        await syncTimes(2, ...shuffled([a, b, c], random))
        const after = sorted()
        const right = all(joined, ["both", "from A", "from B"]) && all(after, ["both", "from B"])
        return { right, ended: [joined, after] }
    })
    scenario(
        "of notes edited apart after a sync the later one stands",
        async random => {
            const [a, b] = (await sharing(["A", "B"], title("t", { notes: "base" }))) as [Device, Device]
            const [first, last] = shuffled([a, b], random) as [Device, Device]
            for (const device of [first, last]) await note(device, "t", `note ${device.name}`)
            await syncTimes(1, ...shuffled([a, b], random))
            await syncTimes(2, a, b)
            return ends(everywhere("t", "notes", a, b), `note ${last.name}`)
        },
        { open: "no ticket yet" }
    )
    scenario(
        "a note over the account's limit does not hold back the reading position",
        async () => {
            const limit = noteLimit()
            const [a, b] = (await sharing(["A", "B"], title("t", { lastReadChapterNumber: 5 }))) as [Device, Device]
            await note(a, "t", "n".repeat(limit + 1))
            await readTo(a, "t", 9)
            await syncTimes(2, a, b)
            return ends(everywhere("t", "lastReadChapterNumber", a, b), 9)
        },
        { orders: [1] }
    )
})

describe("an account that begins to date every value, or stops", () => {
    // What a device sent since the last look, as "GET ext/1", with the rows of each push.
    function requests() {
        const sent = fetchMock.mock.calls.flatMap(([input, init]) => {
            const { pathname, searchParams } = new URL(String(input))
            if (pathname !== "/api/sync/v2") return []
            const { items = [] } = JSON.parse(String(init?.body ?? "{}")) as { items?: Row[] }
            const asked = `${init?.method ?? "GET"} ${new Headers(init?.headers).get("X-SH-Sync")}`
            return [{ asked: searchParams.has("cursor") ? `${asked} on` : asked, items }]
        })
        fetchMock.mockClear()
        return sent
    }
    const asked = () => requests().map(request => request.asked)
    const rulesOf = (device: Device) => (device.profile as { rules?: number }).rules
    const shownTimes = (device: Device) => (device.stores["syncShadow"] as Row[]).filter(shadow => "at" in shadow)
    const pairOf = async (...titles: LibraryManga[]) => {
        await startOver()
        const pair = (await sharing(["A", "B"], ...titles)) as [Device, Device]
        requests()
        return pair
    }

    it("sends nothing new to an account that does not", async () => {
        const [a, b] = await pairOf(title("t"), title("gone"), title("m"), title("y"))
        await rate(a, "t", 4)
        await merge(a, "y", "m")
        await remove(a, "gone")
        await syncTimes(2, a, b)
        await clearLibrary(b)
        await syncTimes(2, b, a)
        const sent = requests()
        expect(new Set(sent.map(request => request.asked.replace(" on", "")))).toEqual(
            new Set(["GET ext/1", "POST ext/1"])
        )
        const items = sent.flatMap(request => request.items)
        expect(items.length).toBeGreaterThan(4)
        for (const item of items) {
            expect(item).not.toHaveProperty("at")
            expect(item).not.toHaveProperty("removed")
            if (item["deleted"]) expect(item).not.toHaveProperty("lastReadChapterNumber")
        }
        expect(rulesOf(a)).toBeUndefined()
    })

    it("is asked for its times with the next request, and gives all titles again", async () => {
        const [a] = await pairOf(title("t", { rating: 2 }))
        account.rules = 2
        await sync(a)
        expect(asked().slice(0, 2)).toEqual(["GET ext/1", "GET ext/2"])
        expect(rulesOf(a)).toBe(2)
        await rate(a, "t", 5)
        await sync(a)
        const sent = requests()
        expect(sent.map(request => request.asked)).toEqual(["GET ext/2 on", "POST ext/2"])
        expect(sent.at(-1)!.items).toMatchObject([{ clientId: "t", rating: 5, at: { rating: Date.now() - 1000 } }])
    })

    it("and first says so in the answer to a push, is asked with the next sync", async () => {
        const [a] = await pairOf(title("t", { rating: 2 }))
        await rate(a, "t", 5)
        const apply = account.apply.bind(account)
        account.apply = (items, client) => {
            account.rules = 2
            return apply(items, client)
        }
        await sync(a)
        account.apply = apply
        expect(account.rows.get("t")).toMatchObject({ rating: 5 })
        requests()
        await sync(a)
        expect(asked()[0]).toBe("GET ext/2")
        expect(shownTimes(a)).toHaveLength(1)
    })

    it("and stops is sent no time any more, not even in the sync that hears of it", async () => {
        const [a, b] = await pairOf(title("t", { rating: 2 }), title("gone"))
        account.rules = 2
        await syncTimes(2, a, b)
        expect(shownTimes(a)).not.toHaveLength(0)
        account.rules = 1
        await rate(a, "t", 5)
        await remove(a, "gone")
        requests()
        await sync(a)
        const sent = requests()
        expect(sent.map(request => request.asked)).toEqual(["GET ext/2 on", "POST ext/1", "POST ext/1"])
        for (const item of sent.flatMap(request => request.items)) {
            expect(item).not.toHaveProperty("at")
            expect(item).not.toHaveProperty("removed")
        }
        expect([rulesOf(a), shownTimes(a)]).toEqual([undefined, []])
        await syncTimes(1, b, a)
        expect(everywhere("t", "rating", a, b)).toEqual([5, 5, 5])
        expect(titlesEverywhere(a, b)).toEqual([["t"], ["t"], ["t"]])
    })

    it.each([1, 2] as const)(
        "keeps a note written later than another device's after a file joined its own (rules %i)",
        async rules => {
            const [a, b] = await pairOf(title("t", { notes: "old" }), title("y"))
            account.rules = rules
            await syncTimes(1, a, b)
            await note(b, "t", "from B")
            await sync(b)
            await note(a, "t", "from A")
            await importFile(a, await fileWith(a, title("t", { notes: "in the file" })))
            await syncTimes(2, a, b)
            for (const notes of everywhere("t", "notes", a, b)) expect(notes).toContain("from A")
        }
    )

    it.each([1, 2] as const)(
        "keeps a note not sent yet when the import that joined it is undone (rules %i)",
        async rules => {
            const [a, b] = await pairOf(title("t", { notes: "old" }), title("y"))
            account.rules = rules
            await syncTimes(1, a, b)
            const file = await fileWith(a, title("t", { notes: "in the file" }))
            await note(b, "t", "from B")
            await sync(b)
            await note(a, "t", "from A")
            await importFile(a, file)
            await goBack(a, "pre-import")
            await syncTimes(2, a, b)
            expect(everywhere("t", "notes", a, b)).toEqual(["from A", "from A", "from A"])
        }
    )

    it("lets a note from another device stand over the older one that a restore point puts back", async () => {
        const [a, b] = await pairOf(title("t", { notes: "old" }), title("y"))
        account.rules = 2
        await note(a, "t", "from A")
        await syncTimes(1, a, b)
        const file = await fileWith(a, title("t", { notes: "in the file" }))
        await note(b, "t", "from B")
        await importFile(a, file)
        await goBack(a, "pre-import")
        await syncTimes(2, b, a)
        expect(everywhere("t", "notes", a, b)).toEqual(["from B", "from B", "from B"])
    })

    // What was done while the account still went by the title goes out with the time it was done at.
    it.each(["A", "B"])("counts what was done before by when it was done, %s first", async first => {
        const [a, b] = await pairOf(title("t", { rating: 1, notes: "old" }), title("y"))
        await rate(a, "t", 2)
        await note(b, "t", "from B")
        await rate(b, "t", 5)
        await note(a, "t", "later from A")
        account.rules = 2
        await syncTimes(2, ...(first === "A" ? [a, b] : [b, a]))
        expect(everywhere("t", "rating", a, b)).toEqual([5, 5, 5])
        expect(everywhere("t", "notes", a, b)).toEqual(["later from A", "later from A", "later from A"])
    })

    // Each value is given on one device only, so its last one is right whatever the account goes by. Answers get lost.
    it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
        "begins and stops at any moment: every value ends as given last (order %i)",
        async seed => {
            await startOver()
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const devices = (await sharing(["A", "B", "C"], title("t"), title("gone"), title("y"))) as [
                Device,
                Device,
                Device
            ]
            const [a, b, c] = devices
            const last: Row = {}
            const acts = [
                () => rate(a, "t", (last["rating"] = 1 + Math.floor(random() * 5))),
                () => note(b, "t", (last["notes"] = `note ${Math.floor(random() * 100)}`)),
                () => readTo(c, "t", (last["lastReadChapterNumber"] = Number(last["lastReadChapterNumber"] ?? 0) + 1)),
                async () => void (account.rules = account.rules === 2 ? 1 : 2),
                async () => {
                    loseNextPush(random() < 0.3)
                    await on(devices[Math.floor(random() * 3)]!, runAccountSync)
                    loseNextPush(false)
                }
            ]
            for (let i = 0; i < 24; i++) {
                await acts[Math.min(4, Math.floor(random() * 7))]!()
                if (i === 12) await remove(devices[Math.floor(random() * 3)]!, "gone")
            }
            await syncTimes(3, ...devices)
            for (const [field, value] of Object.entries(last)) {
                expect(everywhere("t", field, ...devices), field).toEqual([value, value, value, value])
            }
            expect(titlesEverywhere(...devices)).toEqual([["t"], ["t"], ["t"], ["t"]])
        }
    )

    it("gets no more than 4 MB at once", async () => {
        const [a] = await pairOf(title("y"))
        account.rules = 2
        account.limits = { notes: 20_000 }
        await sync(a)
        requests()
        await on(a, () =>
            db.manga.bulkPut(Array.from({ length: 250 }, (_, i) => title(`t${i}`, { notes: "n".repeat(20_000) })))
        )
        await sync(a)
        const pushes = requests().flatMap(({ items }) => (items.length > 0 ? [JSON.stringify({ items }).length] : []))
        expect(pushes).toHaveLength(2)
        for (const size of pushes) expect(size).toBeLessThan(4_100_000)
        expect(account.live().size).toBe(251)
    })
})

it("no order of a scenario broke off", () => {
    expect(stopped).toEqual([])
})
