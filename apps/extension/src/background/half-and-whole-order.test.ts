import { describe, expect, it } from "vitest"
import { FORMS, siteOf, webOf, type Chapter, type ReaderSite } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import {
    absolute,
    addFrom,
    chapterAt,
    ENTRY,
    expected,
    forms,
    halfOf,
    kept,
    pageOf,
    shown
} from "../test-support/half-chapters"
import { keptOf } from "../test-support/released-library"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// A half chapter and the whole one before it are two chapters, also at addresses that end differently and on two devices
// of one account. Every order in which one device can open them is in the other half-and-whole-order.*.test.ts files.

// A reader that puts the page in the address, or a slash at its end, in one of the two only.
describe("a half chapter and its whole one at addresses that end differently", () => {
    const [folder, flat] = ["ending", "flat-ending"].map(form => siteOf(form, "ends")) as [ReaderSite, ReaderSite]
    const pages = (site: ReaderSite, ending: string, ...at: number[]) => at.map(page => site.at(ending, { page }))
    const ENDS: [string, ReaderSite, half: string[], whole: string[]][] = [
        ["the half read to page 3", folder, pages(folder, "11-5-vf", 1, 2, 3), pages(folder, "11-vf", 1)],
        ["both read to page 2", folder, pages(folder, "11-5-vf", 1, 2), pages(folder, "11-vf", 1, 2)],
        ["no page on the whole one", folder, pages(folder, "11-5-vf", 2), [folder.at("11-vf")]],
        ["a slash behind the half", folder, [`${folder.at("11-5-vf")}/`], [folder.at("11-vf")]],
        ["a slash behind the whole one", flat, [flat.at("11-5-vf")], [`${flat.at("11-vf")}/`]]
    ]
    describe.each(["half", "whole"])("the %s first", first => {
        it.each(ENDS)("stay two read chapters: %s", async (_, site, half, whole) => {
            const worker = await startWorker(ENTRY, { page: pageOf([site]) })
            shown.list = false
            for (const url of first === "half" ? [...half, ...whole] : [...whole, ...half]) await worker.visit(url)
            const device = await worker.save()
            const readings = rowsOf<{ type: string }>(device, "historyEvents").filter(
                ({ type }) => type === "completed"
            )
            const { position, chapters } = keptOf(device, site)
            const rows = chapters.map(([, ...row]) => row)
            expect({ position, rows, readings: readings.length }).toEqual({
                position: 11.5,
                rows: [
                    [11, true, true],
                    [11.5, true, true]
                ],
                readings: 2
            })
        })
    })
})

// Without a word for a chapter behind the name of the series it is not to be guessed: "/2-5-demo/3" can be a series and
// its chapter (see misreadFrom).
it.each([1, 3])("a half without a series folder keeps its row with page %i in its address", async page => {
    const site = siteOf("flat-ending", "late")
    const worker = await startWorker(ENTRY, { page: pageOf([site]) })
    shown.list = false
    await worker.visit(site.at("11-5-vf", { page }))
    await worker.visit(site.at("11-vf", { page: 1 }))
    expect(keptOf(await worker.save(), site).chapters).toHaveLength(2)
})

// A site can call a second upload by the number of the first and list only that one. When the address gives the number,
// a list, a visit and the split all read it there, so they agree and no round adds anything.
it("a second upload listed as the same chapter settles, with the first one opened between checks", async () => {
    const sites = Object.keys(FORMS).flatMap((form): ReaderSite[] => {
        const site = siteOf(form, "second")
        const [half, whole] = [halfOf(site), site.before[1]!]
        return half && whole[1] === 11 ? [{ ...site, before: [site.before[0]!, whole, [half[0], 11]] }] : []
    })
    const worker = await startWorker(ENTRY, {
        page: absolute(
            webOf(sites, site => site.before),
            sites.map(site => new URL(site.at(site.before[1]![0])).pathname)
        )
    })
    for (const site of sites) await addFrom(worker, site.at(site.before[0]![0]))
    const rounds: unknown[] = []
    for (let round = 0; round < 3; round++) {
        for (const site of sites) await worker.visit(site.at(site.before[1]![0]))
        await worker.check()
        const device = await worker.save()
        rounds.push([sites.map(site => keptOf(device, site)), rowsOf(device, "historyEvents")])
    }
    expect(rounds[1]).toEqual(rounds[0])
    expect(rounds[2]).toEqual(rounds[0])
    expect(sites.length).toBeGreaterThan(5)
})

