import { readFileSync } from "node:fs"
import { beforeAll, describe, expect, it } from "vitest"
import type { Chapter, ReaderSite } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount, type Row } from "../test-support/fake-account"
import { AHEAD_NUMBER, keptOf, LIBRARY, page, READ_AHEAD, SITES, type Kept } from "../test-support/released-library"
import { rowsOf, startWorker, type SavedDevice } from "../test-support/whole-worker"

// A library that 0.35.3 wrote with its own code (fixtures/released-0.35.3) is opened by this version, and its reader
// goes on: sites of every address form, added in every way, on both addresses of a site. What was right in any one
// step says little: the bugs came in the step after the update that nobody had tried, so everything is looked at after
// every step, in both orders.

const ENTRY = () => import("../../entrypoints/background")
const LINK = { type: "account:link", token: "made-up-token" }
const fixture = (name: string) =>
    JSON.parse(readFileSync(new URL(`../../fixtures/released-0.35.3/${name}`, import.meta.url), "utf8"))
const released: SavedDevice & { account: Row[] } = fixture("library.json")

type Step = { name: string; kept: Record<string, Kept>; titles: number; checked?: Awaited<ReturnType<Check>> }
type Check = Awaited<ReturnType<typeof startWorker>>["check"]
const take = (name: string, device: SavedDevice): Step => ({
    name,
    kept: Object.fromEntries(SITES.map(site => [site.name, keptOf(device, site)])),
    titles: rowsOf(device, "manga").length
})

// A chapter list site by site is followed only where the site was added.
const addedHosts = new Set(LIBRARY.flatMap(({ site, addedOn }) => (addedOn ? [site.host] : [])))
// A site whose chapter addresses end in a query is not followed at all: it says so and only tracks what is read.
const followed = SITES.filter(site => addedHosts.has(site.host) && site.form !== "query")
const numbers = (site: ReaderSite) => new Map<string, number>([...site.before, ...site.after])

// What does not hold, by site; an empty object when all of it does.
const wrong = (sites: ReaderSite[], look: (site: ReaderSite) => unknown) =>
    Object.fromEntries(
        sites.flatMap(site => {
            const found = look(site)
            return found === undefined || (Array.isArray(found) && found.length === 0) ? [] : [[site.name, found]]
        })
    )

