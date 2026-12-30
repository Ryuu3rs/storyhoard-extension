import {
    account,
    db,
    fetchMock,
    hearOtherDevices,
    libraryHandlers,
    newDevice,
    SEEDS,
    converge,
    on,
    readHere,
    relinkHere,
    removeHere,
    rng,
    runAccountSync,
    runAniListImport,
    setProtected,
    getProtected,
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
    BOTH,
    PULL,
    PUSH,
    finish,
    kept,
    later,
    link,
    onOneAniListAccount,
    part,
    row,
    server
} from "../../test-support/two-anilist-devices"
import { describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { promoteDetectedManga } from "../../core/repositories/library"
import { noteLinkDoubt, updateLinkDoubts } from "../../core/repositories/link-doubts"
import { sendRemovals } from "../anilist"
import { tellOtherDevices } from "./account-handlers"
import { linkHandlers, type LinkAnswer } from "../anilist/link-question"
import { refused } from "../../test-support/fake-anilist"

// The reader says on the title's page that it is another AniList series than the one an old lookup linked it to. Here
// title "t" goes from entry 7 to 8, on two devices of one AniList account.
const [OLD, NEW] = [7, 8]
// What AniList calls the new one.
const NAME = "Title 8"
const ctx = { sender: {} as never }
type Answer = "change" | "keep" | "undo"

const withConfig = <T>(device: Device, act: () => Promise<T>) =>
    on(device, async () => {
        tick()
        await setProtected("anilistConfig", kept.get(device)!.config)
        try {
            return await act()
        } finally {
            kept.set(device, { ...kept.get(device)!, config: await getProtected("anilistConfig") })
        }
    })
// `after` runs once the page has its answer. The sync that tells the other devices ends before the next step.
const say = (device: Device, answer: Answer, after: () => Promise<unknown> = hearOtherDevices) =>
    withConfig(device, async () => {
        await updateLinkDoubts(({ titles }) => {
            titles["t"] ??= { name: NAME, from: { id: OLD, title: "Old" }, to: { id: NEW, title: NAME } }
        })
        const request = { type: "anilist:link-answer", mangaId: "t", from: OLD, to: NEW, answer }
        const { question } = (await linkHandlers["anilist:link-answer"]!(request as never, ctx)) as LinkAnswer
        await after()
        return question
    })
const asked = (device: Device) =>
    withConfig(device, () => linkHandlers["anilist:link"]!({ type: "anilist:link", mangaId: "t" } as never, ctx))

const ALL = { syncMembership: true, ...BOTH }

// While the account cannot be reached; AniList still answers.
async function withoutAccount(act: () => Promise<unknown>) {
    const usual = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) => {
        if (!String(input).startsWith("https://graphql.anilist.co")) throw new TypeError("Failed to fetch")
        return usual(input, init)
    })
    await act()
    fetchMock.mockImplementation(usual)
}

