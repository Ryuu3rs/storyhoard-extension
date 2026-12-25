import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { FORMS, siteOf, webOf, type Chapter, type ReaderSite } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount, type Row } from "../test-support/fake-account"
import { keptOf, SITES } from "../test-support/released-library"
import { rowsOf, startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// A part or a half of a chapter keeps its reading when the whole chapter is opened after it, also while no list of the
// series has told the two apart yet: right after the site was added, or after an update from a release that filed both
// under one number.

const ENTRY = () => import("../../entrypoints/background")
const released: SavedDevice & { account: Row[] } = JSON.parse(
    readFileSync(new URL("../../fixtures/released-0.35.3/library.json", import.meta.url), "utf8")
)
// A series of that library whose site now also lists these chapters.
const releasedSite = (name: string, before: Chapter[]): ReaderSite => ({
    ...SITES.find(site => site.name === name)!,
    before,
    after: []
})
const listedNow = (sites: ReaderSite[]) => webOf(sites, ({ before }) => before)
const addFrom = async (worker: WholeWorker, url: string) => {
    await worker.visit(url)
    expect(await worker.add(url), url).toMatchObject({ ok: true })
}
const readOf = (device: SavedDevice, site: ReaderSite) =>
    keptOf(device, site).chapters.flatMap(([ending, number, read, inHistory]) =>
        read && inHistory ? [[ending, number]] : []
    )

describe("a part that 0.35.3 filed under its whole chapter", () => {
    const FILED: [string, half: string, ReaderSite][] = [
        [
            "a half in a page file",
            "11-5",
            releasedSite("file-seen", [
                ["10", 10],
                ["11", 11],
                ["11-5", 11.5],
                ["12", 12]
            ])
        ],
        [
            "a part",
            "11-part-2",
            releasedSite("part-seen", [
                ["10", 10],
                ["11", 11],
                ["11-part-1", 11.1],
                ["11-part-2", 11.2],
                ["12", 12]
            ])
        ]
    ]
    const ORDERS = ["whole check", "check whole", "whole half check", "whole whole check", "half whole check"]

    describe.each(FILED)("%s (%s)", (_name, half, site) => {
        const both = site.before.filter(([ending]) => ending === "11" || ending === half)
        const [, [, halfNumber]] = both as [Chapter, Chapter]

        it.each(ORDERS)("stays read once the site is added, in the order: %s", async order => {
            const worker = await startWorker(ENTRY, { page: listedNow([site]) }, released)
            await worker.updated()
            await addFrom(worker, site.at("10"))
            let { position } = keptOf(await worker.save(), site)
            for (const step of order.split(" ")) {
                if (step === "check") await worker.check()
                else await worker.visit(site.at(step === "whole" ? "11" : half))
                const device = await worker.save()
                const now = keptOf(device, site)
                expect(now.position, step).toBeGreaterThanOrEqual(position!)
                expect(readOf(device, site), step).toContainEqual([half, halfNumber])
                position = now.position
            }
            const device = await worker.save()
            expect(readOf(device, site)).toEqual(expect.arrayContaining(both.map(chapter => [...chapter])))
            expect(position).toBe(halfNumber)
        })

        it.each(["A a B b A", "B b A a B", "A B a b A", "B A b a B", "a A b B A"])(
            "stays read on two devices that open one each, in the order: %s",
            async order => {
                const account = new FakeAccount()
                account.holds(structuredClone(released.account))
                const web = {
                    page: listedNow([site]),
                    api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init)
                }
                const saved: Record<string, SavedDevice> = {}
                let now = released.at
                for (const device of ["A", "B"]) {
                    const worker = await startWorker(ENTRY, web, structuredClone(released))
                    await worker.updated()
                    await addFrom(worker, site.at("10"))
                    saved[device] = await worker.save()
                    now = Math.max(now, saved[device].at)
                }
                // A capital letter is a sync, a small one is what that device reads: A the whole chapter, B the part.
                for (const step of `${order} A B A`.split(" ")) {
                    const device = step.toUpperCase()
                    const before = keptOf(saved[device]!, site)
                    const worker = await startWorker(ENTRY, web, { ...saved[device]!, at: now })
                    if (step === device) {
                        await worker.ask({ type: "account:link", token: "made-up-token" })
                        await worker.ask({ type: "account:sync" })
                    } else await worker.visit(site.at(device === "A" ? "11" : half))
                    saved[device] = await worker.save()
                    now = saved[device].at
                    const { position, titles, lowered } = keptOf(saved[device], site)
                    expect(position, step).toBeGreaterThanOrEqual(before.position!)
                    expect({ titles, lowered }, step).toEqual({ titles: 1, lowered: false })
                }
                for (const device of ["A", "B"]) {
                    expect(keptOf(saved[device]!, site).position, device).toBe(halfNumber)
                    expect(readOf(saved[device]!, site), device).toContainEqual([half, halfNumber])
                }
                expect(readOf(saved["A"]!, site)).toContainEqual(["11", 11])
            },
            60_000
        )
    })
})

