import { SEEDS, on, readHere, rng, settled, shuffle, sync, titles, type Device } from "../../test-support/two-devices"
import {
    BOTH,
    PULL,
    PUSH,
    later,
    onOneAniListAccount,
    open,
    row,
    server,
    syncing,
    thereAs,
    type Status,
    type AniListSync
} from "../../test-support/two-anilist-devices"
import { describe, expect, it } from "vitest"
import type { LibraryManga } from "../../core/db/database"

describe("AniList syncs that are cut off, on two devices of one AniList account", () => {
    onOneAniListAccount()

    describe("a status comes to rest, on both devices and on AniList", () => {
        // The same series from two sites, not merged: two titles on each device, one entry on AniList.
        const TWICE: [how: string, a: AniListSync, b: AniListSync][] = [
            ["both only send", syncing(PUSH), syncing(PUSH)],
            ["A only takes statuses over, B only sends", syncing(PULL), syncing(PUSH)],
            ["A does both, B only sends", syncing(BOTH), syncing(PUSH)],
            ["both do both", syncing(BOTH), syncing(BOTH)]
        ]
        it.each(TWICE.flatMap(([how, syncA, syncB]) => SEEDS.map(seed => ({ how, syncA, syncB, seed }))))(
            "a series that is here twice, whatever was set on either copy and either device ($how, seed $seed)",
            async ({ syncA, syncB, seed }) => {
                const random = rng(seed)
                const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
                const other = row("u", 7, { sourceId: "other", lastReadAt: Date.now() - 200_000_000 })
                const { a, b, list, threeHours } = await open(undefined, other)
                await threeHours(syncA, syncB)

                const set = (status: Status) => () =>
                    on(pick([a, b]), () => titles.setReadingStatus(pick(["t", "u"]), status))
                const edits = [
                    set("paused"),
                    set("dropped"),
                    set(undefined),
                    () => on(pick([a, b]), () => readHere(pick(["t", "u"]), 20))
                ]
                const syncs = [() => sync(a), () => sync(b), () => syncA(a), () => syncB(b)]
                for (const step of shuffle([...edits, ...syncs, ...syncs, ...syncs], random)) {
                    later(1 + Math.floor(random() * 60))
                    await step()
                }
                for (let i = 0; i < 5; i++) await threeHours(syncA, syncB)

                const statuses = () =>
                    [a, b].map(d => ["t", "u"].map(id => d.manga.find(m => m.id === id)!.readingStatus))
                const [rest, there, saved] = [statuses(), list.get(7)!.status, server.saved.length]
                expect(rest[0]).toEqual(rest[1])
                for (let i = 0; i < 3; i++) {
                    await threeHours(syncA, syncB)
                    expect([statuses(), list.get(7)!.status]).toEqual([rest, there])
                }
                expect(server.saved.length, "nothing more is sent").toBe(saved)
                for (const device of [a, b]) await settled(device)
            }
        )

        const setOn = (device: Device, id: string, status: Status) =>
            on(device, () => titles.setReadingStatus(id, status))
        const HOLD_AGAIN: [what: string, act: (device: Device) => Promise<unknown>][] = [
            ["taken off pause", device => setOn(device, "u", undefined)],
            ["read on", device => on(device, () => readHere("u", 10))]
        ]
        it.each(HOLD_AGAIN)(
            "both only send, one copy dropped, the other %s and paused again before the account hears: it is paused",
            async (_, act) => {
                const put = { readingStatus: "paused", readingStatusUpdatedAt: Date.now() - 150_000_000 } as const
                const other = row("u", 7, { sourceId: "other", lastReadAt: Date.now() - 200_000_000, ...put })
                const { a, b, list, threeHours } = await open("dropped", other)
                const send = syncing(PUSH)
                for (let i = 0; i < 2; i++) await threeHours(send, send)
                expect(list.get(7)?.status).toBe("DROPPED")
                await act(a)
                later(1)
                await setOn(a, "u", "paused")
                for (let i = 0; i < 2; i++) await threeHours(send, send)
                const saved = server.saved.length
                for (let i = 0; i < 3; i++) {
                    await threeHours(send, send)
                    expect(list.get(7)?.status).toBe("PAUSED")
                }
                expect(server.saved.length, "nothing more is sent").toBe(saved)
                for (const device of [a, b]) await settled(device)
            }
        )

        const unreadCopy = () => {
            const { lastReadChapterNumber: _n, lastReadChapterUrl: _u, lastReadAt: _at, ...rest } = row("u", 7)
            return { ...rest, sourceId: "other" } as LibraryManga
        }
        it.each(
            (["paused", "dropped"] as const).flatMap(put =>
                (["planning", undefined] as const).map(then => ({ put, then, now: then ?? "no status" }))
            )
        )("both only send, a copy never read is $put and then set to $now: AniList is on Reading", async cases => {
            const { put, then } = cases
            const { a, b, list, threeHours } = await open(undefined, unreadCopy())
            const send = syncing(PUSH)
            await threeHours(send, send)
            await setOn(a, "u", put)
            for (let i = 0; i < 2; i++) await threeHours(send, send)
            expect(list.get(7)?.status).toBe(thereAs(put))
            await setOn(b, "u", then)
            for (let i = 0; i < 2; i++) await threeHours(send, send)
            const saved = server.saved.length
            for (let i = 0; i < 3; i++) {
                await threeHours(send, send)
                expect(list.get(7)?.status).toBe("CURRENT")
            }
            expect(server.saved.length, "nothing more is sent").toBe(saved)
            for (const device of [a, b]) await settled(device)
        })

        // Statuses set, taken back and set again within minutes, plans too, on a series with a copy never read.
        it.each(TWICE.flatMap(([how, syncA, syncB]) => SEEDS.map(seed => ({ how, syncA, syncB, seed }))))(
            "changes of mind on either copy and either device come to rest ($how, seed $seed)",
            async ({ syncA, syncB, seed }) => {
                const random = rng(seed)
                const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
                const { a, b, list, threeHours } = await open(undefined, unreadCopy())
                await threeHours(syncA, syncB)
                const change = async () => {
                    const [device, id] = [pick([a, b]), pick(["t", "u"])]
                    for (let i = pick([1, 2, 3]); i > 0; i--) {
                        await setOn(device, id, pick(["paused", "dropped", "planning", undefined] as const))
                        later(1)
                    }
                }
                const syncs = [() => sync(a), () => sync(b), () => syncA(a), () => syncB(b)]
                const steps = [change, change, change, change, ...syncs, ...syncs, ...syncs]
                for (const step of shuffle(steps, random)) {
                    later(1 + Math.floor(random() * 90))
                    await step()
                }
                for (let i = 0; i < 5; i++) await threeHours(syncA, syncB)
                const statuses = () =>
                    [a, b].map(d => ["t", "u"].map(id => d.manga.find(m => m.id === id)!.readingStatus))
                const [rest, there, saved] = [statuses(), list.get(7)!.status, server.saved.length]
                expect(rest[0]).toEqual(rest[1])
                for (let i = 0; i < 3; i++) {
                    await threeHours(syncA, syncB)
                    expect([statuses(), list.get(7)!.status]).toEqual([rest, there])
                }
                expect(server.saved.length, "nothing more is sent").toBe(saved)
                for (const device of [a, b]) await settled(device)
            }
        )
    })
})
