import {
    SEEDS,
    account,
    aniList,
    anilistAlarmName,
    cases,
    chapterUrl,
    configureAccountAlarm,
    configureAniListAlarm,
    converge,
    ctx,
    db,
    fetchMock,
    hearOtherDevices,
    json,
    libraryHandlers,
    on,
    readHere,
    removeHere,
    rng,
    runAccountSync,
    runAniListSync,
    runDueAniListSync,
    settled,
    shuffle,
    startWith,
    sync,
    tick,
    title,
    titles,
    type Device
} from "../../test-support/two-devices"
import {
    aniListPass,
    finish,
    kept,
    link,
    onOneAniListAccount,
    part,
    row,
    server
} from "../../test-support/two-anilist-devices"
import { describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { LibraryManga } from "../../core/db/database"

describe("an AniList completion pulled on one device", () => {
    // A has read past both its latest and AniList's total. Invariant 1: the completion never lowers that read, so
    // nothing lower goes to the account, both devices keep 105 with its link, and A keeps the chapter id it had.
    it.each(SEEDS)("a read past the total stays, with its chapter id here (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const readId = "t:chapter:105"
        const [a, b] = await startWith(
            title("t", {
                lastReadChapterNumber: 105,
                lastReadChapterUrl: chapterUrl("t", 105),
                lastReadChapterId: readId,
                lastReadAt: Date.now(),
                latestChapterNumber: 102
            })
        )

        tick()
        await on(a, () => titles.markCompletedFromAniList("t", 100, Date.now()))
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({
            lastReadChapterNumber: 105,
            lastReadChapterUrl: chapterUrl("t", 105)
        })
        for (const device of [a, b]) {
            expect(
                device.manga.find(m => m.id === "t"),
                device.name
            ).toMatchObject({ lastReadChapterNumber: 105, lastReadChapterUrl: chapterUrl("t", 105) })
            await settled(device)
        }
        expect(a.manga.find(m => m.id === "t")?.lastReadChapterId).toBe(readId)
    })

    // The AniList pass decides from the library as it was when it started, and stamps with that time. A pause set
    // on A after that time is the newer status. Invariant 1: the completion does not clear it, here or on the
    // account, and the row clock never goes back.
    it.each(SEEDS)("a status set after the pass's time survives the completion (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = await startWith(
            title("t", { lastReadChapterNumber: 9, lastReadChapterUrl: chapterUrl("t", 9), lastReadAt: Date.now() })
        )

        tick()
        const passStarted = Date.now()
        tick()
        await on(a, () => titles.setReadingStatus("t", "paused"))
        const pausedAt = Date.now()
        tick()
        await on(a, () => titles.markCompletedFromAniList("t", 20, passStarted))
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({ readingStatus: "paused", readingStatusUpdatedAt: pausedAt })
        for (const device of [a, b]) {
            expect(
                device.manga.find(m => m.id === "t"),
                device.name
            ).toMatchObject({
                status: "completed",
                lastReadChapterNumber: 20,
                readingStatus: "paused",
                readingStatusUpdatedAt: pausedAt
            })
            await settled(device)
        }
    })

    // A progress reset made after the pass's time, on A or on B and synced to A, lowered the read on purpose.
    // Invariant 1: the completion decided before it does not raise the read back, here or on the account.
    it.each(cases(["on A", "on B"] as const))(
        "a reset made after the pass's time survives the completion ($timing, seed $seed)",
        async ({ timing: resetOn, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(
                title("t", {
                    lastReadChapterNumber: 45,
                    lastReadChapterUrl: chapterUrl("t", 45),
                    lastReadAt: Date.now()
                })
            )

            tick()
            const passStarted = Date.now()
            tick()
            if (resetOn === "on A") await on(a, () => titles.setChapterNumbers("t", { lastReadChapterNumber: 10 }))
            else {
                await on(b, () => titles.setChapterNumbers("t", { lastReadChapterNumber: 10 }))
                await sync(b)
                await sync(a)
            }
            tick()
            await on(a, () => titles.markCompletedFromAniList("t", 50, passStarted))
            for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
            await converge(a, b)

            expect(account.rows.get("t")).toMatchObject({ lastReadChapterNumber: 10 })
            for (const device of [a, b]) {
                expect(
                    device.manga.find(m => m.id === "t"),
                    device.name
                ).toMatchObject({ lastReadChapterNumber: 10 })
                await settled(device)
            }
        }
    )

    // A read the completion raises reaches the account and B without a link (no chapter of the total is stored
    // on A), and nothing is left to send.
    it.each(SEEDS)("a raised read reaches the other device (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = await startWith(
            title("t", { lastReadChapterNumber: 40, lastReadChapterUrl: chapterUrl("t", 40), lastReadAt: Date.now() })
        )

        tick()
        await on(a, () => titles.markCompletedFromAniList("t", 50, Date.now() - 500_000))
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({ lastReadChapterNumber: 50, lastReadChapterUrl: null })
        for (const device of [a, b]) {
            const row = device.manga.find(m => m.id === "t")
            expect(row, device.name).toMatchObject({ lastReadChapterNumber: 50 })
            expect(row?.lastReadChapterUrl ?? null, device.name).toBeNull()
            await settled(device)
        }
    })
})