describe.each(["check", "visit"] as const)("a library of 0.35.3, after the update a %s first", first => {
    const steps: Step[] = []
    const account = new FakeAccount()
    let listed: (site: ReaderSite) => readonly Chapter[] = site => site.before

    beforeAll(async () => {
        const web = {
            page: page(site => listed(site)),
            api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init)
        }
        const worker = await startWorker(ENTRY, web, released)
        const after = async (name: string, checked?: Step["checked"]) =>
            steps.push({ ...take(name, await worker.save()), ...(checked && { checked }) })
        const check = async (name: string) => after(name, await worker.check())
        const read = async (name: string, chapter: (site: ReaderSite) => string) => {
            for (const { site, at } of LIBRARY) await worker.visit(at(chapter(site)))
            await after(name)
        }

        steps.push(take("in 0.35.3", released))
        await worker.updated()
        const firstSync = async (name: string) => {
            await worker.ask(LINK)
            await worker.ask({ type: "account:sync" })
            await after(name)
        }
        if (first === "check") await firstSync("first start and sync")
        else await after("first start")
        const next = (site: ReaderSite) => site.after[0]![0]
        if (first === "check") {
            await check("first check")
            await read("the last read chapter again", site => site.before[2]![0])
            listed = site => [...site.before, site.after[0]!]
            await check("a check with one more chapter out")
            await read("that chapter", next)
        } else {
            listed = site => [...site.before, site.after[0]!]
            await read("a chapter that just came out", next)
            await check("first check")
        }
        listed = site => [...site.before, ...site.after]
        await check("a check with all chapters out")
        await check("a check with nothing new")
        await firstSync("the last sync")
    }, 60_000)

    const over = (look: (now: Kept, before: Kept, site: ReaderSite, step: Step) => unknown) =>
        wrong(SITES, site =>
            steps.slice(1).flatMap((step, index) => {
                const found = look(step.kept[site.name]!, steps[index]!.kept[site.name]!, site, step)
                return found === undefined ? [] : [`${step.name}: ${JSON.stringify(found)}`]
            })
        )

    it("keeps one title for each series", () => {
        expect(over(now => (now.titles === 1 ? undefined : now.titles))).toEqual({})
        expect(steps.map(step => step.titles)).toEqual(steps.map(() => SITES.length))
    })

    it("lists no chapter twice", () => {
        const twice = (now: Kept) => {
            const endings = now.chapters.map(([ending]) => ending)
            const found = now.chapters.filter(
                ([ending, number], index) =>
                    endings.indexOf(ending) !== index || now.chapters.some((row, at) => at < index && row[1] === number)
            )
            return found.length > 0 ? now.chapters : undefined
        }
        expect(over(twice)).toEqual({})
    })

    it("keeps every chapter that was read marked as read, with its place in the history", () => {
        const lost = (now: Kept, before: Kept) => {
            const kept = new Set(now.chapters.flatMap(([ending, , done, seen]) => (done && seen ? [ending] : [])))
            const gone = before.chapters.filter(([ending, , done]) => done && !kept.has(ending))
            return gone.length > 0 ? gone : undefined
        }
        expect(over(lost)).toEqual({})
    })

    it("never lowers a reading position", () => {
        const lower = (now: Kept, before: Kept) =>
            now.lowered || !(now.position! >= before.position!) ? [before.position, now.position] : undefined
        expect(over(lower)).toEqual({})
        expect(steps.at(-1)!.kept[READ_AHEAD]!.position).toBe(AHEAD_NUMBER)
    })

    it("moves the position to the chapter that is read", () => {
        const last = steps.at(-1)!
        const moved = wrong(
            SITES.filter(site => site.name !== READ_AHEAD),
            site => {
                const { position } = last.kept[site.name]!
                return position === site.after[0]![1] ? undefined : position
            }
        )
        expect(moved).toEqual({})
    })

    it("lists every chapter under its own number once the site was checked", () => {
        const listOf = (step: Step, chapters: (site: ReaderSite) => readonly Chapter[]) =>
            wrong(followed, site => {
                const rows = step.kept[site.name]!.chapters.map(([ending, number]) => [ending, number])
                const right = [...chapters(site)].sort((a, b) => a[1] - b[1])
                return JSON.stringify(rows) === JSON.stringify(right) ? undefined : rows
            })
        const checks = steps.filter(step => step.checked)
        expect(listOf(checks.at(-3)!, site => [...site.before, site.after[0]!])).toEqual({})
        expect(listOf(checks.at(-2)!, site => [...site.before, ...site.after])).toEqual({})
        expect(listOf(checks.at(-1)!, site => [...site.before, ...site.after])).toEqual({})
    })

    it("announces a title when a later chapter came out, and at no other time", () => {
        for (const [index, step] of steps.entries()) {
            if (!step.checked) continue
            const top = (at: Step, site: ReaderSite, all: boolean) =>
                Math.max(
                    ...at.kept[site.name]!.chapters.flatMap(([ending, , done]) =>
                        all || !done ? [numbers(site).get(ending)!] : []
                    )
                )
            // The first check of a title only learns what is out.
            const before = steps[index - 1]!
            const news = followed.filter(
                site => before.kept[site.name]!.checked && top(step, site, false) > top(before, site, true)
            )
            expect(step.checked.announced.toSorted(), step.name).toEqual(news.map(site => site.title).sort())
            expect(step.checked.told, step.name).toBe(news.length)
        }
        expect(steps.at(-2)!.checked!.announced).toEqual([])
    })

    it("checks every title without a complaint", () => {
        for (const { name, checked } of steps) {
            if (!checked) continue
            const { failed, errors, emptyLists, shortLists, skippedSources, needsRelink } = checked.status
            expect({ failed, errors, emptyLists, shortLists, skippedSources, needsRelink }, name).toEqual({
                failed: 0,
                errors: [],
                emptyLists: {},
                shortLists: {},
                skippedSources: {},
                needsRelink: {}
            })
        }
    })

    it("keeps rating, tags, notes and name", () => {
        const [before] = steps
        for (const step of steps)
            expect(wrong(SITES, site => step.kept[site.name]!.kept)).toEqual(
                wrong(SITES, site => before!.kept[site.name]!.kept)
            )
    })

    it("leaves each series once in the account, as far as it was read", () => {
        const live = [...account.rows.values()].filter(row => !row.deleted)
        expect(live).toHaveLength(SITES.length)
        const last = steps.at(-1)!
        const read = live.map(row => [row["title"], row["lastReadChapterNumber"]])
        expect(Object.fromEntries(read)).toEqual(
            Object.fromEntries(SITES.map(site => [site.title, last.kept[site.name]!.position]))
        )
    })
})

