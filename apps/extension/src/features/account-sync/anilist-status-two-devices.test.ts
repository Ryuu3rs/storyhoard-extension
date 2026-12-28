import {
    SEEDS,
    account,
    converge,
    on,
    readHere,
    rng,
    settled,
    shuffle,
    sync,
    titles
} from "../../test-support/two-devices"
import {
    BOTH,
    PULL,
    PUSH,
    later,
    oldVersionSync,
    onOneAniListAccount,
    open,
    server,
    syncing,
    thereAs,
    type Status,
    type AniListSync
} from "../../test-support/two-anilist-devices"
import { describe, expect, it } from "vitest"

// Both devices sync with one AniList account, each in parts that end anywhere: a busy or silent AniList, or a waiting
// update. Every device keeps its own place, its own token and what it knows of the list.
describe("AniList syncs that are cut off, on two devices of one AniList account", () => {
    onOneAniListAccount()

    // Both browsers are open, and every three hours A syncs with AniList some minutes before B does, and before either
    // tells the account. A device that takes over what AniList still has stamps it later than the reader set the status
    // that B is about to send, and B must not send that back as if it were new.
    describe("a status comes to rest, on both devices and on AniList", () => {
        const CHANGES: [was: Status, now: Status][] = [
            [undefined, "paused"],
            [undefined, "dropped"],
            ["paused", "dropped"],
            ["dropped", "paused"],
            ["paused", undefined],
            ["dropped", undefined],
            ["planning", "paused"]
        ]
        const PAIRS: [how: string, a: AniListSync, b: AniListSync][] = [
            ["A only takes statuses over, B only sends", syncing(PULL), syncing(PUSH)],
            ["A only takes statuses over, B does both", syncing(PULL), syncing(BOTH)],
            ["A still has 0.35.3, B only sends", oldVersionSync, syncing(PUSH)],
            ["A still has 0.35.3, B does both", oldVersionSync, syncing(BOTH)]
        ]
        const cases = PAIRS.flatMap(([how, syncA, syncB]) =>
            CHANGES.map(([was, now]) => ({
                what: `${was ?? "reading"} made ${now ?? "reading"}, ${how}`,
                syncA,
                syncB,
                was,
                now
            }))
        )
        it.each(cases)("set once: $what", async ({ syncA, syncB, was, now }) => {
            const { a, b, threeHours } = await open(was)
            // Both know what was there before.
            for (let i = 0; i < 2; i++) await threeHours(syncA, syncB)
            await on(a, () => readHere("t", 20))
            later(1)
            await on(b, () => titles.setReadingStatus("t", now))
            await converge(a, b)
            later(30)

            await threeHours(syncA, syncB)
            const saved = server.saved.length
            for (let i = 0; i < 6; i++) {
                expect(await threeHours(syncA, syncB), `${(i + 2) * 3} hours after`).toEqual([now, now, thereAs(now)])
            }
            expect(server.saved.length, "nothing more is sent").toBe(saved)
        })

        it("set on both devices before either heard of the other: the last one, dropped, stays", async () => {
            const { a, b, threeHours } = await open(undefined)
            const sync = syncing(BOTH)
            for (let i = 0; i < 2; i++) await threeHours(sync, sync)
            await on(b, () => titles.setReadingStatus("t", "paused"))
            later(40)
            await on(a, () => titles.setReadingStatus("t", "dropped"))
            later(80)
            await sync(b)
            await converge(a, b)
            later(60)
            for (let i = 0; i < 3; i++) await threeHours(sync, sync)
            for (let i = 0; i < 3; i++) {
                expect(await threeHours(sync, sync)).toEqual(["dropped", "dropped", "DROPPED"])
            }
        })

        it.each(["paused", "dropped"] as const)(
            "%s here, then changed on AniList: B, which only sends, takes it back only until it hears of that",
            async was => {
                const now = was === "paused" ? "dropped" : "paused"
                const { a, b, list, threeHours } = await open(undefined)
                for (let i = 0; i < 2; i++) await threeHours(syncing(BOTH), syncing(PUSH))
                await on(b, () => titles.setReadingStatus("t", was))
                for (let i = 0; i < 2; i++) await threeHours(syncing(BOTH), syncing(PUSH))
                server.change(list, 7, { status: thereAs(now) })
                later(60)

                await syncing(BOTH)(a)
                await syncing(PUSH)(b)
                expect([a.manga[0]!.readingStatus, list.get(7)!.status]).toEqual([now, thereAs(was)])
                await converge(a, b)
                later(170)
                for (let i = 0; i < 3; i++) await threeHours(syncing(BOTH), syncing(PUSH))
                for (let i = 0; i < 3; i++) {
                    expect(await threeHours(syncing(BOTH), syncing(PUSH))).toEqual([now, now, thereAs(now)])
                }
            }
        )

        // A has no AniList, so what it took back is the reader's. B cannot tell, but a chapter read after that can.
        it("a pause taken back on A just before B sent it goes from AniList with the next chapter read", async () => {
            const { a, b, state, list, threeHours } = await open(undefined)
            const none = async () => {}
            await threeHours(none, syncing(BOTH))
            await on(b, () => titles.setReadingStatus("t", "paused"))
            await converge(a, b)
            later(60)
            await on(a, () => titles.setReadingStatus("t", undefined))
            later(5)
            await threeHours(none, syncing(BOTH))
            expect(await threeHours(none, syncing(BOTH))).toEqual([undefined, undefined, "PAUSED"])

            await on(a, () => readHere("t", 10))
            await converge(a, b)
            await threeHours(none, syncing(BOTH))
            expect(state()).toEqual([undefined, undefined, "CURRENT"])
            expect(list.get(7)?.progress).toBe(10)
        })

        const SHUFFLED: [how: string, a: AniListSync, b: AniListSync][] = [
            ...PAIRS,
            ["both do both", syncing(BOTH), syncing(BOTH)],
            ["A does both, B only sends", syncing(BOTH), syncing(PUSH)]
        ]
        it.each(SHUFFLED.flatMap(([how, syncA, syncB]) => SEEDS.map(seed => ({ how, syncA, syncB, seed }))))(
            "whatever was set, wherever, and in whatever order all synced ($how, seed $seed)",
            async ({ syncA, syncB, seed }) => {
                const random = rng(seed)
                account.pageSize = 1 + Math.floor(random() * 3)
                const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
                const { a, b, threeHours } = await open(pick([undefined, "paused", "dropped"] as const))
                await threeHours(syncA, syncB)

                const set = (status: Status) => () => on(pick([a, b]), () => titles.setReadingStatus("t", status))
                const edits = [
                    set("paused"),
                    set("dropped"),
                    set(undefined),
                    () => on(pick([a, b]), () => readHere("t", 20))
                ]
                const syncs = [() => sync(a), () => sync(b), () => syncA(a), () => syncB(b)]
                for (const step of shuffle([...edits, ...syncs, ...syncs, ...syncs], random)) {
                    later(1 + Math.floor(random() * 60))
                    await step()
                }
                for (let i = 0; i < 5; i++) await threeHours(syncA, syncB)

                const rest = await threeHours(syncA, syncB)
                const saved = server.saved.length
                expect(new Set(rest.map(it => it?.toUpperCase() ?? "CURRENT")).size, `${rest}`).toBe(1)
                for (let i = 0; i < 3; i++) expect(await threeHours(syncA, syncB)).toEqual(rest)
                expect(server.saved.length).toBe(saved)
                for (const device of [a, b]) await settled(device)
            }
        )

        // Set and sent on one device, and set back on the AniList site before the other one looks there again: that one
        // sees Reading, as it did the last time, but hears from the account of the pause in between.
        const HOLDS = (["paused", "dropped"] as const).flatMap(hold =>
            ["looked", "sent a chapter", "sent Reading"].map(before => ({ hold, before }))
        )
        it.each(HOLDS)("$hold on A, sent, and set back on AniList: it stays, B $before before", async cases => {
            const { hold, before } = cases
            const { a, b, list, threeHours } = await open(before === "sent Reading" ? "paused" : undefined)
            const sync = syncing(BOTH)
            for (let i = 0; i < 2; i++) await threeHours(sync, sync)
            if (before === "sent a chapter") await on(b, () => readHere("t", 20))
            if (before === "sent Reading") await on(b, () => titles.setReadingStatus("t", undefined))
            await sync(b)
            await converge(a, b)
            later(60)

            await on(a, () => titles.setReadingStatus("t", hold))
            await sync(a)
            await converge(a, b)
            expect(list.get(7)?.status).toBe(thereAs(hold))
            later(60)
            server.change(list, 7, { status: "CURRENT" })
            const saved = server.saved.length
            later(60)

            await sync(b)
            expect(list.get(7)?.status, "after the sync of B").toBe("CURRENT")
            for (let i = 0; i < 3; i++) {
                expect(await threeHours(sync, sync)).toEqual([undefined, undefined, "CURRENT"])
            }
            expect(server.saved.length, "nothing is sent").toBe(saved)
            for (const device of [a, b]) await settled(device)
        })

        it.each(["paused", "dropped"] as const)(
            "%s on A and not sent yet, then a score given on AniList: it goes there all the same",
            async hold => {
                const { a, b, list, threeHours } = await open(undefined)
                const sync = syncing(BOTH)
                for (let i = 0; i < 2; i++) await threeHours(sync, sync)
                await on(a, () => titles.setReadingStatus("t", hold))
                await converge(a, b)
                later(60)
                server.change(list, 7, { score: 8 })
                later(60)
                for (let i = 0; i < 3; i++) expect(await threeHours(sync, sync)).toEqual([hold, hold, thereAs(hold)])
            }
        )

        it.each(SEEDS)(
            "set here and sent, then set on AniList: that stays, in whatever order all sync after it (seed %i)",
            async seed => {
                const random = rng(seed)
                const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
                const { a, b, list, threeHours } = await open(undefined)
                const toAniList = syncing(BOTH)
                const all = [() => sync(a), () => sync(b), () => toAniList(a), () => toAniList(b)]
                await threeHours(toAniList, toAniList)
                for (let round = 0; round < 10; round++) {
                    const [here, there] = shuffle([undefined, "paused", "dropped"] as const, random)
                    const device = pick([a, b])
                    await on(device, () => titles.setReadingStatus("t", here))
                    later(20)
                    await toAniList(device)
                    for (const step of shuffle([() => sync(a), () => sync(b)], random).slice(0, pick([0, 1, 2]))) {
                        await step()
                    }
                    later(60)
                    server.change(list, 7, { status: thereAs(there) })
                    for (const step of shuffle(all, random)) {
                        later(1 + Math.floor(random() * 30))
                        await step()
                    }
                    for (let i = 0; i < 2; i++) await threeHours(toAniList, toAniList)
                    expect(await threeHours(toAniList, toAniList), `round ${round}: ${here}, then ${there}`).toEqual([
                        there,
                        there,
                        thereAs(there)
                    ])
                }
                for (const device of [a, b]) await settled(device)
            }
        )

        // What another device sends to AniList is as old as the reader's change, not as the sending of it.
        const OTHERS: [how: string, sync: AniListSync][] = [
            ["does both", syncing(BOTH)],
            ["only sends", syncing(PUSH)],
            ["still has 0.35.3", oldVersionSync]
        ]
        it.each(OTHERS.flatMap(([how, syncA]) => (["paused", "dropped"] as const).map(put => ({ how, syncA, put }))))(
            "$put by mistake on B and taken back, but A, which $how, sends it in between: it is not $put",
            async ({ syncA, put }) => {
                const { a, b, list, threeHours } = await open(undefined)
                const syncB = syncing(BOTH)
                for (let i = 0; i < 2; i++) await threeHours(syncA, syncB)
                await on(b, () => titles.setReadingStatus("t", put))
                await sync(b)
                later(5)
                await on(b, () => titles.setReadingStatus("t", undefined))
                later(5)
                await sync(a)
                await syncA(a)
                expect(list.get(7)?.status).toBe(thereAs(put))
                later(15)
                await sync(b)
                for (let i = 0; i < 2; i++) await threeHours(syncA, syncB)
                for (let i = 0; i < 3; i++) {
                    expect(await threeHours(syncA, syncB)).toEqual([undefined, undefined, "CURRENT"])
                }
                for (const device of [a, b]) await settled(device)
            }
        )

        // 0.35.3 never sends that a pause was taken back.
        it.each(OTHERS.slice(0, 2))(
            "paused on A, which was offline, after B took its own pause back, and B %s: the pause stays",
            async (_, syncB) => {
                const { a, b, list, threeHours } = await open(undefined)
                const syncA = syncing(BOTH)
                for (let i = 0; i < 2; i++) await threeHours(syncA, syncB)
                await on(b, () => titles.setReadingStatus("t", "paused"))
                await sync(b)
                later(120)
                await syncB(b)
                expect(list.get(7)?.status).toBe("PAUSED")
                later(60)
                await on(b, () => titles.setReadingStatus("t", undefined))
                await sync(b)
                later(60)
                await on(a, () => titles.setReadingStatus("t", "paused"))
                later(150)
                await syncB(b)
                expect(list.get(7)?.status).toBe("CURRENT")
                later(60)
                await sync(a)
                await syncA(a)
                for (let i = 0; i < 3; i++) {
                    expect(await threeHours(syncA, syncB)).toEqual(["paused", "paused", "PAUSED"])
                }
                for (const device of [a, b]) await settled(device)
            }
        )

        it.each(["paused", "dropped"] as const)(
            "%s and taken back here, and set on AniList once every device knew: it stays",
            async put => {
                const { a, b, list, threeHours } = await open(undefined)
                const toAniList = syncing(BOTH)
                for (let i = 0; i < 2; i++) await threeHours(toAniList, toAniList)
                await on(b, () => titles.setReadingStatus("t", put))
                await converge(a, b)
                later(5)
                await on(b, () => titles.setReadingStatus("t", undefined))
                await converge(a, b)
                later(60)
                server.change(list, 7, { status: thereAs(put) })
                later(60)
                for (const [first, second] of [
                    [b, a],
                    [a, b]
                ] as const) {
                    await toAniList(first)
                    await toAniList(second)
                }
                for (let i = 0; i < 3; i++) {
                    expect(await threeHours(toAniList, toAniList)).toEqual([put, put, thereAs(put)])
                }
                for (const device of [a, b]) await settled(device)
            }
        )
    })
})
