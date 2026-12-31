import {
    SEEDS,
    account,
    applyUpdateCheckResult,
    backupWindow,
    buildPatch,
    cases,
    chapterUrl,
    clearHere,
    converge,
    createBackup,
    ctx,
    dataSyncSettingsHandlers,
    db,
    exportDatabase,
    fetchMock,
    findSource,
    getTombstones,
    importHandlers,
    json,
    libraryHandlers,
    listChaptersForSource,
    newDevice,
    on,
    rateHere,
    readHere,
    relinkHere,
    removeHere,
    repairSiteWideStubs,
    resolveChapterUrl,
    rng,
    runAccountSync,
    serve,
    setMangaNote,
    settled,
    shuffle,
    startNewAccount,
    startWith,
    sync,
    tick,
    title,
    titles,
    toSyncItem,
    type Device
} from "../../test-support/two-devices"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { Item, Row } from "../../test-support/fake-account"
import type { LibraryManga } from "../../core/db/database"

describe("two devices, shuffled orders", () => {
    // A reads on while its push is on the network and the account holds back the number it sent, because B had
    // read further. Invariant 1 (no reader value lost) and 7 (convergence): the highest chapter read anywhere,
    // with its own link, ends on the account and on both devices.
    it.each(
        cases(["held during A push", "adjusted during A push", "held after A sync", "adjusted after A sync"] as const)
    )(
        "a chapter read during a push survives a held or adjusted answer ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(
                title("t", { lastReadChapterNumber: 5, lastReadChapterUrl: chapterUrl("t", 5) })
            )

            // B reads to 9 and pushes it while A's push is on the network, as B would send it.
            let bPatch: Item | undefined
            const bReads = async () => {
                await on(b, async () => {
                    await readHere("t", 9)
                    const row = (await db.manga.get("t"))!
                    bPatch = buildPatch(toSyncItem(row), (await db.syncShadow.get("t"))!, Date.now()) as unknown as Item
                })
            }
            const bFirst = random() < 0.5
            if (bFirst) await bReads()
            await on(a, () => readHere("t", 6))
            if (!bFirst) await bReads()
            // With another field changed the account takes the row and adjusts the number. With the number all it
            // sent, it holds the whole row back.
            if (timing.startsWith("adjusted")) await on(a, () => rateHere("t", 4))

            account.duringNextPush = async () => {
                account.apply([bPatch!])
                if (timing.endsWith("during A push")) await readHere("t", 15)
            }
            await sync(a)
            const answer = account.answers.at(-1)!
            if (timing.startsWith("held"))
                expect(answer.rejected).toContainEqual(expect.objectContaining({ reason: "held" }))
            else expect(answer.adjusted?.[0]?.fields).toContain("lastReadChapterNumber")
            if (timing.endsWith("after A sync")) await on(a, () => readHere("t", 15))

            for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
            await converge(a, b)

            const server = account.rows.get("t")!
            expect(server).toMatchObject({ lastReadChapterNumber: 15, lastReadChapterUrl: chapterUrl("t", 15) })
            for (const device of [a, b]) {
                expect(
                    device.manga.find(m => m.id === "t"),
                    device.name
                ).toMatchObject({
                    lastReadChapterNumber: 15,
                    lastReadChapterUrl: chapterUrl("t", 15)
                })
                await settled(device)
            }
        }
    )

    // A removes a title before its sync, while its push of other rows is on the network, or between syncs, while
    // both devices edit other titles and B removes one of its own. Invariant 3 (removals stick), 1 and 7.
    it.each(cases(["before A sync", "during A push", "between syncs"] as const))(
        "a removal made at any point of a sync reaches the account and the other device ($timing, seed $seed)",
        async ({ timing: removeX, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(title("x"), title("y"), title("z"), title("w"))

            const steps = shuffle(
                [
                    "A rates y",
                    "B rates z",
                    "B removes w",
                    "A syncs",
                    "B syncs",
                    ...(removeX === "between syncs" ? ["A removes x"] : [])
                ],
                random
            )
            let pushHookSet = false
            for (const step of steps) {
                if (step === "A rates y") await on(a, () => rateHere("y", 3))
                else if (step === "B rates z") await on(b, () => rateHere("z", 5))
                else if (step === "B removes w") await on(b, () => removeHere("w"))
                else if (step === "A removes x") await on(a, () => removeHere("x"))
                else if (step === "A syncs") {
                    if (removeX === "before A sync" && !pushHookSet) await on(a, () => removeHere("x"))
                    if (removeX === "during A push" && !pushHookSet) {
                        // A push only runs with something to send.
                        await on(a, () => rateHere("y", 3))
                        account.duringNextPush = () => removeHere("x")
                    }
                    pushHookSet = true
                    await sync(a)
                } else await sync(b)
            }
            await converge(a, b)

            expect([...account.live().keys()].sort()).toEqual(["y", "z"])
            for (const device of [a, b]) {
                expect(device.manga.map(m => m.id).sort(), device.name).toEqual(["y", "z"])
                expect(device.manga.find(m => m.id === "y")?.rating, device.name).toBe(3)
                expect(device.manga.find(m => m.id === "z")?.rating, device.name).toBe(5)
                await settled(device)
            }
        }
    )

    // B removes a title and A, not yet knowing, merges a copy into it a moment later. Owner ruling: the merge keeps
    // the title, as a relink does, whether the removal reaches A on its pull, meets A's push on the account, or
    // arrives after A has pushed. Invariant 1 (the merged copy's reading and rating are not lost) and 7.
    it.each(cases(["B syncs first", "B removal during A push", "A syncs first"] as const))(
        "a merge onto a title another device removed keeps the merged title everywhere ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(
                title("p"),
                title("l", { lastReadChapterNumber: 7, lastReadChapterUrl: chapterUrl("l", 7), rating: 4 }),
                title("x")
            )

            await on(b, () => removeHere("p"))
            const removedAt = Date.now()
            tick()
            await on(a, () =>
                libraryHandlers["library:merge"]!(
                    { type: "library:merge", primaryId: "p", loserIds: ["l"] } as never,
                    ctx
                )
            )
            for (const step of shuffle(["A rates x", "B rates x"], random)) {
                await on(step === "A rates x" ? a : b, () => rateHere("x", step === "A rates x" ? 2 : 3))
            }

            if (timing === "B syncs first") {
                await sync(b)
                await sync(a)
            } else if (timing === "A syncs first") {
                await sync(a)
                await sync(b)
            } else {
                account.duringNextPush = async () => {
                    account.apply([
                        { clientId: "p", title: "p", normalizedTitle: "p", deleted: true, clientUpdatedAt: removedAt }
                    ])
                }
                await sync(a)
                await sync(b)
            }
            await converge(a, b)

            expect([...account.live().keys()].sort()).toEqual(["p", "x"])
            for (const device of [a, b]) {
                expect(device.manga.map(m => m.id).sort(), device.name).toEqual(["p", "x"])
                expect(
                    device.manga.find(m => m.id === "p"),
                    device.name
                ).toMatchObject({
                    lastReadChapterNumber: 7,
                    rating: 4
                })
                await settled(device)
            }
        }
    )

    // B reads a title further, then A removes it, adds it again and merges an older copy into it. The merge keeps
    // the copies' earlier add time, but the placement makes it a re-add: the removal goes first and the title starts
    // over at the placement. Invariant 3 (B's reading from before the removal does not come back), 1 and 7. B's read
    // reaches the account before the removal is made, or after A has synced; a patch is clocked when it is sent, so a
    // read sent after the removal was made but before it reached the account is newer than it there by design.
    it.each(cases(["B synced before the removal", "B syncs after A"] as const))(
        "a title removed, added again and merged with an older copy starts over everywhere ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(
                title("p", { lastReadChapterNumber: 5, lastReadChapterUrl: chapterUrl("p", 5) }),
                title("l", { lastReadChapterNumber: 3, lastReadChapterUrl: chapterUrl("l", 3) }),
                title("x")
            )

            await on(b, () => readHere("p", 60))
            if (timing === "B synced before the removal") await sync(b)
            await on(a, async () => {
                await removeHere("p")
                tick()
                await db.manga.put(title("p"))
                tick()
                await libraryHandlers["library:merge"]!(
                    { type: "library:merge", primaryId: "p", loserIds: ["l"] } as never,
                    ctx
                )
            })
            for (const step of shuffle(["A rates x", "B rates x"], random)) {
                await on(step === "A rates x" ? a : b, () => rateHere("x", step === "A rates x" ? 2 : 3))
            }
            for (const device of timing === "B syncs after A" ? [a, b] : shuffle([a, b], random)) await sync(device)
            await converge(a, b)

            expect([...account.live().keys()].sort()).toEqual(["p", "x"])
            expect(account.rows.get("p")).toMatchObject({ lastReadChapterNumber: 3 })
            for (const device of [a, b]) {
                expect(device.manga.map(m => m.id).sort(), device.name).toEqual(["p", "x"])
                // Nothing lists the chapter at the address of "p", and the one of "l" is gone with it.
                const kept = device.manga.find(m => m.id === "p")
                expect(kept, device.name).toMatchObject({ lastReadChapterNumber: 3 })
                expect(kept!.lastReadChapterUrl, device.name).toBeUndefined()
                await settled(device)
            }
        }
    )

    // Three devices hold a title. C reads it further and has not synced, B removes it, and A, not yet knowing, moves
    // another copy onto it a moment after the removal: a merge into it, or a relink onto it. Owner ruling: the moved
    // title stays, and C's reading from before the removal does not come back with it.
    async function moveOntoRemoved(timing: string, seed: number) {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const relink = timing.startsWith("relink")
        const target = relink ? "other:manga:n" : "p"
        const [a, b] = await startWith(
            title(target, {
                ...(relink ? { sourceId: "other" } : {}),
                lastReadChapterNumber: 5,
                lastReadChapterUrl: chapterUrl(target, 5)
            }),
            title("l", { lastReadChapterNumber: 7, lastReadChapterUrl: chapterUrl("l", 7), rating: 4 }),
            title("x")
        )
        const c = newDevice("C")
        await sync(c)

        await on(c, () => readHere(target, 60))
        const removedAt = await on(b, async () => {
            await removeHere(target)
            return (await getTombstones())[target]!
        })
        tick()
        const moved = await on(a, async () => {
            if (relink) {
                await relinkHere("l")
            } else {
                await libraryHandlers["library:merge"]!(
                    { type: "library:merge", primaryId: target, loserIds: ["l"] } as never,
                    ctx
                )
            }
            return (await db.manga.get(target))!
        })
        for (const step of shuffle(["A rates x", "C rates x"], random)) {
            await on(step === "A rates x" ? a : c, () => rateHere("x", step === "A rates x" ? 2 : 3))
        }

        for (const device of timing.endsWith("A syncs first") ? [a, b] : [b, a]) await sync(device)
        await sync(c)
        for (const device of [a, b, c, a, b, c]) await sync(device)

        const read = moved.lastReadChapterNumber
        expect(read).not.toBe(60)
        expect([...account.live().keys()].sort()).toEqual([target, "x"].sort())
        expect(account.rows.get(target)).toMatchObject({ lastReadChapterNumber: read, rating: 4 })
        expect(account.rows.get(target)?.["progressResetAt"]).toBeGreaterThanOrEqual(removedAt)
        for (const device of [a, b, c]) {
            expect(device.manga.map(m => m.id).sort(), device.name).toEqual([target, "x"].sort())
            expect(
                device.manga.find(m => m.id === target),
                device.name
            ).toMatchObject({
                lastReadChapterNumber: read,
                rating: 4
            })
            await settled(device)
        }
    }

    it.each(cases(["merge, B syncs first", "relink, B syncs first"] as const))(
        "a title moved onto one another device removed keeps the move, without a third device's older reading ($timing, seed $seed)",
        ({ timing, seed }) => moveOntoRemoved(timing, seed)
    )

    // WEEB-77: merge or relink onto a title another device removed is order-dependent with three devices. When the
    // moved row reaches the account before the removal, the removal is refused as stale and no fresh start is
    // stamped, so C's reading from before the removal (60) wins. A fix must not reset titles on every refused
    // removal: see the plain-edit tests below.
    it.fails.each(cases(["merge, A syncs first", "relink, A syncs first"] as const))(
        "a title moved onto one another device removed ends the same when the move reaches the account first ($timing, seed $seed)",
        ({ timing, seed }) => moveOntoRemoved(timing, seed)
    )

    // A plain edit on A after B's removal (a rating, or a background update check) that reaches the account first
    // keeps the title, and nobody put it back: C's reading (60) must survive. Guards a WEEB-77 fix that resets a title
    // on any refused removal.
    async function plainEditAfterRemoval(timing: "A syncs first" | "B syncs first", edit: "rating" | "update check") {
        const [a, b] = await startWith(
            title("t", { lastReadChapterNumber: 5, lastReadChapterUrl: chapterUrl("t", 5) }),
            title("x")
        )
        const c = newDevice("C")
        await sync(c)
        await on(c, () => readHere("t", 60))
        await on(b, () => removeHere("t"))
        tick()
        await on(a, async () => {
            if (edit === "rating") return rateHere("t", 2)
            tick()
            const listed = {
                id: "demo:chapter:t:6",
                mangaId: "t",
                sourceId: "demo",
                title: "Ch 6",
                url: chapterUrl("t", 6),
                sortKey: 6
            }
            await applyUpdateCheckResult({
                mangaId: "t",
                chapters: [listed],
                latest: listed,
                previousLatestChapterId: undefined,
                previousLatestChapterNumber: undefined
            })
        })
        for (const device of timing === "A syncs first" ? [a, b] : [b, a]) await sync(device)
        await sync(c)
        for (const device of [a, b, c, a, b, c]) await sync(device)
        return { c, row: account.rows.get("t") }
    }

    it.each(["rating", "update check"] as const)(
        "a plain %s on another device after a removal, reaching the account first, keeps a third device's reading",
        async edit => {
            const { c, row } = await plainEditAfterRemoval("A syncs first", edit)
            expect(row?.deleted).toBe(false)
            expect({ reset: row?.["progressResetAt"] ?? null, read: row?.["lastReadChapterNumber"] }).toEqual({
                reset: null,
                read: 60
            })
            expect(c.manga.find(m => m.id === "t")?.lastReadChapterNumber).toBe(60)
        },
        30_000
    )

    // Open, not caused by this branch's moves: a removal and a later plain edit on another device end differently by
    // order. Edit first, the title stays with C's reading; removal first, the edit is refused and the title goes.
    it.fails(
        "a plain rating on another device after a removal ends the same in either order",
        async () => {
            const first = await plainEditAfterRemoval("A syncs first", "rating")
            const outcome = (r: Row | undefined) =>
                r && !r.deleted ? { live: true, read: r["lastReadChapterNumber"] } : { live: false }
            const aFirst = outcome(first.row)
            startNewAccount()
            serve()
            const second = await plainEditAfterRemoval("B syncs first", "rating")
            expect(aFirst).toEqual(outcome(second.row))
        },
        30_000
    )

    // A device puts a removed title back (a merge) and syncs; the remover pulls it, and while the remover's push
    // is on the network the other device reads chapter 70 and its patch reaches the account. That reading is kept.
    it("a chapter read after a removal and synced during the remover's run is kept", async () => {
        const [a, b] = await startWith(
            title("p", { lastReadChapterNumber: 5, lastReadChapterUrl: chapterUrl("p", 5) }),
            title("l", { lastReadChapterNumber: 7, lastReadChapterUrl: chapterUrl("l", 7), rating: 4 }),
            title("other")
        )
        await on(a, () => removeHere("p"))
        // The removal has lost by the time A syncs, so this edit is what A sends.
        await on(a, () => rateHere("other", 2))
        tick()
        await on(b, () =>
            libraryHandlers["library:merge"]!({ type: "library:merge", primaryId: "p", loserIds: ["l"] } as never, ctx)
        )
        await sync(b)
        let bPatch: Item | undefined
        await on(b, async () => {
            await readHere("p", 70)
            const row = (await db.manga.get("p"))!
            bPatch = buildPatch(toSyncItem(row), (await db.syncShadow.get("p"))!, Date.now()) as unknown as Item
        })
        account.duringNextPush = async () => {
            account.apply([bPatch!])
        }
        await sync(a)
        const c = newDevice("C")
        await sync(c)
        expect(account.rows.get("p")?.["lastReadChapterNumber"]).toBe(70)
        expect(c.manga.find(m => m.id === "p")?.lastReadChapterNumber).toBe(70)
    }, 30_000)

    // A clears its library before a sync or while a push of an edit is on the network; B edits titles before or
    // after its pull of the removals. Owner ruling: a clear removes every title everywhere.
    it.each(cases(["before A sync", "during A push"] as const))(
        "a cleared library is removed from the account and the other device ($timing, seed $seed)",
        async ({ timing: clearAt, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(title("x"), title("y"), title("z"))

            const steps = shuffle(["A syncs", "B rates x", "B syncs", "B reads z"], random)
            for (const step of steps) {
                if (step === "B rates x") await on(b, () => rateHere("x", 2))
                else if (step === "B reads z") await on(b, () => readHere("z", 7))
                else if (step === "B syncs") await sync(b)
                else {
                    await on(a, () => rateHere("y", 4))
                    if (clearAt === "before A sync") await on(a, () => clearHere())
                    else account.duringNextPush = () => clearHere()
                    await sync(a)
                }
            }
            await converge(a, b)

            expect([...account.live().keys()]).toEqual([])
            for (const device of [a, b]) {
                expect(device.manga, device.name).toEqual([])
                await settled(device)
            }
        }
    )
})