// The half and its whole chapter as every form of address writes them, and the chapters beside them.
const withHalf = Object.keys(FORMS).flatMap((form): [string, ReaderSite][] => {
    const site = siteOf(form, "beside")
    const has = (number: number) => site.before.some(chapter => chapter[1] === number)
    return has(11.5) && has(11) ? [[form, site]] : []
})
const named = (name: string, before: Chapter[]): [string, ReaderSite] => [
    name,
    { ...siteOf("plain", `${name}-beside`), before, after: [] }
]
const SERIES: [string, ReaderSite][] = [
    ...withHalf,
    named("parts", [
        ["10", 10],
        ["11", 11],
        ["11-part-1", 11.1],
        ["12", 12]
    ]),
    named("titled-parts", [
        ["10-the-calm", 10],
        ["11-the-end", 11],
        ["11-2-the-gate", 11.2],
        ["12-the-storm", 12]
    ]),
    named("titled-halves", [
        ["10-the-calm", 10],
        ["11-the-end", 11],
        ["11-5-the-gate", 11.5],
        ["12-the-storm", 12]
    ])
]

describe("a part read before its site was added", () => {
    it.each(["part whole", "whole part", "part whole part", "part whole check part"])(
        "stays beside the whole chapter on every form of address, in the order: %s",
        async order => {
            const sites = SERIES.map(([, site]) => site)
            expect(sites.length).toBeGreaterThan(12)
            const worker = await startWorker(ENTRY, { page: listedNow(sites) })
            const [first, ...later] = order.split(" ")
            const open = async (step: string) => {
                if (step === "check") await worker.check()
                else for (const site of sites) await worker.visit(site.at(site.before[step === "whole" ? 1 : 2]![0]))
            }
            for (const site of sites) await worker.visit(site.at(site.before[0]![0]))
            await open(first!)
            for (const site of sites) await addFrom(worker, site.at(site.before[0]![0]))
            for (const step of later) await open(step)
            await worker.check()
            const device = await worker.save()
            const right = (site: ReaderSite) => site.before.slice(0, 3).map(chapter => [...chapter])
            expect(SERIES.map(([name, site]) => [name, readOf(device, site)])).toEqual(
                SERIES.map(([name, site]) => [name, right(site)])
            )
        },
        60_000
    )
})

// 0.35.3 read the id of the site in "chapter-12-98125" as decimals: 12.98125. The row moves to 12 when the list is read,
// while the visit to the half, still filed as 12, moves on to 12.5.
describe("a chapter that 0.35.3 numbered by the id in its address", () => {
    const site = releasedSite("id-added", [
        ["10-98105", 10],
        ["11-98115", 11],
        ["12-98125", 12],
        ["12-5-98126", 12.5],
        ["13-98135", 13]
    ])
    it.each(["half check", "check half check", "half whole check", "whole half check"])(
        "keeps its reading and its marked page beside its half, in the order: %s",
        async order => {
            const device = structuredClone(released)
            const row = rowsOf<{ id: string; mangaId: string; url: string; sortKey: number }>(device, "chapters").find(
                ({ url }) => url === site.at("12-98125")
            )!
            expect(row.sortKey).toBe(12.98125)
            const marks = device.databases.flatMap(({ stores }) => stores).find(({ name }) => name === "pageBookmarks")!
            const titles = { mangaTitle: "", chapterTitle: "", chapterUrl: row.url }
            const mark = { id: `${row.id}:3`, mangaId: row.mangaId, chapterId: row.id, pageIndex: 3, addedAt: 5 }
            marks.rows.push({ ...mark, ...titles })

            const worker = await startWorker(ENTRY, { page: listedNow([site]) }, device)
            await worker.updated()
            for (const step of order.split(" ")) {
                if (step === "check") await worker.check()
                else await worker.visit(site.at(step === "half" ? "12-5-98126" : "12-98125"))
            }
            const after = await worker.save()
            expect(readOf(after, site)).toEqual(site.before.slice(0, 4).map(chapter => [...chapter]))
            const marked = rowsOf<{ chapterId: string }>(after, "pageBookmarks").map(({ chapterId }) => chapterId)
            const chapter = rowsOf<{ id: string; url: string }>(after, "chapters").find(({ url }) => url === row.url)!
            expect(marked).toEqual([chapter.id])
        }
    )
})

describe("a half that is the first page opened of its series after the site was added", () => {
    const titled: Chapter[] = [
        ["1-the-calm", 1],
        ["1-5-homecoming", 1.5],
        ["2-the-end", 2]
    ]
    it.each(["", "?style=paged", "?from=chapter-3", "?ref=ch-3", "?ref=latest", "#comments"])(
        "is the half and not its whole chapter, opened with '%s' behind the address",
        async behind => {
            const [, site] = named("first-half", titled)
            const page = listedNow([site])
            const worker = await startWorker(ENTRY, { page: address => page(address.split(/[?#]/)[0]!) })
            await addFrom(worker, site.at("2-the-end"))
            await worker.visit(site.at("1-5-homecoming") + behind)
            await worker.check()
            expect(readOf(await worker.save(), site)).toEqual([
                ["1-5-homecoming", 1.5],
                ["2-the-end", 2]
            ])
        }
    )

    it("is the half where the page in its address has the number of the whole chapter", async () => {
        const site: ReaderSite = {
            ...siteOf("page", "first-half"),
            before: [
                ["1-read-online", 1],
                ["1_5-read-online", 1.5],
                ["2-read-online", 2]
            ],
            after: []
        }
        const worker = await startWorker(ENTRY, { page: listedNow([site]) })
        await addFrom(worker, site.at("1_5-read-online"))
        await worker.check()
        expect(readOf(await worker.save(), site)).toEqual([["1_5-read-online", 1.5]])
    })
})