// Read by 0.35.3 as chapter 11, so the half and the whole one before it became one row.
describe("a half chapter in an .html address, read in 0.35.3", () => {
    it.each(["check", "visit"] as const)("stays one entry, marked as read, after a %s", async first => {
        const { site, at } = LIBRARY.find(({ site }) => site.name === "file-added")!
        const worker = await startWorker(ENTRY, { page: page(site => site.before) }, released)
        if (first === "check") await worker.check()
        else await worker.visit(at("11-5"))
        const { chapters } = keptOf(await worker.save(), site)
        expect(chapters.filter(([, , read]) => read)).toEqual([["11-5", 11.5, true, true]])
    })

    const PATHS = ["file-added", "file-seen"].flatMap(name =>
        [
            ["11", "11-5", "check"],
            ["11", "check", "11-5"],
            ["11-5", "11", "check"],
            ["check", "11", "11-5"],
            ["12", "11", "check"],
            ["11", "11", "check"]
        ].map(order => [name, order] as const)
    )
    it.each(PATHS)("%s keeps its mark and its row, opened in the order %j", async (name, order) => {
        const { site, at } = LIBRARY.find(({ site }) => site.name === name)!
        const worker = await startWorker(ENTRY, { page: page(site => site.before) }, released)
        let { position } = keptOf(await worker.save(), site)
        for (const step of order) {
            if (step === "check") await worker.check()
            else await worker.visit(at(step))
            const now = keptOf(await worker.save(), site)
            const half = now.chapters.find(([ending]) => ending === "11-5")
            expect(half?.slice(2), step).toEqual([true, true])
            expect(now.position, step).toBeGreaterThanOrEqual(position!)
            expect(now.lowered).toBe(false)
            position = now.position
        }
        const opened = new Set(["11-5", ...order.filter(step => step !== "check")])
        const { chapters } = keptOf(await worker.save(), site)
        expect(chapters).toContainEqual(["11-5", 11.5, true, true])
        expect(position).toBe(opened.has("12") ? 12 : 11.5)
        expect(
            chapters
                .filter(([, , read]) => read)
                .map(([ending]) => ending)
                .sort()
        ).toEqual([...opened].sort())
        expect(new Set(chapters.map(([, number]) => number)).size).toBe(chapters.length)
    })
})

describe("two devices with a half chapter in an .html address, read in 0.35.3", () => {
    const DEVICES = { A: "11", B: "11-5" } as const
    type Device = keyof typeof DEVICES
    const ORDERS = [
        "A B sA sB sA",
        "B A sA sB sA",
        "A sA B sB sA",
        "B sB A sA sB",
        "sB A sA B sB sA",
        "A sA sB B sB sA"
    ]
    it.each(ORDERS)(
        "one opens the whole chapter, the other the half, in the order %s",
        async order => {
            const files = LIBRARY.filter(({ site }) => site.form === "file")
            const account = new FakeAccount()
            account.holds(structuredClone(released.account))
            const web = {
                page: page(site => site.before),
                api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init)
            }
            const saved: Record<Device, SavedDevice> = { A: released, B: structuredClone(released) }
            let now = released.at
            for (const step of order.split(" ")) {
                const device = step.at(-1) as Device
                const worker = await startWorker(ENTRY, web, { ...saved[device], at: now })
                if (step.startsWith("s")) {
                    await worker.ask(LINK)
                    await worker.ask({ type: "account:sync" })
                } else for (const { at } of files) await worker.visit(at(DEVICES[device]))
                const before = saved[device]
                saved[device] = await worker.save()
                now = saved[device].at
                for (const { site } of files) {
                    const [was, is] = [keptOf(before, site), keptOf(saved[device], site)]
                    expect(is.position, `${site.name} ${step}`).toBeGreaterThanOrEqual(was.position!)
                    expect([is.titles, is.lowered]).toEqual([1, false])
                    const marks = is.chapters.flatMap(([ending, , read]) => (read ? [ending] : []))
                    expect(marks, `${site.name} ${step}`).toContain("11-5")
                }
            }
            for (const { site } of files) {
                expect([keptOf(saved.A, site).position, keptOf(saved.B, site).position]).toEqual([11.5, 11.5])
                const rows = [...account.rows.values()].filter(row => !row.deleted && row["title"] === site.title)
                expect(rows.map(row => row["lastReadChapterNumber"])).toEqual([11.5])
            }
        },
        60_000
    )
})