// The account keeps one time for a whole title (1), or one for every value (2).
describe.each([1, 2] as const)("a title the reader links to another AniList series (rules %i)", rules => {
    onOneAniListAccount()

    async function start(
        extra: Partial<LibraryManga> = {},
        {
            there = {},
            switches = ALL
        }: { there?: { status?: string; progress?: number } | null; switches?: object } = {}
    ) {
        account.rules = rules
        const list = server.account("A", "reader")
        for (const name of ["B", "C"]) server.account(name, "reader")
        server.change(list, OLD, { progress: 9, status: "CURRENT" })
        if (there) server.change(list, NEW, { progress: 5, status: "CURRENT", ...there })
        for (const entry of list.values()) entry.updatedAt -= 100_000
        const [a, b] = await startWith(row("t", OLD, { title: NAME, normalizedTitle: "title 8", ...extra }))
        for (const device of [a, b]) link(device, switches)
        const here = () => [a, b].map(({ manga }) => manga.find(m => m.id === "t")?.readingStatus)
        const entry = (id = NEW) => {
            const held = list.get(id)
            return held && [held.progress, held.status]
        }
        const settle = async () => {
            for (let i = 0; i < 2; i++) {
                for (const device of [a, b]) {
                    await finish(device)
                    await sync(device)
                    later(60)
                }
            }
            await converge(a, b)
        }
        return { a, b, list, here, entry, settle }
    }
    // Another device that is set up now.
    const third = async (switches: object = ALL) => {
        const c = newDevice("C")
        link(c, switches)
        await sync(c)
        return c
    }
    const PAUSED = () => ({ readingStatus: "paused" as const, readingStatusUpdatedAt: Date.now() - 1000 })

    it("raises the new entry to the chapters read here, and leaves the old one as it is", async () => {
        const { a, b, here, entry, settle } = await start()
        await settle()
        expect(await say(a, "change")).toMatchObject({ isChanged: true })
        await settle()
        expect([a, b].map(d => d.manga[0]!.anilistId)).toEqual([NEW, NEW])
        expect([entry(OLD), entry()]).toEqual([
            [9, "CURRENT"],
            [9, "CURRENT"]
        ])
        expect(here()).toEqual([undefined, undefined])
        await settled(a)
        await settled(b)
    })

    it("never lowers the new entry", async () => {
        const { a, entry, settle } = await start({}, { there: { progress: 40 } })
        await say(a, "change")
        await settle()
        expect(entry()).toEqual([40, "CURRENT"])
    })

    it("is not dropped because the reader took the new entry off their list since the last sync", async () => {
        const { a, list, here, entry, settle } = await start()
        await settle()
        list.delete(NEW)
        await say(a, "change")
        // On AniList before any other device can hear of the link: 0.35.3 drops a title whose entry is not there.
        expect(entry()).toEqual([9, "CURRENT"])
        await settle()
        expect(here()).toEqual([undefined, undefined])
        expect(entry()).toEqual([9, "CURRENT"])
    })

    it("is not dropped either on a device that only hears of the link, and finds no entry", async () => {
        const { a, b, list, here, entry, settle } = await start()
        await settle()
        await say(a, "change")
        await converge(a, b)
        list.delete(NEW)
        await finish(b)
        expect(b.manga[0]!.readingStatus).toBeUndefined()
        expect(entry()).toEqual([9, "CURRENT"])
        // From here on it is a title like any other: taken off the list, it is dropped.
        await settle()
        list.delete(NEW)
        await settle()
        expect(here()).toEqual(["dropped", "dropped"])
    })

    it("is not dropped by a device that did not hear of it, once the reader took the old entry off their list", async () => {
        const { a, b, list, here, settle } = await start()
        await settle()
        later(120)
        await say(a, "change")
        await sync(a)
        list.delete(OLD)
        await finish(b)
        await settle()
        expect(here()).toEqual([undefined, undefined])
        expect(list.has(OLD)).toBe(false)
    })

    it.each(["PAUSED", "DROPPED", "COMPLETED", "REPEATING"])(
        "does not take over that the new entry is %s, nor change that",
        async status => {
            const { a, b, here, entry, settle } = await start({}, { there: { status } })
            server.totals.set(NEW, 60)
            await settle()
            await say(a, "change")
            await settle()
            expect(here()).toEqual([undefined, undefined])
            expect(b.manga[0]).toMatchObject({ lastReadChapterNumber: 9, status: "ongoing" })
            expect(entry()).toEqual([9, status])
            // Nor once a chapter is read here.
            await on(a, () => readHere("t", 12))
            await settle()
            expect(here()).toEqual([undefined, undefined])
            expect(entry()).toEqual([12, status])
        }
    )

    it.each([
        ["both ways", BOTH],
        ["only to AniList", PUSH],
        ["only from AniList", PULL]
    ])("does not send a pause from before, nor lose it (statuses go %s)", async (_how, directions) => {
        const { a, here, entry, settle } = await start(PAUSED(), { switches: { syncMembership: true, ...directions } })
        // As the old entry has it, so that only the change can move anything.
        server.change(server.account("A"), OLD, { status: "PAUSED" })
        await settle()
        await say(a, "change")
        await settle()
        expect(here()).toEqual(["paused", "paused"])
        expect(entry()).toEqual([9, "CURRENT"])
        expect(entry(OLD)).toEqual([9, "PAUSED"])
    })

    it("sends a new entry with the status it has here", async () => {
        const { a, here, entry, settle } = await start(PAUSED(), { there: null })
        await say(a, "change")
        await settle()
        expect(entry()).toEqual([9, "PAUSED"])
        expect(here()).toEqual(["paused", "paused"])
    })

    it("takes the new entry on from Planning, as it is read here", async () => {
        const { a, entry, settle } = await start({}, { there: { status: "PLANNING", progress: 0 } })
        await say(a, "change")
        await settle()
        expect(entry()).toEqual([9, "CURRENT"])
    })

    it("follows what the reader does on either side after that", async () => {
        const { a, b, list, here, entry, settle } = await start(PAUSED())
        await say(a, "change")
        await settle()
        later(5)
        await on(b, () => titles.setReadingStatus("t", "dropped"))
        await settle()
        expect(entry()).toEqual([9, "DROPPED"])
        later(5)
        server.change(list, NEW, { status: "CURRENT" })
        await settle()
        expect(here()).toEqual([undefined, undefined])
        later(5)
        server.change(list, NEW, { status: "PAUSED" })
        await settle()
        expect(here()).toEqual(["paused", "paused"])
    })

    it("hears a pause on AniList also when the new entry had none before", async () => {
        const { a, list, here, settle } = await start()
        await say(a, "change")
        await settle()
        later(5)
        server.change(list, NEW, { status: "PAUSED" })
        await settle()
        expect(here()).toEqual(["paused", "paused"])
    })

    it("does not pause the new entry by way of another copy of the series", async () => {
        const { a, b, entry, settle } = await start(PAUSED(), { switches: { syncMembership: true, ...PUSH } })
        const copy = row("u", NEW, { sourceId: "other", lastReadAt: Date.now() - 20_000_000 })
        await on(a, async () => void (await db.manga.put(copy)))
        await converge(a, b)
        await say(a, "change")
        await settle()
        await on(b, () => titles.setChapterNumbers("u", { latestChapterNumber: 9 }))
        await on(b, async () => void (await db.manga.update("u", { status: "completed" })))
        await settle()
        expect(entry()).toEqual([9, "COMPLETED"])
    })

    it("does not bring the old entry back as a second title", async () => {
        const { a, b, settle } = await start()
        await settle()
        await say(a, "change")
        await settle()
        for (const device of [a, b]) await withConfig(device, runAniListImport)
        await converge(a, b)
        expect([a, b].map(d => d.manga.map(m => m.id))).toEqual([["t"], ["t"]])
        // Nor once the title is on another site, or joined with another copy.
        await on(a, async () => {
            const { mergeTitleRows } = titles
            const [t] = await db.manga.toArray()
            const joined = mergeTitleRows(title("u"), t!, { sameSource: false })
            expect(joined).toMatchObject({ anilistId: NEW, anilistWas: [OLD], anilistSetAt: t!.anilistSetAt })
        })
    })

    it("has its new entry taken off the list when it is removed, as any title, and not the old one", async () => {
        const { a, list, settle } = await start()
        await settle()
        await say(a, "change")
        await settle()
        await withConfig(a, async () => {
            await removeHere("t")
            await vi.waitFor(() => expect(list.has(NEW)).toBe(false), { timeout: 3000 })
        })
        expect(list.has(OLD)).toBe(true)
    })

    it("keeps the old entry on the list when the removal of another copy of it still waits", async () => {
        const { a, b, list } = await start()
        const leaving = { [OLD]: { id: "u", normalizedTitle: "title u", at: Date.now() } }
        for (const device of [a, b])
            kept.set(device, { config: { ...(kept.get(device)!.config as object), leaving }, round: undefined })
        await say(a, "change")
        await converge(a, b)
        for (const device of [a, b]) await withConfig(device, sendRemovals)
        expect(list.has(OLD)).toBe(true)
        expect([a, b].map(device => kept.get(device)!.config)).toEqual([
            expect.objectContaining({ leaving: {} }),
            expect.objectContaining({ leaving: {} })
        ])
    })

    it("can be taken back, also after a sync, and all is as before", async () => {
        const { a, b, list, here, entry, settle } = await start(PAUSED())
        server.change(list, OLD, { status: "PAUSED" })
        await settle()
        await say(a, "change")
        await settle()
        expect(await say(a, "undo")).toMatchObject({ isChanged: false })
        await settle()
        expect([a, b].map(d => d.manga[0]!.anilistId)).toEqual([OLD, OLD])
        expect(here()).toEqual(["paused", "paused"])
        expect([entry(OLD), entry()]).toEqual([
            [9, "PAUSED"],
            [9, "CURRENT"]
        ])
        await withConfig(a, runAniListImport)
        expect(a.manga).toHaveLength(1)
        // The new one is a series of its own again, which the reader has on their list too.
        await on(a, async () => void (await db.manga.update("t", { title: "Old", normalizedTitle: "old" })))
        await withConfig(a, runAniListImport)
        expect(a.manga.map(m => m.anilistId).sort()).toEqual([OLD, NEW])
    })

    describe("and the import", () => {
        const withOld = [
            ["anilist:manga:7", OLD],
            ["t", NEW]
        ]
        const all = (...devices: Device[]) =>
            devices.map(d => d.manga.map(m => [m.id, m.anilistId]).sort((x, y) => (x[0]! < y[0]! ? -1 : 1)))

        it("brings the old series in on both devices when the reader follows it too", async () => {
            const { a, b, list, entry, settle } = await start()
            server.change(list, OLD, { progress: 40 })
            await settle()
            await say(a, "change")
            await settle()
            for (const device of [a, b]) await withConfig(device, runAniListImport)
            await settle()
            expect(all(a, b)).toEqual([withOld, withOld])
            for (const { manga } of [a, b]) {
                expect(manga.find(m => m.id === "t")).toMatchObject({ lastReadChapterNumber: 9 })
            }
            expect([entry(OLD), entry()]).toEqual([
                [40, "CURRENT"],
                [9, "CURRENT"]
            ])
        })

        it("brings it in where two devices had only looked the title up differently", async () => {
            const { a, b, list } = await start()
            server.change(list, OLD, { progress: 40 })
            await on(b, async () => {
                tick()
                await titles.setAnilistId("t", NEW)
            })
            await converge(a, b)
            expect(a.manga[0]).toMatchObject({ anilistId: NEW, anilistWas: [OLD] })
            await withConfig(a, runAniListImport)
            expect(all(a)).toEqual([withOld])
        })

        it("first hears what was read in the title on another device, which told AniList", async () => {
            const { a, b, list, settle } = await start()
            await settle()
            await say(a, "change")
            await on(b, () => readHere("t", 14))
            await finish(b)
            expect(list.get(OLD)!.progress).toBe(14)
            // The other device tells the account, and this one has not asked it since.
            await sync(b)
            await withConfig(a, runAniListImport)
            await settle()
            expect(all(a, b)).toEqual([[["t", NEW]], [["t", NEW]]])
        })

        it("does not bring in a title that is removed while it asks the account", async () => {
            const { a, list, settle } = await start()
            server.change(list, OLD, { progress: 40 })
            server.change(list, 12, { progress: 3 })
            await settle()
            await say(a, "change")
            await withConfig(a, async () => {
                await db.manga.put(row("z", 12, { title: "Title 12", normalizedTitle: "title 12" }))
                const usual = fetchMock.getMockImplementation()!
                let isRemoved = false
                fetchMock.mockImplementation(async (input, init) => {
                    if (!isRemoved && !String(input).startsWith("https://graphql.anilist.co")) {
                        isRemoved = true
                        await db.manga.delete("z")
                        const config = (await getProtected("anilistConfig")) as object
                        await setProtected("anilistConfig", { ...config, leaving: { 12: { id: "z", at: Date.now() } } })
                    }
                    return usual(input, init)
                })
                await runAniListImport()
                fetchMock.mockImplementation(usual)
                expect(isRemoved).toBe(true)
                expect((await db.manga.toArray()).map(m => m.id).sort()).toEqual(["anilist:manga:7", "t"])
            })
        })

        it("leaves it out while the account cannot be reached to hear of that", async () => {
            const { a, list, settle } = await start()
            await settle()
            await say(a, "change")
            server.change(list, OLD, { progress: 40 })
            await withoutAccount(() => withConfig(a, runAniListImport))
            expect(all(a)).toEqual([[["t", NEW]]])
            await withConfig(a, runAniListImport)
            expect(all(a)).toEqual([withOld])
        })
    })

    it("stays as it is when AniList does not answer", async () => {
        const { a, list } = await start()
        const was = structuredClone(a.manga)
        const before = [...list.values()].map(entry => ({ ...entry }))
        server.before = () => refused(500, "Down")
        await expect(say(a, "change")).rejects.toThrow("AniList did not accept this, so nothing was changed.")
        server.before = undefined
        expect(a.manga).toEqual(was)
        expect([...list.values()]).toEqual(before)
        expect(await asked(a)).toMatchObject({ isChanged: false })
    })

    it("is not asked about again once the reader keeps the link, until they take that back", async () => {
        const { a } = await start()
        await say(a, "keep")
        expect(a.manga[0]!.anilistId).toBe(OLD)
        expect(await asked(a)).toBeNull()
        // The pass can note the same doubt again, as for another copy of the title.
        await withConfig(a, () =>
            updateLinkDoubts(({ titles }) => {
                titles["t"] = { name: NAME, from: { id: OLD, title: "Old" }, to: { id: NEW, title: NAME } }
            })
        )
        expect(await asked(a)).toBeNull()
        expect(await say(a, "undo")).toMatchObject({ isChanged: false })
    })

    it("can change in the middle of a sync", async () => {
        const { a, here, entry, settle } = await start(PAUSED())
        await settle()
        await part(a, { requests: 99, how: "busy" }, async () => {
            const at = Date.now()
            await titles.changeAnilistLink("t", OLD, NEW)
            expect((await db.manga.get("t"))!.anilistSetAt).toBeGreaterThanOrEqual(at)
        })
        await settle()
        expect(here()).toEqual(["paused", "paused"])
        expect(entry()).toEqual([9, "CURRENT"])
    })

    it.each(SEEDS)("comes to rest without a pause, a drop or a second title in any order (seed %i)", async seed => {
        const random = rng(seed)
        const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
        const there = pick(["CURRENT", "PAUSED", "DROPPED", "PLANNING", null])
        const extra = pick([{}, PAUSED()])
        const { a, b, list, here, entry, settle } = await start(extra, {
            there: there === null ? null : { status: there },
            switches: pick([ALL, { syncMembership: true }, { ...BOTH }, { syncMembership: true, ...PUSH }])
        })
        server.change(list, OLD, { status: "readingStatus" in extra ? "PAUSED" : "CURRENT" })
        await settle()
        const steps = [
            () => say(a, "change"),
            () => sync(a),
            () => sync(b),
            () => sync(b),
            () => part(a),
            () => part(b),
            () => part(b),
            () => on(b, () => readHere("t", 14)),
            () => withConfig(b, runAniListImport)
        ]
        for (const step of shuffle(steps, random)) {
            later(1 + Math.floor(random() * 40))
            await step()
        }
        await settle()
        expect([a, b].map(d => d.manga.map(m => [m.id, m.anilistId]))).toEqual([[["t", NEW]], [["t", NEW]]])
        // Reading a chapter does not take a pause back here, as the harness writes it.
        const status = (extra as Partial<LibraryManga>).readingStatus
        expect(here()).toEqual([status, status])
        expect(entry()![0]).toBe(14)
        if (there === "CURRENT" || there === "PAUSED" || there === "DROPPED") expect(entry()![1]).toBe(there)
        expect(list.get(OLD)!.status).toBe(status ? "PAUSED" : "CURRENT")
        const saved = server.saved.length
        await settle()
        expect(server.saved).toHaveLength(saved)
    })

    describe("and then moves to another site", () => {
        it.each(["PAUSED", "DROPPED"])("does not take over that the new entry is %s on any device", async status => {
            const { a, b, here, entry, settle } = await start({}, { there: { status } })
            await settle()
            await say(a, "change")
            await settle()
            await on(a, () => relinkHere("t"))
            await settle()
            expect([a, b].map(d => d.manga.map(m => [m.anilistId, m.readingStatus]))).toEqual([
                [[NEW, undefined]],
                [[NEW, undefined]]
            ])
            expect(here()).toEqual([undefined, undefined])
            expect(entry()).toEqual([9, status])
        })

        it("does not send the pause from before", async () => {
            const { a, entry, settle } = await start(PAUSED())
            await settle()
            await say(a, "change")
            await settle()
            await on(a, () => relinkHere("t"))
            await settle()
            expect(entry()).toEqual([9, "CURRENT"])
        })

        async function changedAndMoved(isHeardBetween: boolean) {
            const { a, b, settle } = await start({}, { there: { status: "DROPPED" } })
            await settle()
            await say(a, "change")
            if (isHeardBetween) await settle()
            await on(a, () => relinkHere("t"))
            await converge(a, b)
            for (const device of [a, b]) await withConfig(device, runAniListImport)
            await settle()
            expect([a, b].map(d => d.manga.map(m => [m.anilistId, m.readingStatus]))).toEqual([
                [[NEW, undefined]],
                [[NEW, undefined]]
            ])
        }

        it("does not bring the old entry back through the import, nor a drop", () => changedAndMoved(true))

        // To a device that hears of both at once, a move looks like a merge with a title that has another link.
        it.fails("nor when another device hears of both at once", () => changedAndMoved(false))
    })

    // Two titles of the reader with a link each become one. Nobody said that either of the links is another one now.
    describe.each([
        ["the same link", NEW],
        ["another link", OLD]
    ])("joined with a copy that has %s", (_which, other) => {
        // On A, which has no AniList account, for B, which has one.
        async function merged() {
            account.rules = rules
            const list = server.account("B", "reader")
            server.change(list, NEW, { progress: 9, status: "CURRENT" })
            for (const entry of list.values()) entry.updatedAt -= 100_000
            const [a, b] = await startWith(row("t", NEW), row("x", other))
            link(b, ALL)
            const rest = async () => {
                for (let i = 0; i < 2; i++) {
                    await sync(a)
                    await finish(b)
                    await sync(b)
                    later(60)
                }
            }
            await rest()
            const request = { type: "library:merge", primaryId: "t", loserIds: ["x"] }
            await on(a, async () => void (await libraryHandlers["library:merge"]!(request as never, ctx)))
            return { a, b, list, rest }
        }
        // On one device without an account, as the site of the found copy is added.
        async function added(before: () => Promise<unknown> = async () => {}) {
            const list = server.account("A", "reader")
            server.change(list, NEW, { progress: 9, status: "CURRENT" })
            for (const entry of list.values()) entry.updatedAt -= 100_000
            const a = newDevice("A")
            a.profile = undefined
            const at = (sourceId: string) => ({ sourceId, sourceMangaId: "s" })
            a.manga = [row("own:manga:s", NEW, at("own")), row("detected_x:manga:s", other, at("detected_x"))]
            link(a, ALL)
            await finish(a)
            later(60)
            await on(a, async () => {
                await before()
                tick()
                await promoteDetectedManga("detected_x", "own")
            })
            later(5)
            return { a, list }
        }

        it("sends AniList a pause from after a merge on another device", async () => {
            const { a, b, list, rest } = await merged()
            tick()
            await on(a, () => titles.setReadingStatus("t", "paused"))
            await rest()
            expect(b.manga.map(m => [m.id, m.readingStatus])).toEqual([["t", "paused"]])
            expect(list.get(NEW)!.status).toBe("PAUSED")
        })

        it("takes over a pause on AniList from after a merge on another device", async () => {
            const { a, b, list, rest } = await merged()
            await sync(a)
            await sync(b)
            later(5)
            server.change(list, NEW, { status: "PAUSED" })
            later(5)
            await rest()
            expect(b.manga.map(m => [m.id, m.readingStatus])).toEqual([["t", "paused"]])
        })

        it("sends AniList a pause from just before its site was added", async () => {
            const { a, list } = await added(() => titles.setReadingStatus("own:manga:s", "paused"))
            await finish(a)
            expect(a.manga.map(m => m.readingStatus)).toEqual(["paused"])
            expect(list.get(NEW)!.status).toBe("PAUSED")
        })

        it("takes over a pause on AniList from just after its site was added", async () => {
            const { a, list } = await added()
            server.change(list, NEW, { status: "PAUSED" })
            later(5)
            await finish(a)
            expect(a.manga.map(m => m.readingStatus)).toEqual(["paused"])
        })
    })

    // A, which has no AniList account, moves "x" to another site, where the reader has that series as a title already.
    describe("moved onto a title the reader has", () => {
        async function movedOnto(linkThere: number) {
            account.rules = rules
            const list = server.account("B", "reader")
            for (const id of [OLD, NEW]) server.change(list, id, { progress: 9, status: "CURRENT" })
            for (const entry of list.values()) entry.updatedAt -= 100_000
            const at = { sourceId: "other", sourceMangaId: "n", mangaUrl: "https://other.example/manga/n" }
            const [a, b] = await startWith(row("x", OLD), row("other:manga:n", linkThere, at))
            link(b, ALL)
            const rest = async () => {
                for (let i = 0; i < 3; i++) {
                    await sync(a)
                    await sync(b)
                    await finish(b)
                    later(60)
                }
            }
            await rest()
            await on(a, () => relinkHere("x"))
            return { a, b, list, rest }
        }
        async function pausedHere(linkThere: number) {
            const { a, b, list, rest } = await movedOnto(linkThere)
            await on(a, () => titles.setReadingStatus("other:manga:n", "paused"))
            await rest()
            expect(b.manga.map(m => [m.anilistId, m.readingStatus])).toEqual([[OLD, "paused"]])
            return list.get(OLD)!.status
        }
        async function pausedThere(linkThere: number) {
            const { a, b, list, rest } = await movedOnto(linkThere)
            await sync(a)
            await sync(b)
            later(5)
            server.change(list, OLD, { status: "PAUSED" })
            later(5)
            await rest()
            return b.manga.map(m => [m.anilistId, m.readingStatus])
        }

        it("sends AniList a pause when both have the same link", async () => {
            expect(await pausedHere(OLD)).toBe("PAUSED")
        })
        it("hears of a pause on AniList when both have the same link", async () => {
            expect(await pausedThere(OLD)).toEqual([[OLD, "paused"]])
        })

        // With another link there, the account's answer looks like Change to the other device: a pause from around the
        // move is not sent to AniList or taken from it, and nothing here is lost.
        it.fails("sends AniList a pause when that one has another link", async () => {
            expect(await pausedHere(NEW)).toBe("PAUSED")
        })
        it.fails("hears of a pause on AniList when that one has another link", async () => {
            expect(await pausedThere(NEW)).toEqual([[OLD, "paused"]])
        })
    })

    describe("tells the reader's other devices at once", () => {
        const linkThere = () => account.rows.get("t")!.anilistId
        const isTold = (id: number) => () => vi.waitFor(() => expect(linkThere()).toBe(id))
        const accountRequests = () =>
            fetchMock.mock.calls.filter(([url]) => !String(url).startsWith("https://graphql.anilist.co")).length

        it("so another one does not drop the title for the entry it had", async () => {
            const { a, b, list, settle } = await start()
            await settle()
            await say(a, "change", isTold(NEW))
            list.delete(OLD)
            await finish(b)
            expect(b.manga[0]).toMatchObject({ anilistId: NEW })
            expect(b.manga[0]!.readingStatus).toBeUndefined()
        })

        it("after Undo too", async () => {
            const { a, b, list, settle } = await start()
            await settle()
            await say(a, "change")
            await settle()
            await say(a, "undo", isTold(OLD))
            list.delete(NEW)
            await finish(b)
            expect(b.manga[0]).toMatchObject({ anilistId: OLD })
            expect(b.manga[0]!.readingStatus).toBeUndefined()
        })

        // Holds the account's answers until `release`, or only those to what is sent there.
        function slowAccount(method?: string) {
            const usual = fetchMock.getMockImplementation()!
            let release = () => {}
            const held = new Promise<void>(resolve => (release = resolve))
            let isAsked = false
            fetchMock.mockImplementation(async (input, init) => {
                const answer = await usual(input, init)
                const isHeld = method === undefined || init?.method === method
                if (isHeld && !String(input).startsWith("https://graphql.anilist.co")) {
                    isAsked = true
                    await held
                }
                return answer
            })
            return { asked: () => vi.waitFor(() => expect(isAsked).toBe(true)), release }
        }

        it("without holding up the page", async () => {
            const { a, settle } = await start()
            await settle()
            const { asked, release } = slowAccount()
            const shown = await say(a, "change", async () => {
                await asked()
                expect(linkThere()).toBe(OLD)
                release()
                await isTold(NEW)()
            })
            expect(shown).toMatchObject({ isChanged: true })
        })

        it("also when a sync that began before is still on its way", async () => {
            const { a, settle } = await start()
            await settle()
            const { asked, release } = slowAccount("POST")
            await on(a, async () => {
                await readHere("t", 10)
                const before = runAccountSync()
                await asked()
                await titles.changeAnilistLink("t", OLD, NEW)
                const telling = tellOtherDevices()
                release()
                await before
                await telling
            })
            expect(linkThere()).toBe(NEW)
        })

        it("and is changed all the same when the account does not answer", async () => {
            const { a, b, settle } = await start()
            await settle()
            await withoutAccount(async () => {
                expect(await say(a, "change")).toMatchObject({ isChanged: true })
            })
            expect([a.manga[0]!.anilistId, linkThere()]).toEqual([NEW, OLD])
            await converge(a, b)
            expect(b.manga[0]!.anilistId).toBe(NEW)
        })

        it.each([
            ["there is no account", { token: undefined }],
            ["it is only asked by hand", { autoSync: false }],
            ["the account no longer knows this device", { invalid: true }]
        ])("but asks nothing when %s", async (_when, profile) => {
            const { a, settle } = await start()
            await settle()
            a.profile = { ...(a.profile as object), ...profile }
            const before = accountRequests()
            await say(a, "change", () => new Promise(resolve => setImmediate(resolve)))
            expect(a.manga[0]!.anilistId).toBe(NEW)
            expect(accountRequests()).toBe(before)
        })
    })

    describe("while the account does not answer another device", () => {
        async function takenOff(switches: object = ALL) {
            const all = await start({}, { switches })
            await all.settle()
            await say(all.a, "change")
            await sync(all.a)
            all.list.delete(OLD)
            return all
        }

        it("is not dropped there for the old entry, which the reader took off", async () => {
            const { a, b, settle } = await takenOff()
            await withoutAccount(() => finish(b))
            expect(b.manga[0]!.readingStatus).toBeUndefined()
            later(60)
            await settle()
            expect([a, b].map(d => [d.manga[0]!.anilistId, d.manga[0]!.readingStatus])).toEqual([
                [NEW, undefined],
                [NEW, undefined]
            ])
        })

        it("any title taken off AniList is dropped once it does", async () => {
            const { a, b, list, settle, here } = await start()
            await settle()
            list.delete(OLD)
            await withoutAccount(async () => {
                await finish(b)
                later(60)
                await finish(b)
            })
            expect(b.manga[0]!.readingStatus).toBeUndefined()
            await finish(b)
            expect(b.manga[0]!.readingStatus).toBe("dropped")
            await converge(a, b)
            expect(here()).toEqual(["dropped", "dropped"])
        })

        it.each([
            ["there is none", { token: undefined }],
            ["it is only asked by hand", { autoSync: false }]
        ])("any title taken off AniList is dropped as before when %s", async (_when, profile) => {
            const { b, list, settle } = await start()
            await settle()
            b.profile = { ...(b.profile as object), ...profile }
            list.delete(OLD)
            await withoutAccount(() => finish(b))
            expect(b.manga[0]!.readingStatus).toBe("dropped")
        })
    })

    describe("and a device that is set up later", () => {
        it("takes over what the reader paused on AniList, as for any title", async () => {
            const { list } = await start()
            later(24 * 60)
            server.change(list, OLD, { status: "PAUSED" })
            later(24 * 60)
            const c = await third()
            await finish(c)
            expect(c.manga[0]!.readingStatus).toBe("paused")
        })

        it("sends AniList what the reader paused here, as for any title", async () => {
            const { entry } = await start(PAUSED())
            const c = await third()
            await finish(c)
            expect(entry(OLD)).toEqual([9, "PAUSED"])
        })

        // To that device the change looks like the two above: the account does not say when a title got its link.
        it.fails("does not take over that the new entry was paused before the change", async () => {
            const { a, settle } = await start({}, { there: { status: "PAUSED" } })
            await settle()
            await say(a, "change")
            await settle()
            const c = await third()
            await finish(c)
            expect(c.manga[0]!.readingStatus).toBeUndefined()
        })

        it.fails("does not send the new entry the pause from before the change", async () => {
            const { a, entry, settle } = await start(PAUSED())
            await settle()
            await say(a, "change")
            await settle()
            await finish(await third())
            expect(entry()).toEqual([9, "CURRENT"])
        })
    })

    it("can be taken back for 30 days, whatever the title is named by then", async () => {
        const { a, settle } = await start()
        await settle()
        await say(a, "change")
        await settle()
        await on(a, async () => void (await db.manga.update("t", { title: "Title 8 (Official)" })))
        later(29 * 24 * 60)
        expect(await asked(a)).toMatchObject({ isChanged: true })
        later(2 * 24 * 60)
        expect(await asked(a)).toBeNull()
    })

    it("can still be taken back once the cover pass has looked at it again", async () => {
        const { a } = await start()
        await say(a, "change")
        const [old, now] = [
            { id: OLD, title: "Old" },
            { id: NEW, title: NAME }
        ]
        await withConfig(a, () => noteLinkDoubt("t", { name: NAME, from: old, to: now }))
        expect(await asked(a)).toMatchObject({ isChanged: true })
        await withConfig(a, () => noteLinkDoubt("t", { name: "Title 9", from: now, to: { id: 9, title: "Title 9" } }))
        expect(await asked(a)).toMatchObject({ isChanged: true, to: { id: NEW } })
    })

    it("takes the answers of two tabs one after the other", async () => {
        const { a, settle } = await start()
        await settle()
        await say(a, "change")
        await say(a, "undo")
        await withConfig(a, async () => {
            const send = (answer: Answer) => {
                const request = { type: "anilist:link-answer", mangaId: "t", from: OLD, to: NEW, answer }
                return linkHandlers["anilist:link-answer"]!(request as never, ctx)
            }
            expect(await Promise.all([send("change"), send("undo")])).toMatchObject([
                { question: { isChanged: true } },
                { question: { isChanged: false } }
            ])
            // Each of the two started a sync of its own. This waits for both.
            await tellOtherDevices()
        })
        expect(a.manga[0]!.anilistId).toBe(OLD)
    })

    it.each(SEEDS)("comes to rest on three devices, moved, and with an account that is away (seed %i)", async seed => {
        const random = rng(seed + 100)
        const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
        const there = pick(["CURRENT", "PAUSED", "DROPPED"])
        const extra: Partial<LibraryManga> = pick([{}, PAUSED()])
        const { a, b, list, entry } = await start(extra, { there: { status: there } })
        server.change(list, OLD, { status: extra.readingStatus ? "PAUSED" : "CURRENT" })
        const c = await third()
        const everyone = async () => {
            for (let i = 0; i < 3; i++) {
                for (const device of [a, b, c]) {
                    await finish(device)
                    await sync(device)
                    later(60)
                }
            }
        }
        await everyone()
        await say(a, "change")
        const steps = [
            // A device that did not hear of the change by then takes this for a merge, or for a new title.
            async () => {
                await everyone()
                await on(a, () => relinkHere("t"))
            },
            // The account knows of the change by then. Until it does, another device only sees that the entry is gone.
            async () => {
                await sync(a)
                list.delete(OLD)
            },
            () => sync(b),
            () => sync(c),
            () => part(a),
            () => part(b),
            () => finish(c),
            () => withoutAccount(() => finish(b)),
            () => withoutAccount(() => finish(c)),
            () => withConfig(b, runAniListImport),
            () => withConfig(c, runAniListImport)
        ]
        for (const step of shuffle(steps, random)) {
            later(1 + Math.floor(random() * 90))
            await step()
        }
        await everyone()
        const held = [["other:manga:n", NEW, extra.readingStatus]]
        expect([a, b, c].map(d => d.manga.map(m => [m.id, m.anilistId, m.readingStatus]))).toEqual([held, held, held])
        expect(entry()).toEqual([9, there])
        expect(list.has(OLD)).toBe(false)
        const saved = server.saved.length
        await everyone()
        expect(server.saved).toHaveLength(saved)
    })
})
