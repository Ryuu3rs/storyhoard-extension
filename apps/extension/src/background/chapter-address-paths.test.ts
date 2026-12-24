import { beforeAll, describe, expect, it } from "vitest"
import { FORMS, siteOf, webOf, type Chapter, type ReaderSite } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { keptOf, type Kept } from "../test-support/released-library"
import { rowsOf, startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// Every form a chapter address takes, on a site added in every way, through every path that stores chapters: whichever
// path runs, a series is one title, a chapter one entry under its own number, and the position the furthest chapter
// read. Each path starts from the same library, and reads at the www twin of the address the site was added at. New
// forms go into FORMS, new paths into PATHS below.

const ENTRY = () => import("../../entrypoints/background")
const forms = Object.keys(FORMS)
// The first two have no later page: their address ends in the file or the query. The third is read wrong (see the end).
const paged = forms.filter(form => !["file", "query", "only-a-number"].includes(form))
const third = (site: ReaderSite) => site.before[2]![0]
const newest = (site: ReaderSite) => site.after.at(-1)!
const everything = (site: ReaderSite) => [...site.before, ...site.after]

// A site is only ever added from one of its chapters, never from the page of a series.
const WAYS: Record<string, { forms: string[]; add: (site: ReaderSite, worker: WholeWorker) => Promise<string> }> = {
    chapter: { forms, add: async site => site.at(third(site)) },
    later: { forms: paged, add: async site => site.at(third(site), { page: 3 }) },
    // Tracked as a detected title before the site was added.
    detected: {
        forms,
        add: async (site, worker) => {
            await worker.visit(site.at(site.before[0]![0]))
            return site.at(third(site))
        }
    }
}
const SITES = Object.entries(WAYS).flatMap(([way, { forms }]) => forms.map(form => siteOf(form, way)))
// Chapter addresses that end in a query are not followed: such a site only tracks what is read.
const isFollowed = (site: ReaderSite) => site.form !== "query"

let listOnChapters = false
let listed: (site: ReaderSite) => readonly Chapter[]
const page = webOf(
    SITES,
    site => listed(site),
    () => listOnChapters
)
const start = (device?: SavedDevice, account?: FakeAccount) =>
    startWorker(ENTRY, { page, ...(account && { api: (url, init) => accountAnswer(account, url, init) }) }, device)

// What several tests start from is made once.
const once = <T>(make: () => Promise<T>) => {
    let made: Promise<T> | undefined
    return () => (made ??= make())
}

// The library every path starts from. The newest chapters are not out yet.
const added = once(async () => {
    listed = site => site.before
    const worker = await start()
    for (const [way, { forms, add }] of Object.entries(WAYS))
        for (const site of SITES.filter(({ form, name }) => forms.includes(form) && name === `${form}-${way}`)) {
            const url = await add(site, worker)
            await worker.visit(url)
            const answer = await worker.add(url)
            if (answer["ok"] !== true) throw new Error(`${site.name} was not added: ${JSON.stringify(answer)}`)
            await worker.visit(site.at(third(site)))
        }
    return worker.save()
})
const afterCheck = once(async () => {
    const worker = await start(await added())
    listed = everything
    const { status } = await worker.check()
    expect(status).toMatchObject({ failed: 0, errors: [], emptyLists: {}, shortLists: {} })
    return worker.save()
})
const readElsewhere = SITES.filter(site => site.name.endsWith("-chapter"))
const afterSync = once(async () => {
    const account = new FakeAccount()
    const link = { type: "account:link", token: "made-up-token" }
    const first = await start(await afterCheck(), account)
    await first.ask(link)
    await first.ask({ type: "account:sync" })
    const other = await start(undefined, account)
    await other.ask(link)
    await other.ask({ type: "account:sync" })
    listed = everything
    for (const site of readElsewhere) {
        const url = site.at(newest(site)[0], { www: true })
        await other.visit(url)
        await other.add(url)
    }
    await other.check()
    return other.save()
})

const SYNC = "a sync to a device that adds the site too"
type Path = {
    run: () => Promise<SavedDevice>
    // Whether it stores the whole list, or only the chapters that were opened.
    whole: boolean
    // The furthest chapter read by then.
    read: (site: ReaderSite) => Chapter
    // The sites it runs on, when not all of them.
    sites?: ReaderSite[]
}
const PATHS: Record<string, Path> = {
    "opening the next chapter": {
        whole: false,
        read: site => site.after[0]!,
        run: async () => {
            const worker = await start(await added())
            listed = everything
            for (const site of SITES)
                await worker.visit(site.at(site.after[0]![0], { www: true }), { withPanel: false })
            return worker.save()
        }
    },
    "the list on a chapter's page": {
        whole: true,
        read: newest,
        run: async () => {
            const worker = await start(await added())
            listed = everything
            listOnChapters = true
            for (const site of SITES) await worker.visit(site.at(newest(site)[0], { www: true }))
            listOnChapters = false
            return worker.save()
        }
    },
    "a check": { whole: true, read: site => site.before[2]!, run: afterCheck },
    "a list refresh": {
        whole: true,
        read: site => site.before[2]!,
        run: async () => {
            const device = await added()
            const worker = await start(device)
            listed = everything
            for (const { id } of rowsOf<{ id: string }>(device, "manga"))
                await worker.ask({ type: "chapter:adjacent", mangaId: id })
            return worker.save()
        }
    },
    "a backup restored on another device": {
        whole: true,
        read: site => site.before[2]!,
        run: async () => {
            const envelope = await (await start(await afterCheck())).ask({ type: "data:export" })
            const other = await start()
            await other.ask({ type: "data:import", envelope })
            return other.save()
        }
    },
    [SYNC]: { whole: true, read: newest, sites: readElsewhere, run: afterSync }
}

describe.each(Object.entries(PATHS))("chapters stored by %s", (name, { run, whole, read, sites = SITES }) => {
    let device: SavedDevice
    beforeAll(async () => {
        device = await run()
    }, 60_000)

    // What is wrong, by site.
    const wrong = (look: (site: ReaderSite, kept: Kept) => unknown) =>
        Object.fromEntries(
            sites.flatMap(site => {
                const found = look(site, keptOf(device, site))
                return found === undefined ? [] : [[site.name, JSON.stringify(found)]]
            })
        )

    it("belong to one title for each series", () => {
        expect(wrong((_, { titles }) => (titles === 1 ? undefined : titles))).toEqual({})
        expect(rowsOf(device, "manga")).toHaveLength(SITES.length)
    })

    it("are one entry each, under their own number", () => {
        const misfiled = (site: ReaderSite, { chapters }: Kept) => {
            const right = everything(site)
                .toSorted((a, b) => a[1] - b[1])
                .map(([ending, number]) => `${ending}=${number}`)
            const found = chapters.map(([ending, number]) => `${ending}=${number}`)
            const isRight =
                whole && isFollowed(site)
                    ? found.join() === right.join()
                    : found.every((row, at) => right.includes(row) && found.indexOf(row) === at) &&
                      found.some(row => row.startsWith(`${read(site)[0]}=`))
            return isRight ? undefined : found
        }
        expect(wrong(misfiled)).toEqual({})
    })

    it("leave the position at the furthest chapter read", () => {
        const moved = (site: ReaderSite, { position, lowered }: Kept) => {
            if (name === SYNC && site.form === "part-of-a-title") return undefined // See the end.
            return position === read(site)[1] && !lowered ? undefined : position
        }
        expect(wrong(moved)).toEqual({})
    })
})

// Wrong today. Once one is fixed, the exception made for it above goes too.
describe("known to be wrong", () => {
    it.fails("a site whose chapters are only a number, added on a later page, keeps its series together", async () => {
        const site = siteOf("only-a-number", "late")
        const worker = await startWorker(ENTRY, { page: webOf([site], () => site.before) })
        const url = site.at(third(site), { page: 3 })
        await worker.visit(url)
        await worker.add(url)
        for (const [ending] of site.before) await worker.visit(site.at(ending, { page: 3 }))
        const names = rowsOf<{ sourceMangaId: string }>(await worker.save(), "manga").map(row => row.sourceMangaId)
        expect(names).toEqual([site.name])
    })

    it.fails("a later part of a titled chapter read on a second device moves its position there", async () => {
        const site = readElsewhere.find(site => site.form === "part-of-a-title")!
        const { position, chapters } = keptOf(await afterSync(), site)
        // The chapter itself is there and read.
        if (!chapters.some(([ending, , read]) => ending === newest(site)[0] && read)) return
        expect(position).toBe(newest(site)[1])
    })
})