// Added from an address with an id, so the text of the links gives the numbers and the list calls both uploads 11.
it("a second upload in a page file is no half on a site numbered by the text of its links", async () => {
    const site: ReaderSite = {
        ...siteOf("plain", "by-text"),
        before: [
            ["664275", 10],
            ["11.html", 11],
            ["11-2.html", 11],
            ["12.html", 12]
        ]
    }
    const whole = site.at("11.html")
    const worker = await startWorker(ENTRY, {
        page: absolute(
            webOf([site], site => site.before),
            [new URL(whole).pathname]
        )
    })
    await addFrom(worker, site.at("664275"))
    for (let round = 0; round < 3; round++) {
        await worker.visit(whole)
        await worker.ask({ type: "chapter:track", url: whole, label: "Chapter 11" })
        await worker.check()
        const { position, chapters } = keptOf(await worker.save(), site)
        expect({ position, numbers: chapters.map(([, number]) => number) }).toEqual({
            position: 11,
            numbers: [10, 11, 12]
        })
    }
})

// The number behind these is a title, a date or an id, so nothing shows a second chapter.
describe("a chapter opened at two addresses", () => {
    const TWICE = [
        ["11-2-years-later", "11-the-return"],
        ["11-2024-01-11", "11-2024-02-01"],
        ["11-9815", "11-9816"],
        ["11-5-vf", "11-5-vf?from=home"]
    ]
    it.each([...TWICE, ...TWICE.map(pair => pair.toReversed())])("stays one row: %s, then %s", async (...pair) => {
        const site: ReaderSite = { ...siteOf("title", "twice"), before: pair.map(ending => [ending!, 11]) }
        const worker = await startWorker(ENTRY, { page: pageOf([site]) })
        shown.list = false
        for (const ending of pair) await worker.visit(site.at(ending!))
        const { chapters, position } = keptOf(await worker.save(), site)
        expect({ position, rows: chapters.map(([, ...row]) => row) }).toEqual({
            position: 11,
            rows: [[11, true, true]]
        })
    })

    const HALF = ["11-5-vf", "11-the-return"]
    it.each([HALF, HALF.toReversed()])("is a half beside the whole one: %s, then %s", async (...pair) => {
        const before = pair.map((ending): Chapter => [ending!, ending === HALF[0] ? 11.5 : 11])
        const site: ReaderSite = { ...siteOf("title", "half"), before }
        const worker = await startWorker(ENTRY, { page: pageOf([site]) })
        shown.list = false
        for (const ending of pair) await worker.visit(site.at(ending!))
        const { chapters, position } = keptOf(await worker.save(), site)
        expect({ position, chapters }).toEqual({
            position: 11.5,
            chapters: [
                ["11-the-return", 11, true, true],
                ["11-5-vf", 11.5, true, true]
            ]
        })
    })
})