// WEEB-88. A restore or import puts titles back here after the account took their removal. They come back on the
// account and on every device with what the restore put back, a removal made after the restore still wins, and a
// restore never takes a title off the account (invariants 5 and 7).
describe("a restore or import over removals the account already took", () => {
    const ids = (device: Device) => device.manga.map(m => m.id).sort()
    const live = () => [...account.live().keys()].sort()
    const everywhere = (a: Device, b: Device) => ({ a: ids(a), b: ids(b), account: live() })
    const held = (...titleIds: string[]) => ({ a: titleIds, b: titleIds, account: titleIds })
    async function quiet(a: Device, b: Device) {
        const sent = account.answers.length
        await converge(a, b)
        expect(account.answers.length, "pushes after both devices settled").toBe(sent)
        for (const device of [a, b]) await settled(device)
    }

    type Act = () => Promise<unknown>
    const addHere = async (id: string, extra: Partial<LibraryManga> = {}) => {
        tick()
        await db.manga.put(title(id, { addedAt: Date.now(), updatedAt: Date.now(), ...extra }))
    }
    const fileOf = async (...rows: LibraryManga[]) => {
        const envelope = await exportDatabase()
        return { ...envelope, data: { ...envelope.data, manga: rows } }
    }

    // The newest restore point, kept outside the harness, which does not carry them between steps.
    async function newestPoint(): Promise<Act> {
        const backup = structuredClone((await db.backups.toArray()).at(-1)!)
        return async () => {
            tick()
            await db.backups.put(structuredClone(backup))
            return dataSyncSettingsHandlers["data:backup:restore"]!(
                { type: "data:backup:restore", id: backup.id! } as never,
                ctx
            )
        }
    }
    const importFile = (file: unknown, resolutions: Record<string, string> = {}) => {
        tick()
        return dataSyncSettingsHandlers["data:import"]!(
            { type: "data:import", envelope: structuredClone(file), resolutions } as never,
            ctx
        )
    }
    // A backup from another app, naming one title added there long ago.
    function readerFile(name: string): string {
        const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) + 128, ...varint(Math.floor(n / 128))])
        const bytes = (field: number, body: number[]) => [...varint(field * 8 + 2), ...varint(body.length), ...body]
        const text = (field: number, value: string) => bytes(field, [...new TextEncoder().encode(value)])
        const onAniList = bytes(18, [8, 2, ...varint(2 * 8), ...varint(555), ...varint(100 * 8), ...varint(555)])
        const entry = [
            ...varint(8),
            1,
            ...text(2, "/d"),
            ...text(3, name),
            ...varint(13 * 8),
            ...varint(1.6e12),
            ...onAniList
        ]
        return btoa(String.fromCharCode(...bytes(1, entry)))
    }
    const importReader = (name: string) => {
        tick()
        return importHandlers["import:reader"]!(
            { type: "import:reader", format: "mihon", dataB64: readerFile(name) } as never,
            ctx
        )
    }
    const IMPORTED = "anilist:manga:555"

    const REMOVALS = {
        "Clear library": { gone: ["x", "y"], act: () => clearHere() },
        "removing one title": { gone: ["x"], act: () => removeHere("x") },
        "a merge": {
            gone: ["x"],
            act: () => {
                tick()
                return libraryHandlers["library:merge"]!(
                    { type: "library:merge", primaryId: "y", loserIds: ["x"] } as never,
                    ctx
                )
            }
        }
    }
    const removals = (Object.keys(REMOVALS) as (keyof typeof REMOVALS)[]).flatMap(how =>
        SEEDS.map(seed => ({ how, seed }))
    )

    it.each(removals)("$how, synced, then restored: every title stays (seed $seed)", async ({ how, seed }) => {
        const random = rng(seed)
        const [a, b] = await startWith(
            title("x", { notes: "mine", rating: 5, lastReadChapterNumber: 9, lastReadAt: Date.now() }),
            title("y")
        )
        let restore = async (): Promise<unknown> => undefined
        await on(a, async () => {
            tick()
            await createBackup("auto")
            restore = await newestPoint()
            await REMOVALS[how].act()
        })
        await sync(a)
        for (const gone of REMOVALS[how].gone) expect(live()).not.toContain(gone)
        if (random() < 0.5) await sync(b)
        await on(a, async () => {
            expect(await restore()).toEqual({ manga: 2, chapters: 0, skipped: [] })
            if (random() < 0.5) await restore()
        })
        for (const device of shuffle([a, b, a, b], random)) await sync(device)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
        for (const device of [a, b]) {
            expect(
                device.manga.find(m => m.id === "x"),
                device.name
            ).toMatchObject({
                notes: "mine",
                rating: 5,
                lastReadChapterNumber: 9
            })
        }
        await quiet(a, b)
    })

    it.each(["before", "after"] as const)(
        "a removed title imported from a file %s another device saw the removal stays",
        async when => {
            const [a, b] = await startWith(title("x", { notes: "mine" }), title("y"))
            const file = await on(a, () => exportDatabase())
            await on(a, () => removeHere("x"))
            await sync(a)
            if (when === "after") await sync(b)
            await on(a, () => importFile(file))
            await converge(a, b)
            expect(everywhere(a, b)).toEqual(held("x", "y"))
            expect(b.manga.find(m => m.id === "x")).toMatchObject({ notes: "mine" })
            await quiet(a, b)
        }
    )

    it("a title removed and imported again from another app's backup stays, however old its date there", async () => {
        const [a, b] = await startWith(title("y"))
        await on(a, () => importReader("Imported Title"))
        await converge(a, b)
        await on(a, () => removeHere(IMPORTED))
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("y"))
        await on(a, () => importReader("Imported Title"))
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held(IMPORTED, "y"))
        await quiet(a, b)
    })

    it("restored before the removal went out: another device's edit made meanwhile is kept", async () => {
        const [a, b] = await startWith(title("x", { rating: 2 }), title("y"))
        await on(b, () => rateHere("x", 5))
        await sync(b)
        await on(a, async () => {
            await clearHere()
            const restore = await newestPoint()
            await restore()
            expect(await getTombstones()).toEqual({})
        })
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
        for (const device of [a, b]) expect(device.manga.find(m => m.id === "x")?.rating, device.name).toBe(5)
        await quiet(a, b)
    })

    it("restored while the removal's answer is still missing: the titles stay", async () => {
        const [a, b] = await startWith(title("x", { notes: "mine" }), title("y"))
        let restore = async (): Promise<unknown> => undefined
        await on(a, async () => {
            await clearHere()
            restore = await newestPoint()
        })
        account.loseNextAnswer = true
        tick()
        expect((await on(a, () => runAccountSync())).syncProblem).toBe("failed")
        expect(live()).toEqual([])
        await on(a, restore)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
        await quiet(a, b)
    })

    it("a title removed on another device after the restore stays removed", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        let restore = async (): Promise<unknown> => undefined
        await on(a, async () => {
            await clearHere()
            restore = await newestPoint()
        })
        await converge(a, b)
        await on(a, restore)
        await converge(a, b)
        await on(b, () => removeHere("x"))
        for (const device of [b, a, b]) await sync(device)
        expect(everywhere(a, b)).toEqual(held("y"))
        await quiet(a, b)
    })

    // What another device added is never taken off the account by a restore here.
    it.each(["undone before a sync", "undone after a sync"] as const)(
        "undoing an import leaves a title another device had added itself (%s)",
        async when => {
            const [a, b] = await startWith(title("t"))
            await on(b, () => addHere("n1", { notes: "B's own", rating: 5 }))
            await sync(b)
            let undo: Act = async () => undefined
            await on(a, async () => {
                await importFile(await fileOf(title("t"), title("n1")))
                undo = await newestPoint()
            })
            if (when === "undone after a sync") await converge(a, b)
            await on(a, undo)
            await converge(a, b)
            expect(b.manga.find(m => m.id === "n1")).toMatchObject({ notes: "B's own" })
            expect(everywhere(a, b)).toEqual(held("n1", "t"))
        }
    )

    it.each(["restore", "import merge", "import overwrite"] as const)(
        "a removed title added by hand again survives a %s before the next sync",
        async how => {
            const [a, b] = await startWith(title("x", { notes: "mine" }), title("y"))
            let restore: Act = async () => undefined
            let file: unknown
            await on(a, async () => {
                tick()
                await createBackup("auto")
                restore = await newestPoint()
                file = await exportDatabase()
            })
            await on(a, () => clearHere())
            await converge(a, b)
            expect(live()).toEqual([])
            await on(a, () => addHere("x"))
            if (how === "restore") await on(a, restore)
            else await on(a, () => importFile(file, how === "import overwrite" ? { x: "overwrite" } : {}))
            await converge(a, b)
            expect(everywhere(a, b)).toEqual(held("x", "y"))
        }
    )

    const READ = { rating: 2, lastReadChapterNumber: 9, lastReadAt: 1_700_000_000_000 }
    const heldBy = (devices: Device[]) =>
        devices.map(d => {
            const x = d.manga.find(m => m.id === "x")
            return [x?.rating, x?.notes, x?.lastReadChapterNumber]
        })
    const editOnB = async () => {
        await rateHere("x", 5)
        tick()
        await setMangaNote("x", "from B")
        await readHere("x", 30)
    }

    it.each(SEEDS)(
        "removed, added by hand and restored before a sync: what another device wrote meanwhile stays (seed %i)",
        async seed => {
            const random = rng(seed)
            account.pageSize = 1 + (seed % 3)
            const [a, b] = await startWith(title("x", READ), title("y"))
            const restore = await on(a, async () => {
                tick()
                await createBackup("auto")
                return newestPoint()
            })
            await on(b, editOnB)
            if (random() < 0.7) await sync(b)
            await on(a, () => removeHere("x"))
            await on(a, () => addHere("x"))
            await on(a, restore)
            if (random() < 0.5) await on(a, restore)
            await (random() < 0.5 ? converge(a, b) : converge(b, a))
            await converge(a, b)
            expect(heldBy([a, b])).toEqual([
                [5, "from B", 30],
                [5, "from B", 30]
            ])
            await quiet(a, b)
        }
    )

    it.each(SEEDS.flatMap(seed => (["cut off", "unanswered"] as const).map(push => [push, seed] as const)))(
        "a removal that lost to another device's edit and a push that was %s: later edits still arrive (seed %i)",
        async (push, seed) => {
            const random = rng(seed)
            account.pageSize = 1 + (seed % 3)
            const [a, b] = await startWith(title("x", READ), title("y"))
            await on(b, () => removeHere("x"))
            await on(b, () => rateHere("y", 3))
            await on(a, async () => {
                tick()
                await setMangaNote("x", "from A")
            })
            await sync(a)
            const serve = fetchMock.getMockImplementation()!
            if (push === "unanswered") account.loseNextAnswer = true
            else {
                fetchMock.mockImplementation(async (url, init) =>
                    init?.method === "POST" ? json({ error: "bad gateway" }, 502) : serve(url, init)
                )
            }
            tick()
            expect((await on(b, () => runAccountSync())).syncProblem).toBe("failed")
            fetchMock.mockImplementation(serve)
            account.loseNextAnswer = false
            await on(a, () => readHere("x", 30))
            await (random() < 0.5 ? converge(a, b) : converge(b, a))
            await converge(a, b)
            expect(heldBy([a, b]).map(([, notes, read]) => [notes, read])).toEqual([
                ["from A", 30],
                ["from A", 30]
            ])
            await quiet(a, b)
        }
    )

    it("removed, added by hand and imported before a sync: another device's note and progress stay", async () => {
        const [a, b] = await startWith(title("x", READ), title("y"))
        const file = await on(a, () => exportDatabase())
        await on(b, editOnB)
        await sync(b)
        await on(a, () => removeHere("x"))
        await on(a, () => addHere("x"))
        await on(a, () => importFile(file))
        await converge(a, b)
        for (const [, notes, read] of heldBy([a, b])) expect([notes, read]).toEqual(["from B", 30])
        await quiet(a, b)
    })

    it("removed and added by hand, then restored to a point made after that: it still starts over", async () => {
        const [a, b] = await startWith(title("x", { ...READ, notes: "old" }), title("y"))
        await on(a, () => removeHere("x"))
        await on(a, () => addHere("x"))
        const restore = await on(a, async () => {
            tick()
            await createBackup("auto")
            return newestPoint()
        })
        await on(a, restore)
        await converge(a, b)
        expect(heldBy([a, b])).toEqual([
            [undefined, undefined, undefined],
            [undefined, undefined, undefined]
        ])
        await quiet(a, b)
    })

    it("a title whose copy in the file is skipped still starts over", async () => {
        const [a, b] = await startWith(title("x", { ...READ, notes: "old" }), title("y"))
        const file = await on(a, () => exportDatabase())
        await on(a, () => removeHere("x"))
        await on(a, () => addHere("x"))
        await on(a, () => importFile(file, { x: "skip" }))
        await converge(a, b)
        for (const [rating, notes] of heldBy([a, b])) expect([rating, notes]).toEqual([undefined, undefined])
        await quiet(a, b)
    })

    it.each(["the same device", "another device"] as const)(
        "a point from before a title moved to another site, restored on %s, does not leave it twice",
        async where => {
            const [a, b] = await startWith(title("x"), title("y"))
            const device = where === "the same device" ? a : b
            let restore: Act = async () => undefined
            await on(device, async () => {
                tick()
                await createBackup("auto")
                restore = await newestPoint()
            })
            await on(a, async () => {
                tick()
                await relinkHere("x")
                // The site's own name for it; the other device only has the name to go by.
                if (device === b) await db.manga.update("other:manga:n", { normalizedTitle: "title x" })
            })
            await converge(a, b)
            expect(live()).toEqual(["other:manga:n", "y"])
            for (let again = 0; again < 2; again++) {
                await on(device, restore)
                await converge(a, b)
                expect(everywhere(a, b)).toEqual(held("other:manga:n", "y"))
            }
            await quiet(a, b)
        }
    )

    it("restoring over an unsent move does not lose a title the point never held", async () => {
        const [a, b] = await startWith(title("t"))
        let restore: Act = async () => undefined
        await on(a, async () => {
            tick()
            await createBackup("auto")
            restore = await newestPoint()
        })
        await on(a, () => addHere("n1", { notes: "mine" }))
        await converge(a, b)
        await on(a, async () => {
            tick()
            await relinkHere("n1")
        })
        await on(a, restore)
        await converge(a, b)
        expect(live()).toHaveLength(2)
    })

    it("a point from before a site was added does not leave its title twice", async () => {
        const { promoteDetectedManga } = await import("../../core/repositories/library")
        const { recordTombstone } = await import("./account")
        const at = (source: string) => ({
            sourceId: source,
            sourceMangaId: "s",
            mangaUrl: "https://reader.example/manga/s",
            sourceUrl: "https://reader.example/manga/s/chapter-1"
        })
        const FROM = "detected:reader.example:manga:s"
        const TO = "reader.example:manga:s"
        const [a, b] = await startWith(title(FROM, at("detected:reader.example")), title("y"))
        let restore: Act = async () => undefined
        await on(a, async () => {
            tick()
            await createBackup("auto")
            restore = await newestPoint()
            tick()
            const moves: [string, string][] = []
            await promoteDetectedManga("detected:reader.example", "reader.example", undefined, (f, t) =>
                moves.push([f, t])
            )
            for (const [f, t] of moves) await recordTombstone(f, t)
        })
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held(TO, "y"))
        await on(a, restore)
        await converge(a, b)
        await converge(a, b)
        expect(live()).toHaveLength(2)
    })

    it("a title removed and added again, then restored after the removal's answer was lost, stays", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        let restore: Act = async () => undefined
        await on(a, async () => {
            tick()
            await createBackup("auto")
            restore = await newestPoint()
        })
        await on(a, () => removeHere("x"))
        await on(a, () => addHere("x"))
        account.loseNextAnswer = true
        tick()
        expect((await on(a, () => runAccountSync())).syncProblem).toBe("failed")
        await on(a, restore)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
    })

    async function pointOf(device: Device): Promise<Act> {
        let restore: Act = async () => undefined
        await on(device, async () => {
            tick()
            await createBackup("auto")
            restore = await newestPoint()
        })
        return restore
    }
    const N = "other:manga:n"
    const moveHere = async (id: string) => {
        tick()
        await relinkHere(id)
    }
    const mergeHere = async (primaryId: string, ...loserIds: string[]) => {
        tick()
        await libraryHandlers["library:merge"]!({ type: "library:merge", primaryId, loserIds } as never, ctx)
    }

    it("keeps a restored title whose name another AniList work in the library shares", async () => {
        const same = { title: "Monster", normalizedTitle: "monster" }
        const [a, b] = await startWith(title("x", { ...same, anilistId: 1, notes: "mine" }), title("y"))
        const restore = await pointOf(a)
        await on(a, () => removeHere("x"))
        await converge(a, b)
        await on(a, () => addHere("z", { ...same, anilistId: 2 }))
        await converge(a, b)
        await on(a, restore)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y", "z"))
    })

    it("keeps an imported title whose name another AniList work in the library shares", async () => {
        const same = { title: "Monster", normalizedTitle: "monster" }
        const [a, b] = await startWith(title("x", { ...same, anilistId: 1 }), title("y"))
        const file = await on(a, () => exportDatabase())
        await on(a, () => removeHere("x"))
        await on(a, () => addHere("z", { ...same, anilistId: 2 }))
        await converge(a, b)
        await on(a, () => importFile(file))
        expect(ids(a)).toEqual(["x", "y", "z"])
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y", "z"))
    })

    it.each(["moved onto it", "added by hand, then merged into it"] as const)(
        "a title %s after its removal still starts over when a file made after that is imported",
        async how => {
            const now = Date.now()
            const old = { sourceId: "other", sourceMangaId: "n", notes: "old", lastReadChapterNumber: 50 }
            const [a, b] = await startWith(
                title(N, { ...old, lastReadAt: now - 1e6 }),
                title("x", { notes: "x", lastReadChapterNumber: 9, lastReadAt: now - 1e9, addedAt: now - 1e9 })
            )
            await on(a, () => removeHere(N))
            if (how === "moved onto it") await on(a, () => moveHere("x"))
            else {
                await on(a, () => addHere(N, { sourceId: "other", sourceMangaId: "n" }))
                await on(a, () => mergeHere(N, "x"))
            }
            const file = await on(a, () => exportDatabase())
            await on(a, () => importFile(file))
            await converge(a, b)
            expect(everywhere(a, b)).toEqual(held(N))
            for (const device of [a, b]) {
                const read = device.manga.find(m => m.id === N)
                expect([read?.lastReadChapterNumber, read?.notes]).toEqual([9, "x"])
            }
        }
    )

    it("does not bring back a title moved and then removed here when an unrelated file is imported", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        await on(a, () => moveHere("x"))
        await on(a, () => removeHere(N))
        await on(a, async () => importFile(await fileOf(title("unrelated"))))
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("unrelated", "y"))
    })

    it("does not bring back titles merged and then cleared here when an unrelated file is imported", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        await on(a, () => mergeHere("y", "x"))
        await on(a, () => clearHere())
        await on(a, async () => importFile(await fileOf(title("unrelated"))))
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("unrelated"))
    })

    it("has the series once when its second move was never sent", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        const restore = await pointOf(a)
        await on(a, () => moveHere("x"))
        await converge(a, b)
        expect(live()).toEqual([N, "y"])
        await on(a, async () => {
            await addHere("m")
            await mergeHere("m", N)
        })
        await on(a, restore)
        await converge(a, b)
        const series = live().filter(i => i !== "y")
        expect(series, JSON.stringify(everywhere(a, b))).toHaveLength(1)
    })

    it("has a moved series once after two restores in a row before a sync", async () => {
        const [a, b] = await startWith(title("y"))
        const older = await pointOf(a)
        await on(a, () => addHere("x"))
        const newer = await pointOf(a)
        await converge(a, b)
        await on(a, () => moveHere("x"))
        await converge(a, b)
        expect(live()).toEqual([N, "y"])
        await on(a, older)
        await on(a, newer)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held(N, "y"))
    })

    it("has the series once when another device moved it to a site that spells the name differently", async () => {
        const [a, b] = await startWith(title("x", { workId: "W1" }), title("y"))
        const restore = await pointOf(b)
        await on(a, () => moveHere("x"))
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held(N, "y"))
        const onB = b.manga.find(m => m.id === N)!
        expect(onB.title).toBe("Title x")
        await on(b, restore)
        await converge(a, b)
        expect(everywhere(a, b), `N on B: ${onB.title} / ${onB.normalizedTitle}`).toEqual(held(N, "y"))
    })

    it("keeps the series when its replacement was removed and added again before the restore", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        const restore = await pointOf(a)
        await on(a, () => moveHere("x"))
        await converge(a, b)
        await on(a, () => removeHere(N))
        await on(a, () => addHere(N))
        await on(a, restore)
        await converge(a, b)
        expect(
            live().filter(i => i !== "y"),
            JSON.stringify(everywhere(a, b))
        ).toHaveLength(1)
    })

    it("leaves a title removed and added again on the account when the point does not hold it", async () => {
        const [a, b] = await startWith(title("t"))
        const restore = await pointOf(a)
        await on(a, () => addHere("n1", { notes: "mine" }))
        await converge(a, b)
        await on(a, () => removeHere("n1"))
        await on(a, () => addHere("n1"))
        await on(a, restore)
        await converge(a, b)
        expect(live()).toEqual(["n1", "t"])
    })

    it("keeps a title, notes included, whose unsent merge the restore undoes", async () => {
        const [a, b] = await startWith(title("y"))
        const restore = await pointOf(a)
        await on(a, () => addHere("x", { notes: "mine", rating: 5 }))
        await converge(a, b)
        await on(a, () => mergeHere("y", "x"))
        await on(a, restore)
        await converge(a, b)
        const notes = [...account.live().values()].map(row => row["notes"])
        expect({ live: live(), notes }).toEqual({ live: ["x", "y"], notes: expect.arrayContaining(["mine"]) })
    })

    it("keeps a removed title when the one with its name never reached the account", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        const restore = await pointOf(a)
        await on(a, () => removeHere("x"))
        await converge(a, b)
        await on(a, () => addHere("z", { title: "Title x", normalizedTitle: "title x" }))
        account.duringNextPush = async () => {
            throw new Error("network")
        }
        tick()
        expect((await on(a, () => runAccountSync())).syncProblem).toBe("failed")
        expect(live()).toEqual(["y"])
        await on(a, restore)
        await converge(a, b)
        expect(
            live().filter(i => i !== "y"),
            JSON.stringify(everywhere(a, b))
        ).toHaveLength(1)
    })

    it("keeps when a restored title was last read", async () => {
        const at = Date.now() - 1e9
        const [a, b] = await startWith(title("x", { lastReadChapterNumber: 9, lastReadAt: at }), title("y"))
        const restore = await pointOf(a)
        await on(a, () => clearHere())
        await converge(a, b)
        await on(a, restore)
        await converge(a, b)
        expect([a, b].map(d => d.manga.find(m => m.id === "x")?.lastReadAt)).toEqual([at, at])
    })

    it("forgets a merge once a restore has undone it", async () => {
        const [a, b] = await startWith(title("x"))
        const old = await pointOf(a)
        await on(a, () => addHere("y"))
        const both = await pointOf(a)
        await converge(a, b)
        await on(a, () => mergeHere("y", "x"))
        await converge(a, b)
        await on(a, both)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
        await on(a, () => removeHere("x"))
        await converge(a, b)
        await on(a, old)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
    })

    it("many removals do not push out where a title moved to", async () => {
        const [a] = await startWith(title("x"), title("y"))
        await on(a, async () => {
            const { getMovedTitles, recordTombstone, recordTombstones } = await import("./account")
            await recordTombstone("x", "y")
            await recordTombstones(Array.from({ length: 2100 }, (_, i) => `gone:${i}`))
            const moved = await getMovedTitles()
            expect(moved["x"]).toBe("y")
            expect(Object.keys(moved)).toHaveLength(2000)
            expect(moved["gone:2099"]).toBe("")
        })
    })

    it("a removal taken back after a failed merge leaves no moved record", async () => {
        const [a] = await startWith(title("x"), title("y"))
        await on(a, async () => {
            const { removeEverywhere } = await import("./account")
            await removeEverywhere(
                async () => ["x"],
                "y",
                async () => {
                    throw new Error("no")
                }
            ).catch(() => undefined)
            expect((await fakeBrowser.storage.local.get())["accountMovedTitles"] ?? {}).toEqual({})
        })
    })

    const X = (device: Device, id = "x") => device.manga.find(m => m.id === id)
    const libAdd = (id: string) => {
        tick()
        vi.mocked(listChaptersForSource).mockResolvedValue([] as never)
        return libraryHandlers["library:add"]!(
            {
                type: "library:add",
                sourceId: "demo",
                sourceMangaId: id,
                title: `Title ${id}`,
                mangaUrl: `https://demo.example/manga/${id}`
            } as never,
            ctx
        )
    }

    it.each(["library:add", "another app's file"] as const)(
        "a title a restore took out, added again by %s before the sync, keeps its notes, rating and progress",
        async how => {
            const id = how === "library:add" ? "demo:manga:x" : "anilist:manga:555"
            const at = Date.now() - 1e8
            const [a, b] = await startWith(title("y"))
            const restore = await pointOf(a)
            await on(a, () =>
                addHere(id, {
                    notes: "mine",
                    rating: 5,
                    lastReadChapterNumber: 9,
                    lastReadAt: at,
                    categories: ["fav"],
                    ...(how === "library:add" ? {} : { anilistId: 555 })
                })
            )
            await converge(a, b)
            await on(a, restore)
            expect(ids(a)).toEqual(["y"])
            await on(a, () => (how === "library:add" ? libAdd("x") : importReader("Imported Title")))
            expect(ids(a)).toContain(id)
            await converge(a, b)
            for (const d of [a, b])
                expect(X(d, id), d.name).toMatchObject({
                    notes: "mine",
                    rating: 5,
                    lastReadChapterNumber: 9,
                    categories: ["fav"]
                })
        }
    )

    it.each(["bad file", "missing backup"] as const)("a failed %s does not lose an edit not sent yet", async how => {
        const [a, b] = await startWith(title("x", { rating: 2 }), title("y"))
        await on(a, () => rateHere("x", 5))
        await on(b, async () => {
            tick()
            await setMangaNote("x", "from B")
        })
        await sync(b)
        tick()
        await on(a, async () => {
            const run =
                how === "bad file"
                    ? importFile({ nope: 1 })
                    : dataSyncSettingsHandlers["data:backup:restore"]!(
                          { type: "data:backup:restore", id: 999 } as never,
                          ctx
                      )
            await expect(run).rejects.toThrow()
        })
        await converge(a, b)
        expect([X(a)?.rating, X(b)?.rating, X(a)?.notes]).toEqual([5, 5, "from B"])
    })

    it.each([true, false])(
        "removed to start over, then a series moved onto its id: 9 everywhere (B synced first: %s)",
        async seen => {
            const t = Date.now()
            const [a, b] = await startWith(
                title(N, { lastReadChapterNumber: 50, lastReadAt: t - 1e6, sourceId: "other", sourceMangaId: "n" }),
                title("x", { lastReadChapterNumber: 9, lastReadAt: t - 1e9 })
            )
            await on(a, () => removeHere(N))
            await sync(a)
            if (seen) await sync(b)
            await on(a, () => moveHere("x"))
            await converge(a, b)
            expect([X(a, N), X(b, N)].map(row => row?.lastReadChapterNumber)).toEqual([9, 9])
        }
    )

    it.each([true, false])(
        "removed and added again to start over, then an old copy merged in (B synced first: %s)",
        async seen => {
            const t = Date.now()
            const [a, b] = await startWith(
                title("n", { lastReadChapterNumber: 50, lastReadAt: t - 1e6 }),
                title("x", { lastReadChapterNumber: 9, lastReadAt: t - 1e9 })
            )
            await on(a, () => removeHere("n"))
            await sync(a)
            if (seen) await sync(b)
            await on(a, () => addHere("n"))
            await on(a, () => mergeHere("n", "x"))
            await converge(a, b)
            expect([a, b].map(d => X(d, "n")?.lastReadChapterNumber)).toEqual([9, 9])
        }
    )

    it.each(["none", "paused", "planning"] as const)(
        "a status set on B after the removal, unsent, survives A's restore (status at the point: %s)",
        async was => {
            const t = Date.now()
            const [a, b] = await startWith(
                title("x", {
                    rating: 1,
                    ...(was === "none" ? {} : { readingStatus: was }),
                    ...(was === "paused" ? { readingStatusUpdatedAt: t - 1e9 } : {})
                }),
                title("y")
            )
            const restore = await pointOf(a)
            await on(a, () => removeHere("x"))
            await sync(a)
            await on(b, async () => {
                tick()
                await titles.setReadingStatus("x", "dropped")
                await rateHere("x", 5)
            })
            await on(a, restore)
            await converge(a, b)
            expect([a, b].map(d => [X(d)?.rating, X(d)?.readingStatus])).toEqual([
                [5, "dropped"],
                [5, "dropped"]
            ])
        }
    )

    it("a chapter read on B after the removal, unsent, survives A's restore", async () => {
        const t = Date.now()
        const [a, b] = await startWith(title("x", { lastReadChapterNumber: 9, lastReadAt: t - 1e9 }), title("y"))
        const restore = await pointOf(a)
        await on(a, () => removeHere("x"))
        await sync(a)
        await on(b, () => readHere("x", 12))
        const at = X(b)!.lastReadAt
        await on(a, restore)
        await converge(a, b)
        expect([a, b].map(d => [X(d)?.lastReadChapterNumber, X(d)?.lastReadAt])).toEqual([
            [12, at],
            [12, at]
        ])
    })

    it("progress lowered on B after the removal, unsent, survives A's restore", async () => {
        const t = Date.now()
        const [a, b] = await startWith(title("x", { lastReadChapterNumber: 9, lastReadAt: t - 1e9 }), title("y"))
        const restore = await pointOf(a)
        await on(a, () => removeHere("x"))
        await sync(a)
        await on(b, async () => {
            tick()
            await titles.setChapterNumbers("x", { lastReadChapterNumber: 3 })
        })
        await on(a, restore)
        await converge(a, b)
        expect([a, b].map(d => X(d)?.lastReadChapterNumber)).toEqual([3, 3])
    })

    it("a moved series is there once after two restores with a sync cut off between them", async () => {
        const [a, b] = await startWith(title("y"))
        const older = await pointOf(a)
        await on(a, () => addHere("x", { notes: "mine" }))
        const newer = await pointOf(a)
        await converge(a, b)
        await on(a, () => moveHere("x"))
        await converge(a, b)
        await on(a, older)
        const real = fetchMock.getMockImplementation()!
        fetchMock.mockImplementation(async (u, init) =>
            String(u).includes("/v2") ? json({ error: "x" }, 502) : real(u, init)
        )
        tick()
        expect((await on(a, () => runAccountSync())).syncProblem).toBe("failed")
        fetchMock.mockImplementation(real)
        await on(a, newer)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held(N, "y"))
    })

    // x and its copy N on another site are one series, y another. Device B only syncs.
    it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
        "moved, merged, removed and restored in any order keeps the series the last step left (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(title("x", { notes: "mine" }), title("y"))
            const withX = await pointOf(a)
            const file = await on(a, () => exportDatabase())
            const log: string[] = []
            let followed = true
            let moves = 0
            for (let i = 0; i < 12; i++) {
                const series = ids(a).find(id => id !== "y")
                const roll = random()
                if (roll < 0.4) {
                    await sync(random() < 0.7 ? a : b)
                    log.push("sync")
                } else if (series === "x" && roll < 0.6) {
                    await on(a, () => moveHere("x"))
                    moves++
                    log.push("move")
                } else if (series && roll < 0.75) {
                    await on(a, () => removeHere(series))
                    followed = false
                    log.push(`remove ${series}`)
                } else {
                    const restores = roll < 0.9
                    await on(a, restores ? withX : () => importFile(file))
                    followed = true
                    log.push(restores ? "restore" : "import")
                }
            }
            await converge(a, b)
            await converge(a, b)
            const left = live().filter(id => id !== "y")
            expect(live(), log.join(", ")).toContain("y")
            if (followed) expect(left.length, log.join(", ")).toBeGreaterThan(0)
            else expect(left, log.join(", ")).toEqual([])
            if (moves === 0) expect(left.length, log.join(", ")).toBeLessThan(2)
            expect(everywhere(a, b), log.join(", ")).toEqual(held(...live()))
        }
    )

    // Whatever was done to x last decides.
    it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
        "removed, restored, imported and rated in any order on both devices (seed %i)",
        async seed => {
            const random = rng(seed)
            account.pageSize = 1 + (seed % 3)
            const [a, b] = await startWith(title("x", { notes: "mine" }), title("y"))
            const points = new Map<Device, { restore: Act; file: unknown }>()
            for (const d of [a, b])
                await on(d, async () => {
                    tick()
                    await createBackup("auto")
                    points.set(d, { restore: await newestPoint(), file: await exportDatabase() })
                })
            let here = true
            const log: string[] = []
            for (let i = 0; i < 14; i++) {
                const d = random() < 0.5 ? a : b
                const has = d.manga.some(m => m.id === "x")
                const roll = random()
                if (roll < 0.35) {
                    if (random() < 0.2) {
                        account.loseNextAnswer = true
                        tick()
                        await on(d, () => runAccountSync())
                        account.loseNextAnswer = false
                        log.push(`${d.name} sync lost`)
                    } else {
                        await sync(d)
                        log.push(`${d.name} sync`)
                    }
                } else if (has) {
                    if (roll < 0.75) {
                        await on(d, () => removeHere("x"))
                        here = false
                        log.push(`${d.name} remove`)
                    } else {
                        await on(d, () => rateHere("x", 1 + Math.floor(random() * 5)))
                        log.push(`${d.name} rate`)
                    }
                } else {
                    here = true
                    if (roll < 0.7) {
                        await on(d, points.get(d)!.restore)
                        log.push(`${d.name} restore`)
                    } else {
                        await on(d, () => importFile(points.get(d)!.file))
                        log.push(`${d.name} import`)
                    }
                }
            }
            await converge(a, b)
            await converge(a, b)
            expect(everywhere(a, b), log.join(", ")).toEqual(here ? held("x", "y") : held("y"))
            const sent = account.answers.length
            await converge(a, b)
            expect(account.answers.length, log.join(", ")).toBe(sent)
        }
    )
})