const onAniList = (extra: Partial<LibraryManga> = {}) =>
    title("t", {
        anilistId: 7,
        lastReadChapterNumber: 9,
        lastReadChapterUrl: chapterUrl("t", 9),
        lastReadAt: Date.now() - 10_000_000,
        latestChapterNumber: 12,
        ...extra
    })

describe("a status the AniList pass writes, stamped with the pass's time", () => {
    // A pulls DROPPED stamped with the pass's start, older than the moment it is written and pushed. Invariant 7:
    // the account takes it over the older status it holds, and B follows.
    it.each(SEEDS)("an older pass-time stamp still reaches the account and B (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = await startWith(onAniList({ readingStatus: "paused", readingStatusUpdatedAt: Date.now() }))
        tick()
        const passStarted = Date.now()
        await on(a, () =>
            aniListPass(
                { push: false, pull: true },
                { progress: 9, status: "DROPPED", updatedAt: Math.floor((passStarted - 500) / 1000) }
            )
        )
        expect(a.manga[0]).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: passStarted })
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: passStarted })
        for (const device of [a, b]) {
            expect(device.manga[0], device.name).toMatchObject({ readingStatus: "dropped" })
            await settled(device)
        }
    })

    // B set a status before A's pass began and synced it; A had not pulled it. The pass's stamp is newer and wins.
    it.each(SEEDS)("a status set on B before the pass loses to the pull (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = await startWith(onAniList())
        tick()
        await on(b, () => titles.setReadingStatus("t", "paused"))
        await sync(b)
        tick()
        const passStarted = Date.now()
        await on(a, () =>
            aniListPass(
                { push: false, pull: true },
                { progress: 9, status: "DROPPED", updatedAt: Math.floor(passStarted / 1000) - 1 }
            )
        )
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: passStarted })
        for (const device of [a, b]) {
            expect(device.manga[0], device.name).toMatchObject({ readingStatus: "dropped" })
            await settled(device)
        }
    })

    // A drop for a title found removed from the list is stamped with the pass's start and still goes out.
    it.each(SEEDS)("a drop at the pass's time reaches the account and B (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = await startWith(onAniList({ readingStatus: "paused", readingStatusUpdatedAt: Date.now() }))
        tick()
        const passStarted = Date.now()
        tick()
        tick()
        await on(a, () => titles.dropRemovedFromAniList("t", passStarted))
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: passStarted })
        for (const device of [a, b]) {
            expect(device.manga[0], device.name).toMatchObject({ readingStatus: "dropped" })
            await settled(device)
        }
    })

    // WEEB-78: A's pass starts (P), B pauses and syncs (after P), then the reader sets DROPPED on AniList (newest).
    // A's status pass reads DROPPED and stamps it with AniList's own, later time. Stamped P, it would lose to B's PAUSED
    // on the account, and B, with status push only, would push PAUSED over the reader's newest AniList change. One
    // representative seed.
    it("WEEB-78 an AniList change made after the pass started beats a push-only device's older status", async () => {
        account.pageSize = 2
        const [a, b] = await startWith(onAniList())
        tick()
        const passStarted = Date.now()
        vi.setSystemTime(passStarted + 5_000)
        await on(b, () => titles.setReadingStatus("t", "paused"))
        await on(b, () => runAccountSync())
        const droppedOnAniList = passStarted + 20_000
        vi.setSystemTime(passStarted)
        await on(a, () =>
            aniListPass(
                { push: false, pull: true },
                { progress: 9, status: "DROPPED", updatedAt: Math.floor(droppedOnAniList / 1000) },
                async () => {
                    vi.setSystemTime(passStarted + 30_000)
                }
            )
        )
        vi.setSystemTime(passStarted + 60_000)
        await sync(a)
        await sync(b)
        await converge(a, b)
        const onAccount = account.rows.get("t")?.["readingStatus"]
        await on(b, () =>
            aniListPass(
                { push: true, pull: false },
                { progress: 9, status: "DROPPED", updatedAt: Math.floor(droppedOnAniList / 1000) }
            )
        )
        expect({ onAccount, pushedByB: aniList.saveMediaStatus.mock.calls }).toEqual({
            onAccount: "dropped",
            pushedByB: []
        })
    })
})