describe("two devices of one account", () => {
    // Device A read part 2 of chapter 5 when an older release filed it as 5. Then the title is set back to 3 on B.
    // Device A then syncs (A), opens the whole chapter 5 (w) and sees the list (l).
    const SET_BACK = ["AwlAB", "AlwAB", "AwAlAB", "AlAwBAB", "AwBllAB", "ABwlwAB"]
    it.each(SET_BACK)("stay where A reads on once B set the title back: %s", async turns => {
        const site: ReaderSite = {
            ...siteOf("part", "set-back"),
            before: ["3", "4", "5", "5-part-1", "5-part-2"].map(ending => [
                ending,
                Number(ending.replace("-part-", "."))
            ])
        }
        const account = new FakeAccount()
        const web: Web = { page: pageOf([site]), api: (url, init) => accountAnswer(account, url, init) }
        shown.list = false
        const sync = async (worker: WholeWorker) => {
            await worker.ask({ type: "account:link", token: "made-up-token" })
            await worker.ask({ type: "account:sync" })
        }
        const first = await startWorker(ENTRY, web)
        for (const ending of ["4", "5-part-2"]) await first.visit(site.at(ending))
        const saved = { A: await first.save() } as Record<Device, SavedDevice>
        const [title] = rowsOf<Record<string, unknown>>(saved.A, "manga")
        Object.assign(title!, { lastReadChapterNumber: 5, latestChapterNumber: 5 })
        const row = rowsOf<Record<string, unknown>>(saved.A, "chapters").find(({ sortKey }) => sortKey === 5.2)!
        Object.assign(row, { sortKey: 5, title: "Chapter 5" })

        const before = await startWorker(ENTRY, web, saved.A)
        await sync(before)
        saved.A = await before.save()
        const second = await startWorker(ENTRY, web, { databases: [], storage: {}, at: saved.A.at })
        await sync(second)
        await second.ask({ type: "library:numbers", mangaId: title!["id"], lastReadChapterNumber: 3 })
        await sync(second)
        saved.B = await second.save()

        let now = Math.max(saved.A.at, saved.B.at)
        for (const turn of turns) {
            const device = turn === "B" ? "B" : "A"
            const worker = await startWorker(ENTRY, web, { ...saved[device], at: now })
            shown.list = turn === "l"
            if (turn === device) await sync(worker)
            else await worker.visit(site.at(turn === "w" ? "5" : "4"))
            shown.list = false
            saved[device] = await worker.save()
            now = saved[device].at
        }
        expect([saved.A, saved.B].map(device => keptOf(device, site).position)).toEqual([5, 5])
        expect(keptOf(saved.A, site).chapters).toEqual(
            expect.arrayContaining([
                ["5", 5, true, true],
                ["5-part-2", 5.2, true, true]
            ])
        )
    })

    type Device = "A" | "B"
    const BOTH: (Record<Device, string> & { titled?: true })[] = [
        { A: "HW", B: "WH" },
        { A: "HN", B: "NH" },
        { A: "HW", B: "WH", titled: true },
        { A: "HN", B: "NH", titled: true }
    ]
    // Only the list of its series page tells such a half from "11-2-years-later", so both devices add the site.
    const titled: ReaderSite = {
        ...siteOf("title", "half-shared"),
        before: [
            ["10-the-calm", 10],
            ["11-homecoming", 11],
            ["11-5-last-light", 11.5],
            ["12-2-years-later", 12]
        ]
    }
    // Each device opens its next chapter (a, b) or syncs (A, B).
    const TURNS = ["aabbABA", "abABabABA", "aAbBaAbBA", "bBaAaAbBAB", "baBAbaBAB", "aaABbAbBA"]
    it.each(BOTH.flatMap(READ => TURNS.map(turns => [READ, turns] as const)))(
        "end with both chapters read: %o in the order %s",
        async (READ, turns) => {
            const sites = READ.titled ? [titled] : forms.map(form => siteOf(form, "shared"))
            const account = new FakeAccount()
            const page = READ.titled ? absolute(webOf(sites, site => site.before)) : pageOf(sites)
            const web: Web = { page, api: (url, init) => accountAnswer(account, url, init) }
            shown.list = false
            const first = await startWorker(ENTRY, web)
            for (const site of sites) await first.visit(site.at(site.before[0]![0]))
            if (READ.titled) await addFrom(first, titled.at("10-the-calm"))
            const sync = async (worker: WholeWorker) => {
                await worker.ask({ type: "account:link", token: "made-up-token" })
                await worker.ask({ type: "account:sync" })
            }
            await sync(first)
            const saved = { A: await first.save() } as Record<Device, SavedDevice>
            const second = await startWorker(ENTRY, web, undefined)
            await sync(second)
            // Two whole chapters show the half. The first of them is known on both devices then.
            if (!READ.A.includes("W")) for (const site of sites) await second.visit(site.at(site.before[0]![0]))
            if (READ.titled) await addFrom(second, titled.at("10-the-calm"))
            saved.B = await second.save()

            const opened = { A: 0, B: 0 }
            let now = Math.max(saved.A.at, saved.B.at)
            for (const turn of turns) {
                const device = turn.toUpperCase() as Device
                const worker = await startWorker(ENTRY, web, { ...saved[device], at: now })
                if (turn === device) await sync(worker)
                else {
                    const letter = READ[device][opened[device]++]!
                    for (const site of sites) await worker.visit(site.at(chapterAt(site, letter)[0]))
                }
                const before = saved[device]
                saved[device] = await worker.save()
                now = saved[device].at
                for (const site of sites) {
                    const is = keptOf(saved[device], site)
                    expect(is.position, `${site.name} ${turn}`).toBeGreaterThanOrEqual(keptOf(before, site).position!)
                    expect([is.titles, is.lowered]).toEqual([1, false])
                }
            }
            for (const site of sites) {
                const right = expected(site, READ.A)
                for (const device of [saved.A, saved.B]) {
                    const { read, position, listedTwice } = kept(device, site)
                    expect({ position, listedTwice }, site.name).toEqual({ position: right.position, listedTwice: 0 })
                    expect(read, site.name).toEqual(expect.arrayContaining(right.read))
                }
                const rows = [...account.live().values()].filter(row => row["title"] === site.title)
                expect(rows.map(row => row["lastReadChapterNumber"])).toEqual([right.position])
            }
        },
        60_000
    )
})