// The startup repair removes a placeholder older versions made, named after the site, only when every chapter in
// it is already on another title, read there where it is read here. It never writes to that title. It decides
// before its backup, so another device's edit pulled meanwhile, or a removal made there, must be what both
// devices and the account end on.
describe("a placeholder named after a site, repaired on one device while the other changes it", () => {
    const HOST = "stub-reader.example"
    const CHAPTER = "d4de9439-f8b7-44f2-9d50-8dc6ecc50900"
    const ORIGIN = `https://${HOST}`
    const STUB = `stubsite:manga:/chapter/${CHAPTER}/1`
    const REAL = "stubsite:manga:real"
    const placeholder = (): LibraryManga => ({
        id: STUB,
        title: HOST,
        normalizedTitle: HOST,
        sourceId: "stubsite",
        sourceUrl: `${ORIGIN}/chapter/${CHAPTER}/1`,
        mangaUrl: ORIGIN,
        authors: [],
        status: "unknown",
        lastReadChapterId: `${STUB}:ext:1`,
        lastReadAt: Date.now(),
        addedAt: Date.now(),
        updatedAt: Date.now()
    })
    const real = (): LibraryManga => ({
        id: REAL,
        title: "Real Title",
        normalizedTitle: "real title",
        sourceId: "stubsite",
        sourceMangaId: "real",
        sourceUrl: `${ORIGIN}/title/real`,
        mangaUrl: `${ORIGIN}/title/real`,
        authors: [],
        status: "unknown",
        lastReadChapterNumber: 5,
        lastReadAt: Date.now(),
        addedAt: Date.now(),
        updatedAt: Date.now()
    })

    // The harness keeps no chapter rows between steps, so the placeholder's read chapter, and the real title's
    // read chapter at the same address, are laid down each time on the titles the device still has.
    async function seedChapterRows() {
        if (await db.manga.get(STUB)) {
            const id = `${STUB}:ext:1`
            await db.chapters.put({
                id,
                mangaId: STUB,
                sourceId: "stubsite",
                title: "External chapter",
                url: `${ORIGIN}/chapter/${CHAPTER}`,
                sortKey: Number.POSITIVE_INFINITY
            })
            await db.progress.put({
                mangaId: STUB,
                chapterId: id,
                pageIndex: 0,
                pageCount: 1,
                completed: true,
                updatedAt: 1
            })
        }
        if (await db.manga.get(REAL)) {
            const id = `stubsite:chapter:${CHAPTER}`
            await db.chapters.put({
                id,
                mangaId: REAL,
                sourceId: "stubsite",
                title: "Chapter 5",
                url: `${ORIGIN}/chapter/${CHAPTER}`,
                sortKey: 5
            })
            await db.progress.put({
                mangaId: REAL,
                chapterId: id,
                pageIndex: 3,
                pageCount: 20,
                completed: true,
                updatedAt: 2
            })
        }
    }

    const repairOn = (device: Device) =>
        on(device, async () => {
            tick()
            await seedChapterRows()
            await repairSiteWideStubs()
        })

    beforeEach(() => {
        vi.mocked(resolveChapterUrl).mockClear()
    })

    afterEach(() => {
        backupWindow.during = undefined
        expect(vi.mocked(resolveChapterUrl), "the repair opened a chapter page").not.toHaveBeenCalled()
    })

    it.each([
        {
            edit: "renamed",
            change: () =>
                titles.setSeriesDetails(STUB, {
                    name: { title: "My series", normalizedTitle: "my series" }
                })
        },
        { edit: "rated", change: () => rateHere(STUB, 4) }
    ])("an edit B syncs while A's repair takes its backup survives everywhere ($edit)", async ({ edit, change }) => {
        const [a, b] = await startWith(placeholder(), real())
        await on(b, change)
        await sync(b)
        const realBefore = account.live().get(REAL)

        backupWindow.during = async () => {
            const profile = await runAccountSync()
            expect(profile.syncProblem).toBeUndefined()
        }
        await repairOn(a)
        await converge(a, b)

        const want = edit === "renamed" ? { title: "My series" } : { title: HOST, rating: 4 }
        const got = (row: unknown) => {
            const r = (row ?? {}) as Record<string, unknown>
            return edit === "renamed" ? { title: r["title"] } : { title: r["title"], rating: r["rating"] }
        }
        expect({
            a: got(a.manga.find(m => m.id === STUB)),
            b: got(b.manga.find(m => m.id === STUB)),
            account: got(account.live().get(STUB))
        }).toEqual({ a: want, b: want, account: want })
        expect(account.live().get(REAL), "the repair wrote to the real title").toEqual(realBefore)
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)(
        "rated on B in any order against A's repair, it stays with its rating everywhere (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(placeholder(), real())
            const steps = shuffle(
                [
                    async () => {
                        await on(b, () => rateHere(STUB, 4))
                        await sync(b)
                    },
                    () => repairOn(a),
                    () => sync(a)
                ],
                random
            )
            for (const step of steps) await step()
            await converge(a, b)

            const rating = (row: unknown) => (row as Record<string, unknown> | undefined)?.["rating"]
            expect({
                a: rating(a.manga.find(m => m.id === STUB)),
                b: rating(b.manga.find(m => m.id === STUB)),
                account: rating(account.live().get(STUB))
            }).toEqual({ a: 4, b: 4, account: 4 })
            for (const device of [a, b]) await settled(device)
        }
    )

    it("rated on B and pulled by A before A's repair runs, it stays with its rating everywhere", async () => {
        const [a, b] = await startWith(placeholder(), real())
        await on(b, () => rateHere(STUB, 4))
        await sync(b)
        await sync(a)
        await repairOn(a)
        await converge(a, b)

        const rating = (row: unknown) => (row as Record<string, unknown> | undefined)?.["rating"]
        expect({
            a: rating(a.manga.find(m => m.id === STUB)),
            b: rating(b.manga.find(m => m.id === STUB)),
            account: rating(account.live().get(STUB))
        }).toEqual({ a: 4, b: 4, account: 4 })
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)(
        "placeholder removed on B in any order against A's repair, it does not come back (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(placeholder(), real())
            const steps = shuffle(
                [
                    async () => {
                        await on(b, () => removeHere(STUB))
                        await sync(b)
                    },
                    () => repairOn(a),
                    () => sync(a)
                ],
                random
            )
            for (const step of steps) await step()
            await converge(a, b)

            expect({
                a: a.manga.some(m => m.id === STUB),
                b: b.manga.some(m => m.id === STUB),
                account: account.live().has(STUB)
            }).toEqual({ a: false, b: false, account: false })
            for (const device of [a, b]) await settled(device)
        }
    )

    // A device whose real title lists none of the placeholder's chapters yet, on a site the extension can read:
    // the repair still opens nothing and writes nothing, so B's removal of the real title is not undone.
    it.each(SEEDS)(
        "B removes the real title while A's repair could read the site: the removal wins everywhere (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(placeholder(), real())
            vi.mocked(findSource).mockReturnValue({
                manifest: { id: "stubsite", name: "Stub" },
                match: () => "chapter",
                parseMangaUrl: () => null
            } as never)
            vi.mocked(resolveChapterUrl).mockImplementation(async (url: string) => {
                const chapter = new URL(url).pathname.split("/")[2]!
                return {
                    manga: { manga: real(), sourceId: "stubsite", sourceMangaId: "real", url: `${ORIGIN}/title/real` },
                    chapter: {
                        id: `stubsite:chapter:${chapter}`,
                        mangaId: REAL,
                        sourceId: "stubsite",
                        title: "Chapter 5",
                        url,
                        sortKey: 5
                    },
                    pages: []
                } as never
            })
            const repairWithoutRealChapters = () =>
                on(a, async () => {
                    tick()
                    if (await db.manga.get(STUB)) {
                        await db.chapters.put({
                            id: `${STUB}:ext:1`,
                            mangaId: STUB,
                            sourceId: "stubsite",
                            title: "External chapter",
                            url: `${ORIGIN}/chapter/${CHAPTER}/1`,
                            sortKey: Number.POSITIVE_INFINITY
                        })
                    }
                    await repairSiteWideStubs()
                })
            const steps = shuffle([repairWithoutRealChapters, () => sync(a)], random)
            await on(b, () => removeHere(REAL))
            await sync(b)
            for (const step of steps) await step()
            await converge(a, b)

            expect({
                a: a.manga.some(m => m.id === REAL),
                b: b.manga.some(m => m.id === REAL),
                account: account.live().has(REAL)
            }).toEqual({ a: false, b: false, account: false })
            for (const device of [a, b]) await settled(device)
        }
    )

    it.each(SEEDS)(
        "B removes the real title in any order against A's repair: the removal wins everywhere (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(placeholder(), real())
            const steps = shuffle([() => repairOn(a), () => sync(a)], random)
            await on(b, () => removeHere(REAL))
            await sync(b)
            for (const step of steps) await step()
            await converge(a, b)

            expect({
                a: a.manga.some(m => m.id === REAL),
                b: b.manga.some(m => m.id === REAL),
                account: account.live().has(REAL)
            }).toEqual({ a: false, b: false, account: false })
            for (const device of [a, b]) await settled(device)
        }
    )

    it("B removes the real title and A pulls it during the repair's backup: the placeholder stays with its reading", async () => {
        const [a, b] = await startWith(placeholder(), real())
        await on(b, () => removeHere(REAL))
        await sync(b)

        backupWindow.during = async () => {
            await runAccountSync()
        }
        await repairOn(a)
        await converge(a, b)

        expect({
            real: {
                a: a.manga.some(m => m.id === REAL),
                account: account.live().has(REAL)
            },
            placeholder: a.manga.some(m => m.id === STUB)
        }).toEqual({ real: { a: false, account: false }, placeholder: true })
        for (const device of [a, b]) await settled(device)
    })
})

describe("the two-device harness", () => {
    // A test that times out leaves its sync running. Under CI load one did, and every test after it found the
    // account sync still busy and pulled nothing.
    it.fails(
        "times out while a push is on the network",
        async () => {
            const a = newDevice("A")
            a.manga = [title("o")]
            account.duringNextPush = () => new Promise(resolve => setTimeout(resolve, 300))
            await sync(a)
        },
        50
    )

    it("starts the next test once the timed-out sync has finished", async () => {
        await startWith(title("t"), title("x"))
    })
})