// Both devices sync with one AniList account, each in parts that end anywhere: a busy or silent AniList, or a waiting
// update. Every device keeps its own place, its own token and what it knows of the list.
describe("AniList syncs that are cut off, on two devices of one AniList account", () => {
    const FINISHED = 50
    onOneAniListAccount()

    const library = () => [
        row("reads", 1),
        row("one-status", 2),
        row("two-statuses", 3),
        row("reset", 4, {
            status: "completed",
            latestChapterNumber: FINISHED,
            lastReadChapterNumber: FINISHED,
            lastReadChapterUrl: chapterUrl("reset", FINISHED)
        })
    ]

    // Invariants 1 and 7: the furthest chapter read, the status last set and a reset end on the account, on both
    // devices and on AniList, wherever the parts of a sync ended.
    it.each(cases(["edits between the parts", "a chapter read during a part"] as const))(
        "end the same everywhere ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const list = server.account("A", "reader")
            server.account("B", "reader")
            server.totals.set(4, FINISHED)
            for (const id of [1, 2, 3]) server.change(list, id, { progress: 9, status: "CURRENT" })
            server.change(list, 4, { progress: FINISHED, status: "COMPLETED" })
            for (const entry of list.values()) entry.updatedAt -= 100_000
            const [a, b] = await startWith(...library())

            const cut = () => ({
                requests: Math.floor(random() * 14),
                how: (["busy", "silent", "update"] as const)[Math.floor(random() * 3)]!
            })
            const editor = (["A", "B", "AniList"] as const)[Math.floor(random() * 3)]!
            const onDevice = (name: "A" | "B") => (name === "A" ? a : b)
            const edits: Record<string, () => Promise<unknown>> = {
                "A reads": () => on(a, () => readHere("reads", 20)),
                "B reads": () => on(b, () => readHere("reads", 15)),
                "the one status": async () => {
                    if (editor === "AniList") server.change(list, 2, { status: "DROPPED" })
                    else await on(onDevice(editor), () => titles.setReadingStatus("one-status", "dropped"))
                },
                "A pauses": () => on(a, () => titles.setReadingStatus("two-statuses", "paused")),
                "B drops": () => on(b, () => titles.setReadingStatus("two-statuses", "dropped")),
                "a reset": () =>
                    on(random() < 0.5 ? a : b, () => titles.setChapterNumbers("reset", { lastReadChapterNumber: 10 }))
            }
            const syncs = ["A", "B", "A", "B", "A part", "B part", "A part", "B part", "A part", "B part"]
            for (const step of shuffle([...Object.keys(edits), ...syncs], random)) {
                tick()
                if (edits[step]) await edits[step]()
                else if (!step.endsWith("part")) await sync(step === "A" ? a : b)
                else {
                    const reads = timing === "a chapter read during a part" && step === "A part"
                    await part(step === "A part" ? a : b, cut(), reads ? () => readHere("reads", 25) : undefined)
                }
            }
            const furthest = Math.max(...[a, b].map(d => d.manga.find(m => m.id === "reads")!.lastReadChapterNumber!))

            for (let round = 0; round < 2; round++) {
                await converge(a, b)
                for (const device of [a, b]) await finish(device)
            }
            await converge(a, b)

            const places = {
                account: [...account.rows].map(([id, row]) => ({ ...row, id }) as Partial<LibraryManga>),
                A: a.manga,
                B: b.manga
            }
            const status = list.get(3)!.status
            expect(["PAUSED", "DROPPED"]).toContain(status)
            for (const [place, rows] of Object.entries(places)) {
                const row = (id: string) => rows.find(m => m.id === id)!
                expect(row("reads").lastReadChapterNumber, place).toBe(furthest)
                expect(row("one-status").readingStatus, place).toBe("dropped")
                expect(row("two-statuses").readingStatus?.toUpperCase(), place).toBe(status)
                expect(row("reset").lastReadChapterNumber, place).toBe(10)
            }
            expect(furthest).toBeGreaterThanOrEqual(20)
            expect([...list].map(([id, e]) => [id, e.progress, e.status])).toEqual([
                [1, furthest, "CURRENT"],
                [2, 9, "DROPPED"],
                [3, 9, status],
                [4, FINISHED, "COMPLETED"]
            ])
            for (const device of [a, b]) await settled(device)
        }
    )

    // A status that B takes from AniList is no change the reader made there and then, so it does not bring back a title
    // that they removed on A before, which B had not heard of. It needs an account that dates every value.
    const found = {
        "is off the list": { switches: { syncMembership: true, statusPush: true, statusPull: true }, there: undefined },
        "has another status there": { switches: { statusPush: false, statusPull: true }, there: "DROPPED" }
    }
    it.each(cases(Object.keys(found) as (keyof typeof found)[]))(
        "a title removed on A stays removed when B then finds that it $timing (seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.rules = 2
            account.pageSize = 1 + Math.floor(random() * 3)
            const { switches, there } = found[timing]
            const list = server.account("A", "reader")
            server.account("B", "reader")
            for (const id of [1, 5]) server.change(list, id, { progress: 9, status: "CURRENT" })
            if (there) server.change(list, 5, { status: there })
            for (const entry of list.values()) entry.updatedAt -= 100_000
            const [a, b] = await startWith(row("stays", 1), row("removed", 5))
            link(b, { ...switches, statusPull: there === undefined })
            await finish(b)
            await on(b, () => titles.setReadingStatus("removed", "paused"))
            await converge(a, b)
            tick()
            if (!there) list.delete(5)
            await on(a, () => removeHere("removed"))
            tick()
            link(b, { ...(kept.get(b)!.config as object), ...switches })
            await finish(b)
            expect(b.manga.find(({ id }) => id === "removed")).toMatchObject({ readingStatus: "dropped" })
            for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
            await converge(a, b)

            expect([...account.live().keys()]).toEqual(["stays"])
            for (const device of [a, b]) {
                expect(
                    device.manga.map(({ id }) => id),
                    device.name
                ).toEqual(["stays"])
                await settled(device)
            }
        }
    )

    // What the reader did last holds, on whichever side they did it: a title taken off the AniList list stays off it
    // and is dropped here, a hold taken back on one device stays taken back, and a drop made on B after a pause on
    // AniList is not lost to that pause, however late A hears of either.
    it.each(SEEDS)(
        "a removal on AniList, a hold taken back and a drop after a pause there last (seed %i)",
        async seed => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const list = server.account("A", "reader")
            server.account("B", "reader")
            for (const id of [1, 5, 6, 7])
                server.change(list, id, { progress: 9, status: id === 6 ? "PAUSED" : "CURRENT" })
            for (const entry of list.values()) entry.updatedAt -= 100_000
            const held = { readingStatus: "paused" as const, readingStatusUpdatedAt: Date.now() - 90_000_000 }
            const [a, b] = await startWith(
                row("stays", 1),
                row("taken-off", 5),
                row("taken-back", 6, held),
                row("paused-there", 7)
            )
            for (const device of [a, b]) await finish(device)

            const cut = () => ({
                requests: Math.floor(random() * 14),
                how: (["busy", "silent", "update"] as const)[Math.floor(random() * 3)]!
            })
            const pausedThenDropped = [
                async () => server.change(list, 7, { status: "PAUSED" }),
                () => on(b, () => titles.setReadingStatus("paused-there", "dropped"))
            ]
            const edits: Record<string, () => Promise<unknown>> = {
                "taken off": async () => list.delete(5),
                "taken back": () => on(random() < 0.5 ? a : b, () => titles.setReadingStatus("taken-back", undefined)),
                "paused there": () => pausedThenDropped.shift()!(),
                "then dropped": () => pausedThenDropped.shift()!()
            }
            const syncs = ["A", "B", "A", "B", "A part", "B part", "A part", "B part", "A part", "B part"]
            for (const step of shuffle([...Object.keys(edits), ...syncs], random)) {
                tick()
                if (edits[step]) await edits[step]()
                else if (step.endsWith("part")) await part(step === "A part" ? a : b, cut())
                else await sync(step === "A" ? a : b)
            }
            for (let round = 0; round < 2; round++) {
                await converge(a, b)
                for (const device of [a, b]) await finish(device)
            }
            await converge(a, b)

            const wanted = {
                stays: undefined,
                "taken-off": "dropped",
                "taken-back": undefined,
                "paused-there": "dropped"
            }
            for (const device of [a, b]) {
                const statuses = device.manga.map(m => [m.id, m.readingStatus])
                expect(Object.fromEntries(statuses), device.name).toEqual(wanted)
                await settled(device)
            }
            expect([...list].map(([id, e]) => [id, e.status])).toEqual([
                [1, "CURRENT"],
                [6, "CURRENT"],
                [7, "DROPPED"]
            ])
        }
    )

    // Every number B sends stamps the entry as changed just now, and neither device may take that for a status the
    // reader chose there.
    it.each(cases(["A has both switches on", "A turns them on in between"] as const))(
        "what is read and set on a device that sends numbers only gets its status through the other one ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const list = server.account("A", "reader")
            server.account("B", "reader")
            server.totals.set(4, FINISHED)
            server.change(list, 1, { progress: 9, status: "CURRENT" })
            server.change(list, 2, { progress: 0, status: "PLANNING" })
            server.change(list, 3, { progress: 9, status: "CURRENT" })
            server.change(list, 4, { progress: FINISHED, status: "COMPLETED" })
            for (const entry of list.values()) entry.updatedAt -= 100_000
            const ended = { status: "completed", latestChapterNumber: FINISHED } as const
            const { lastReadChapterNumber: _number, lastReadAt: _at, ...planned } = row("begun", 2)
            const [a, b] = await startWith(
                row("read-to-the-end", 1, ended),
                planned as LibraryManga,
                row("paused", 3),
                row("read-again", 4, { ...ended, lastReadChapterNumber: FINISHED })
            )
            const both = { statusPush: true, statusPull: true }
            link(a, timing === "A has both switches on" ? both : {})
            link(b, {})

            const edits: Record<string, () => Promise<unknown>> = {
                "read to the end": () => on(b, () => readHere("read-to-the-end", FINISHED)),
                begun: () => on(b, () => readHere("begun", 3)),
                "read and paused": () =>
                    on(b, async () => {
                        await readHere("paused", 12)
                        tick()
                        await titles.setReadingStatus("paused", "paused")
                    }),
                "read again": async () => server.change(list, 4, { status: "REPEATING" }),
                "both switches": async () => {
                    const held = kept.get(a)!
                    kept.set(a, { ...held, config: { ...(held.config as object), ...both } })
                }
            }
            const syncs = ["A", "B", "A", "B", "A part", "B part", "A part", "B part", "A part", "B part"]
            const cut = () => ({ requests: Math.floor(random() * 14), how: "update" as const })
            for (const step of shuffle([...Object.keys(edits), ...syncs], random)) {
                tick()
                if (edits[step]) await edits[step]()
                else if (step.endsWith("part")) await part(step === "A part" ? a : b, cut())
                else await sync(step === "A" ? a : b)
            }
            for (let round = 0; round < 2; round++) {
                await converge(a, b)
                for (const device of [b, a]) await finish(device)
            }
            await converge(a, b)

            expect([...list].map(([id, e]) => [id, e.progress, e.status])).toEqual([
                [1, FINISHED, "COMPLETED"],
                [2, 3, "CURRENT"],
                [3, 12, "PAUSED"],
                [4, FINISHED, "REPEATING"]
            ])
            for (const device of [a, b]) {
                const statuses = device.manga.filter(m => m.readingStatus).map(m => [m.id, m.readingStatus])
                expect(statuses, device.name).toEqual([["paused", "paused"]])
                await settled(device)
            }
        }
    )

    it("a pause set on B lasts, although A sends an earlier chapter to AniList before it heard of the pause", async () => {
        const list = server.account("A", "reader")
        server.account("B", "reader")
        server.change(list, 7, { progress: 9, status: "CURRENT" })
        const [a, b] = await startWith(row("t", 7))
        for (const device of [a, b]) link(device, { statusPush: true, statusPull: true })
        for (const device of [a, b]) await finish(device)

        await on(a, () => readHere("t", 20))
        tick()
        await on(b, () => titles.setReadingStatus("t", "paused"))
        tick()
        await finish(a)
        expect(list.get(7)?.progress).toBe(20)
        await converge(a, b)
        for (const device of [a, b]) await finish(device)
        await converge(a, b)
        expect([...a.manga, ...b.manga].map(m => m.readingStatus)).toEqual(["paused", "paused"])
        expect(list.get(7)).toMatchObject({ progress: 20, status: "PAUSED" })
    })

    describe("an automatic sync on a device that was off while the reader changed a status on the other one", () => {
        const HOUR = 3_600_000
        const later = (ms: number) => vi.setSystemTime(Date.now() + ms)
        // What a browser that forgets its alarms does in its first hours: it sets them, and they go off in turn.
        const startBrowser = async () => {
            await fakeBrowser.alarms.clearAll()
            const made = new Map<string, number>()
            const create = vi
                .spyOn(fakeBrowser.alarms, "create")
                .mockImplementation(
                    (async (
                        name: string,
                        { delayInMinutes, periodInMinutes }: { delayInMinutes?: number; periodInMinutes: number }
                    ) => void made.set(name, delayInMinutes ?? periodInMinutes)) as never
                )
            await configureAccountAlarm()
            await configureAniListAlarm()
            expect([...made.keys()].sort()).toEqual(["account-sync", anilistAlarmName].sort())
            const started = Date.now()
            for (const [name, minutes] of [...made].sort(([, x], [, y]) => x - y)) {
                vi.setSystemTime(Math.max(Date.now(), started + minutes * 60_000))
                if (name === anilistAlarmName) await runDueAniListSync()
                else await runAccountSync()
            }
            create.mockRestore()
        }
        // Both devices and AniList have title "t" as `was`. In the evening B is closed, and A makes it `now`.
        async function evening(was: "paused" | "dropped", now: "paused" | "dropped", halfway: boolean) {
            const list = server.account("A", "reader")
            server.account("B", "reader")
            for (const id of [1, 2, 7]) server.change(list, id, { progress: 9, status: "CURRENT" })
            const [a, b] = await startWith(
                row("one", 1),
                row("two", 2),
                row("t", 7, { lastReadAt: Date.now() - 20_000_000 })
            )
            link(a, { statusPush: true, statusPull: true })
            link(b, { statusPush: true })
            await on(b, () => titles.setReadingStatus("t", was))
            await converge(a, b)
            for (const device of [b, a]) await finish(device)
            await converge(a, b)
            expect(list.get(7)?.status).toBe(was.toUpperCase())

            later(4 * HOUR)
            if (halfway) expect(await part(b, { requests: 1, how: "update" })).toMatchObject({ total: 3 })
            later(HOUR)
            await on(a, () => titles.setReadingStatus("t", now))
            await sync(a)
            await finish(a)
            expect(list.get(7)?.status).toBe(now.toUpperCase())
            later(10 * HOUR)
            return { a, b, list }
        }

        const CHANGES = [
            ["paused", "dropped"],
            ["dropped", "paused"]
        ] as const
        it.each(CHANGES.flatMap(([was, now]) => [false, true].map(halfway => ({ was, now, halfway }))))(
            "$was made $now is not sent back (a sync was halfway: $halfway)",
            async ({ was, now, halfway }) => {
                const { a, b, list } = await evening(was, now, halfway)
                await part(b, undefined, undefined, startBrowser)
                expect(list.get(7)?.status, "after the start").toBe(now.toUpperCase())

                await converge(a, b)
                for (const device of [a, b]) await finish(device)
                await converge(a, b)
                expect(list.get(7)?.status).toBe(now.toUpperCase())
                for (const device of [a, b]) {
                    expect(device.manga.find(m => m.id === "t")?.readingStatus, device.name).toBe(now)
                    await settled(device)
                }
            }
        )

        it("waits for the account sync that already runs, as when both alarms go off at once", async () => {
            const { b, list } = await evening("paused", "dropped", false)
            const answers = fetchMock.getMockImplementation()!
            fetchMock.mockImplementation(async (input, init) => {
                const isSlow = !String(input).startsWith("https://graphql.anilist.co")
                for (let i = 0; isSlow && i < 300; i++) await new Promise(resolve => setImmediate(resolve))
                return answers(input, init)
            })
            await part(b, undefined, undefined, () => Promise.all([runAccountSync(), runDueAniListSync()]))
            expect(list.get(7)?.status).toBe("DROPPED")
        })

        it.each(["is down", "never answers"])("syncs all the same when the account server %s", async how => {
            const { b } = await evening("paused", "dropped", false)
            const before = server.requests.length
            const answers = fetchMock.getMockImplementation()!
            let giveUp = () => {}
            const silence = new Promise<never>((_, reject) => (giveUp = () => reject(new TypeError("Failed to fetch"))))
            silence.catch(() => {})
            fetchMock.mockImplementation(async (input, init) => {
                if (String(input).startsWith("https://graphql.anilist.co")) return answers(input, init)
                return how === "is down" ? json({ error: "bad gateway" }, 502) : silence
            })
            const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
                const controller = new AbortController()
                setImmediate(() => controller.abort())
                return controller.signal
            })
            await part(b, undefined, undefined, async () => {
                await runDueAniListSync()
                timeout.mockRestore()
                giveUp()
                await hearOtherDevices()
            })
            expect(server.requests.length).toBeGreaterThan(before)
            const { round, lastSyncAt } = kept.get(b)!.config as { round?: unknown; lastSyncAt: number }
            expect(round).toBeUndefined()
            expect(lastSyncAt).toBeGreaterThan(Date.now() - HOUR)
        })
    })

    it("an AniList that is down for hours is no reason to ask the account server at every try", async () => {
        server.account("A", "reader")
        const [a] = await startWith(row("t", 7))
        link(a, { statusPush: true, statusPull: true })
        const asked = () =>
            fetchMock.mock.calls.filter(([url, init]) => String(url).includes("/api/sync/v2") && !init?.body).length
        vi.setSystemTime(Date.now() + 4 * 3_600_000)
        const before = asked()
        const end = Date.now() + 10 * 3_600_000
        let tries = 0
        for (; Date.now() < end; tries++) await part(a, { requests: 0, how: "silent" }, undefined, runDueAniListSync)
        expect(tries).toBeGreaterThan(50)
        // No more often than the account's own alarm does.
        expect(asked() - before).toBeLessThanOrEqual(20)
    })

    // B still knows the title's entry from its last sync, and is the first to find it gone.
    describe("an entry that is gone from AniList, but not because the reader took the title off", () => {
        async function known(id = "t") {
            const list = server.account("A", "reader")
            server.account("B", "reader")
            server.otherNames.set(7, "Title t")
            for (const media of [1, 7]) server.change(list, media, { progress: 9, status: "CURRENT" })
            const [a, b] = await startWith(row("one", 1), row(id, 7, { title: "Title t" }))
            for (const device of [a, b]) link(device, { syncMembership: true })
            for (const device of [a, b]) await finish(device)
            await converge(a, b)
            vi.setSystemTime(Date.now() + 3_600_000)
            return { a, b, list }
        }
        const statuses = (...devices: Device[]) => devices.map(d => d.manga.map(m => [m.id, m.readingStatus]))

        it("removed on A and added again there from another site: B does not mark it dropped", async () => {
            const { a, b, list } = await known()
            await part(a, undefined, undefined, async () => {
                await removeHere("t")
                await vi.waitFor(() => expect(list.has(7)).toBe(false))
                await new Promise(resolve => setImmediate(resolve))
            })
            await on(a, () => db.manga.put(row("again", 7, { sourceId: "other", lastReadChapterNumber: 12 })))
            await converge(a, b)
            await finish(b)
            await converge(a, b)
            const all = [
                ["again", undefined],
                ["one", undefined]
            ]
            expect(statuses(a, b)).toEqual([all, all])
            expect(list.get(7)).toMatchObject({ progress: 12, status: "CURRENT" })
        })

        // Until the network was not asked for a while. An AniList entry goes some time after its title was removed.
        async function idle() {
            for (let turns = 0, asked = 0; turns < 1000; turns++) {
                if (fetchMock.mock.calls.length > asked) turns = 0
                asked = fetchMock.mock.calls.length
                await new Promise(resolve => setImmediate(resolve))
            }
        }
        // A step on a device and all it starts there.
        const step = (device: Device, run: () => Promise<unknown>, { aniListDown = false } = {}) =>
            part(device, aniListDown ? { requests: 0, how: "silent" } : undefined, undefined, async () => {
                await run()
                await idle()
            })
        // The app's own Add, which does not know the title's AniList id, and a chapter read there.
        async function addHere(site: string) {
            tick()
            const mangaUrl = `https://${site}.example/manga/t`
            const request = { type: "library:add", sourceId: site, sourceMangaId: "t", mangaUrl, title: "Title t" }
            await libraryHandlers["library:add"]!(request as never, ctx)
            await readHere(`${site}:manga:t`, 12)
        }
        const gone = (a: Device, b: Device, list: Map<number, unknown>) => {
            const onlyOne = [["one", undefined]]
            expect(statuses(a, b)).toEqual([onlyOne, onlyOne])
            expect([...account.live().keys()]).toEqual(["one"])
            expect([...list.keys()]).toEqual([1])
        }

        it.each(["hears of it at once", "is down until B has synced with AniList"])(
            "removed on A while the account %s: it does not come back as dropped by B",
            async how => {
                const { a, b, list } = await known()
                const answers = fetchMock.getMockImplementation()!
                if (how.startsWith("is down")) {
                    fetchMock.mockImplementation(async (input, init) =>
                        String(input).includes("/api/sync") ? json({ error: "bad gateway" }, 502) : answers(input, init)
                    )
                }
                await step(a, () => removeHere("t"))
                vi.setSystemTime(Date.now() + 300_000)
                await step(b, runAniListSync)
                fetchMock.mockImplementation(answers)
                for (const device of [b, a, b, a]) await step(device, runAccountSync)
                for (const device of [a, b]) await finish(device)
                for (const device of [a, b]) await step(device, runAccountSync)
                gone(a, b, list)
            }
        )

        it.each([
            ["asks the account, and does not drop it", false, []],
            ["cannot ask the account, and leaves it as it is until it hears of that", true, [["t", undefined]]]
        ])("removed on A while a sync of B is halfway: B %s", async (_, down, there) => {
            const { a, b, list } = await known()
            const answers = fetchMock.getMockImplementation()!
            await part(b, { requests: 99, how: "silent" }, async () => {
                const at = Date.now()
                account.apply([{ clientId: "t", title: "t", normalizedTitle: "t", deleted: true, clientUpdatedAt: at }])
                list.delete(7)
                if (down) {
                    fetchMock.mockImplementation(async (input, init) =>
                        String(input).includes("/api/sync") ? json({ error: "bad gateway" }, 502) : answers(input, init)
                    )
                }
            })
            fetchMock.mockImplementation(answers)
            expect(statuses(b)).toEqual([[["one", undefined], ...there]])
            await converge(b, a)
            for (const device of [a, b]) await finish(device)
            await converge(a, b)
            gone(a, b, list)
        })

        // Invariant 3, for AniList too: both sides sync whenever their alarms go off, and the account can be out of
        // reach at any time.
        it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
            "removed on A: it is gone everywhere in the end, whoever syncs when (seed %i)",
            async seed => {
                const random = rng(seed)
                const { a, b, list } = await known()
                const answers = fetchMock.getMockImplementation()!
                let down = false
                fetchMock.mockImplementation(async (input, init) =>
                    down && String(input).includes("/api/sync")
                        ? json({ error: "bad gateway" }, 502)
                        : answers(input, init)
                )
                const steps: Record<string, () => Promise<unknown>> = {
                    "A removes it": () => step(a, () => removeHere("t")),
                    "the account goes down": async () => (down = true),
                    "the account is back": async () => (down = false),
                    "account sync of A": () => step(a, runAccountSync),
                    "account sync of B": () => step(b, runAccountSync),
                    "AniList sync of A": () => step(a, runAniListSync),
                    "AniList sync of B": () => step(b, runAniListSync),
                    "AniList sync of B by its alarm": () => step(b, runDueAniListSync)
                }
                const order = shuffle([...Object.keys(steps), "AniList sync of B", "account sync of B"], random)
                for (const name of order) {
                    vi.setSystemTime(Date.now() + 60_000 * (1 + Math.floor(random() * 90)))
                    await steps[name]!()
                }
                down = false
                for (let round = 0; round < 2; round++) {
                    for (const device of [b, a, b, a]) await step(device, runAccountSync)
                    for (const device of [a, b]) await finish(device)
                }
                for (const device of [a, b, a]) await step(device, runAccountSync)
                gone(a, b, list)
                for (const device of [a, b]) await settled(device)
            }
        )

        const there = (a: Device, b: Device, list: Map<number, unknown>, id: string) => {
            const both = ["one", id].sort()
            const reading = both.map(held => [held, undefined])
            expect(statuses(a, b)).toEqual([reading, reading])
            expect([...account.live().keys()].sort()).toEqual(both)
            expect(list.get(7)).toMatchObject({ progress: 12, status: "CURRENT" })
        }

        it("added again on B while its entry waits on A for AniList: it stays, also when A does not know yet", async () => {
            const { a, b, list } = await known()
            await step(a, () => removeHere("t"), { aniListDown: true })
            vi.setSystemTime(Date.now() + 300_000)
            await step(b, runAccountSync)
            await step(b, () => addHere("other"))
            await step(b, runAccountSync)
            await step(b, runAniListSync)
            vi.setSystemTime(Date.now() + 300_000)
            await step(a, runAniListSync)
            expect(list.has(7)).toBe(true)
            await finish(b)
            for (const device of [b, a, b, a]) await step(device, runAccountSync)
            there(a, b, list, "other:manga:t")
        })

        it("removed on A and added again there, which only the account knows: B asks it before it drops the title", async () => {
            const { a, b, list } = await known("demo:manga:t")
            await step(a, () => removeHere("demo:manga:t"))
            expect(list.has(7)).toBe(false)
            vi.setSystemTime(Date.now() + 300_000)
            await step(a, () => addHere("demo"), { aniListDown: true })
            await step(a, runAccountSync)
            vi.setSystemTime(Date.now() + 300_000)
            await step(b, runAniListSync)
            for (const device of [b, a, b, a]) await step(device, runAccountSync)
            for (const device of [b, a]) await finish(device)
            for (const device of [a, b, a]) await step(device, runAccountSync)
            there(a, b, list, "demo:manga:t")
        })

        it.each(["demo", "other"])(
            "removed on B and added again from %s while a sync of A is halfway: A does not mark it dropped",
            async site => {
                const { a, b, list } = await known("demo:manga:t")
                // A has the list, with the title on it, and got no further.
                expect(await part(a, { requests: 2, how: "busy" })).toMatchObject({ done: 0 })
                vi.setSystemTime(Date.now() + 300_000)
                await step(b, () => removeHere("demo:manga:t"))
                expect(list.has(7)).toBe(false)
                vi.setSystemTime(Date.now() + 300_000)
                await step(b, () => addHere(site), { aniListDown: true })
                await step(b, runAccountSync)
                await step(a, runAccountSync)
                await finish(a)
                for (const device of [a, b, a]) await step(device, runAccountSync)
                await finish(b)
                for (const device of [b, a, b]) await step(device, runAccountSync)
                there(a, b, list, `${site}:manga:t`)
            }
        )

        // The account and AniList can be out of reach at any time, so the entry of the removed title can still wait to go
        // when the title is back, with or without another device having synced since.
        it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
            "removed on A and added again there: it is no dropped title in the end, whoever syncs when (seed %i)",
            async seed => {
                const random = rng(seed)
                const site = seed % 2 === 0 ? "demo" : "other"
                const { a, b, list } = await known("demo:manga:t")
                const answers = fetchMock.getMockImplementation()!
                let accountDown = false
                let aniListDown = random() < 0.5
                fetchMock.mockImplementation(async (input, init) =>
                    accountDown && String(input).includes("/api/sync")
                        ? json({ error: "bad gateway" }, 502)
                        : answers(input, init)
                )
                const act = (device: Device, run: () => Promise<unknown>) => () =>
                    step(device, run, { aniListDown: aniListDown && device === a })
                const changes = [act(a, () => removeHere("demo:manga:t")), act(a, () => addHere(site))]
                const change = () => changes.shift()!()
                const steps: Record<string, () => Promise<unknown>> = {
                    "A removes it": change,
                    "A adds it again": change,
                    "the account goes down": async () => (accountDown = true),
                    "the account is back": async () => (accountDown = false),
                    "A cannot reach AniList": async () => (aniListDown = true),
                    "A reaches AniList": async () => (aniListDown = false),
                    "account sync of A": act(a, runAccountSync),
                    "account sync of B": act(b, runAccountSync),
                    "AniList sync of A": act(a, runAniListSync),
                    "AniList sync of B": act(b, runAniListSync)
                }
                const order = shuffle([...Object.keys(steps), ...Object.keys(steps).slice(-4)], random)
                for (const name of order) {
                    vi.setSystemTime(Date.now() + 60_000 * (1 + Math.floor(random() * 90)))
                    await steps[name]!()
                }
                accountDown = aniListDown = false
                for (let round = 0; round < 2; round++) {
                    for (const device of [b, a, b, a]) await step(device, runAccountSync)
                    for (const device of shuffle([a, b], random)) await finish(device)
                }
                for (const device of [a, b, a]) await step(device, runAccountSync)
                there(a, b, list, `${site}:manga:t`)
                for (const device of [a, b]) await settled(device)
            }
        )

        it("marked dropped, and set back to Reading on A: B does not drop it again", async () => {
            const { a, b, list } = await known()
            list.delete(7)
            await finish(a)
            await converge(a, b)
            const dropped = [
                ["one", undefined],
                ["t", "dropped"]
            ]
            expect(statuses(a, b)).toEqual([dropped, dropped])

            vi.setSystemTime(Date.now() + 3_600_000)
            await on(a, () => titles.setReadingStatus("t", undefined))
            await converge(a, b)
            await finish(b)
            await converge(a, b)
            const back = [
                ["one", undefined],
                ["t", undefined]
            ]
            expect(statuses(a, b)).toEqual([back, back])
            expect(list.has(7)).toBe(true)
        })
    })
})