it("restores a backup of 0.35.3 and goes on from it", async () => {
    const worker = await startWorker(ENTRY, { page: page(site => [...site.before, site.after[0]!]) })
    await worker.ask({ type: "data:import", envelope: fixture("backup.json") })
    const restored = take("restored", await worker.save())
    const before = take("in 0.35.3", released)
    expect(restored.titles).toBe(SITES.length)
    expect(restored.kept).toEqual(before.kept)

    // A restored site stays off until the reader turns it on from one of its pages.
    for (const { site, at, addedOn } of LIBRARY) {
        if (!addedOn) continue
        const url = at(site.before[2]![0])
        await worker.visit(url, { withPanel: false })
        expect(await worker.turnOn(url), url).toMatchObject({ ok: true })
        // One added on a later page of a chapter is put right by the next chapter read there.
        if (site.name === "page-added-late") await worker.visit(url)
    }
    const { announced, told } = await worker.check()
    const checked = take("checked", await worker.save())
    expect(checked.titles).toBe(SITES.length)
    expect(
        wrong(followed, site => {
            const { chapters, position } = checked.kept[site.name]!
            const rows = JSON.stringify(chapters.map(([ending, number]) => [ending, number]))
            const right = [...site.before, site.after[0]!].sort((a, b) => a[1] - b[1])
            return rows === JSON.stringify(right) && position! >= before.kept[site.name]!.position! ? undefined : rows
        })
    ).toEqual({})
    const known = followed.filter(site => before.kept[site.name]!.checked)
    expect(announced.toSorted()).toEqual(known.map(site => site.title).sort())
    expect(told).toBe(known.length)
}, 60_000)

it("fills a new device from an account that 0.35.3 filled", async () => {
    const account = new FakeAccount()
    account.holds(structuredClone(released.account))
    const worker = await startWorker(ENTRY, {
        page: page(site => site.before),
        api: (url, init) => accountAnswer(account, url, init)
    })
    await worker.ask(LINK)
    await worker.ask({ type: "account:sync" })
    const [here, there] = [take("here", await worker.save()), take("in 0.35.3", released)]
    const told = ({ kept }: Step) => SITES.map(({ name }) => [name, kept[name]!.position, kept[name]!.kept])
    expect(here.titles).toBe(SITES.length)
    expect(told(here)).toEqual(told(there))
})

it("keeps marks and history of 0.35.3 on a title that another device has moved to its added site since", async () => {
    const account = new FakeAccount()
    account.holds(structuredClone(released.account))
    const seen = released.account.filter(row => String(row["sourceId"]).startsWith("detected:") && !row.deleted)
    const moved = SITES.filter(site => seen.some(row => row["sourceMangaId"] === site.name))
    const clientUpdatedAt = released.at + 1000
    for (const row of seen) {
        const sourceId = String(row["sourceId"]).slice("detected:".length)
        const clientId = `${sourceId}:manga:${String(row["sourceMangaId"])}`
        account.apply([{ ...row, sourceId, clientId, clientUpdatedAt }])
        account.apply([{ ...row, deleted: true, clientUpdatedAt }])
    }
    const web = {
        page: page(site => site.before),
        api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init)
    }
    const worker = await startWorker(ENTRY, web, released)
    await worker.updated()
    await worker.ask(LINK)
    await worker.ask({ type: "account:sync" })
    const [now, before] = [await worker.save(), take("in 0.35.3", released)]
    expect(moved.length).toBeGreaterThan(15)
    expect(rowsOf<{ sourceId: string }>(now, "manga").filter(row => row.sourceId.startsWith("detected:"))).toEqual([])
    expect(take("after the sync", now).titles).toBe(SITES.length)
    expect(moved.map(site => keptOf(now, site))).toEqual(moved.map(({ name }) => before.kept[name]))
})
