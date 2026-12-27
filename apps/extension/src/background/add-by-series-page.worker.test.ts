import { readFileSync } from "node:fs"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { FakeAniList } from "../test-support/fake-anilist"
import { folderWeb, HARBOR, LANTERN, pageOf, SITES, titlesOn } from "../test-support/folder-sites"
import {
    quiet,
    rowsOf,
    startWorker,
    type SavedDevice,
    type WebPage,
    type WholeWorker
} from "../test-support/whole-worker"

// The reader pastes the address of a title's series page into the add field. Run on the real background, on a made-up
// site the reader added.

const ENTRY = () => import("../../entrypoints/background")
const HOST = "reader.example"
const SITE = `https://${HOST}`
const SERIES = `${SITE}/manga/lantern-keeper`
const ID = `${HOST}:manga:lantern-keeper`
const chapter = (n: number, series = "lantern-keeper") => `${SITE}/manga/${series}/chapter-${n}`
const links = (last: number, series?: string) =>
    Array.from({ length: last }, (_, i) => ({ href: chapter(last - i, series), text: `Chapter ${last - i}` }))

let account: FakeAccount
let out: number
let pages: Record<string, WebPage>
let site: string
const web = {
    page: (url: string): WebPage | undefined => {
        const { origin, pathname: path } = new URL(url)
        if (origin !== site) return undefined
        const pathname = path.replace(/\/$/, "")
        if (pathname === "/manga/lantern-keeper")
            return { title: "Read Lantern Keeper Manga Online for Free", links: links(out) }
        if (pathname === "/manga/iron-harbor") return { title: "Iron Harbor", links: links(3, "iron-harbor") }
        const [, name = "", n] = /^\/manga\/([a-z-]+)\/chapter-(\d+)$/.exec(pathname) ?? []
        if (n) return { title: `${name} Chapter ${n}`, links: [], reader: true }
        return pages[pathname]
    },
    api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init)
}

// Loading the background is no part of a test's time.
beforeAll(async () => {
    vi.stubGlobal("defineBackground", () => undefined)
    await ENTRY()
}, 600_000)
beforeEach(() => {
    vi.restoreAllMocks()
    account = new FakeAccount()
    out = 9
    pages = {}
    site = SITE
})

// The site was added from another title of it, which is then taken out again.
async function start(device?: SavedDevice, apis: Record<string, unknown> = {}): Promise<WholeWorker> {
    const worker = await startWorker(ENTRY, web, device, apis)
    if (device) return worker
    const from = chapter(1, "iron-harbor").replace(SITE, site)
    await worker.visit(from)
    expect(await worker.add(from)).toMatchObject({ ok: true })
    await worker.ask({ type: "library:clear" })
    await worker.ask({ type: "library:clear-history" })
    await worker.save()
    return worker
}
const addSeries = (worker: WholeWorker, url = SERIES) => worker.ask({ type: "library:add-series", url })
const readChapter = (worker: WholeWorker, n: number) => worker.ask({ type: "chapter:track", url: chapter(n) })
const titles = async (worker: WholeWorker) => rowsOf<LibraryManga>(await worker.save(), "manga")
const readingOf = (title: LibraryManga | undefined) =>
    Object.keys(title ?? {}).filter(key => /^(lastRead|readingStatus$|onHold|latestChapterAt)/.test(key))
const sync = async (worker: WholeWorker) => {
    await worker.ask({ type: "account:link", token: "made-up-token" })
    await worker.ask({ type: "account:sync" })
    await worker.save()
}

describe("adding a title by its series page", { timeout: 60_000 }, () => {
    it("adds it with its chapters, its plain name and nothing read", async () => {
        const worker = await start()
        expect(await worker.ask({ type: "chapter:track", url: SERIES })).toEqual({ supported: false, seriesPage: true })
        expect(await addSeries(worker, `${SERIES}/#top`)).toEqual({
            supported: true,
            added: true,
            mangaId: ID,
            title: "Lantern Keeper"
        })
        const device = await worker.save()
        const [title, ...others] = rowsOf<LibraryManga>(device, "manga")
        expect(others).toEqual([])
        expect(title).toMatchObject({ id: ID, title: "Lantern Keeper", latestChapterNumber: 9, mangaUrl: SERIES })
        expect(readingOf(title)).toEqual([])
        expect(rowsOf(device, "chapters")).toHaveLength(9)
        for (const store of ["progress", "history"]) expect(rowsOf(device, store)).toEqual([])
        expect(await worker.ask({ type: "history:list" })).toEqual([])
    })

    it("tells the reader only of a chapter that comes out later", async () => {
        const worker = await start()
        await addSeries(worker)
        expect((await worker.check()).announced).toEqual([])
        expect(worker.notices).toEqual([])
        out = 10
        expect((await worker.check()).announced).toEqual(["Lantern Keeper"])
        expect(worker.notices).toHaveLength(1)
    })

    it("is the same title as one of its chapters adds, whichever comes first", async () => {
        const worker = await start()
        await addSeries(worker)
        expect(await readChapter(worker, 4)).toMatchObject({ created: false, mangaId: ID })
        const [before] = await titles(worker)
        expect(before).toMatchObject({ lastReadChapterNumber: 4 })
        expect(await addSeries(worker)).toEqual({
            supported: true,
            added: false,
            mangaId: ID,
            title: "Lantern Keeper"
        })
        expect(await titles(worker)).toEqual([before])
    })

    it("finds a title an older release stored under the name of the site's host", async () => {
        const worker = await start()
        const { db } = await import("../core/db/database")
        const old = {
            ...{ id: "www.reader.example:manga:old", title: "My Lantern", normalizedTitle: "my lantern" },
            ...{ sourceId: "www.reader.example", sourceUrl: chapter(3), mangaUrl: SERIES, authors: [] },
            ...{ status: "ongoing", addedAt: 1, updatedAt: 1, lastReadChapterNumber: 3 }
        } as LibraryManga
        await db.manga.put(old)
        expect(await addSeries(worker)).toMatchObject({ added: false, mangaId: old.id, title: "My Lantern" })
        expect(await titles(worker)).toHaveLength(1)
    })

    it("adds nothing for a page that is no series, is gone or can not be read", async () => {
        const worker = await start()
        pages["/manga/popular"] = { title: "Popular", links: [...links(3, "iron-harbor"), ...links(5, "old-mill")] }
        pages["/manga/empty"] = { title: "Reader", links: [] }
        await expect(addSeries(worker, `${SITE}/manga/popular`)).rejects.toThrow("no chapters of one title")
        await expect(addSeries(worker, `${SITE}/manga/empty`)).rejects.toThrow("no chapters of one title")
        await expect(addSeries(worker, `${SITE}/manga/gone`)).rejects.toThrow("There is no page at this address")
        for (const url of [`${SITE}/about/us`, chapter(3), "https://unknown.example/manga/lantern-keeper"])
            expect(await addSeries(worker, url)).toEqual({ supported: false })
        const others = globalThis.fetch
        vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) =>
            String(input).startsWith(SITE) ? new Response("no", { status: 403 }) : others(input as string, init)
        )
        await expect(addSeries(worker)).rejects.toThrow("The site did not let StoryHoard read this series page")
        expect(await titles(worker)).toEqual([])
    })

    it("files a series page on the www twin of the site under the site, as its chapters are", async () => {
        site = `https://www.${HOST}`
        const worker = await start()
        expect(await worker.ask({ type: "chapter:track", url: SERIES })).toEqual({ supported: false, seriesPage: true })
        expect(await addSeries(worker)).toMatchObject({ added: true, mangaId: ID, title: "Lantern Keeper" })
        const [title] = await titles(worker)
        expect(title).toMatchObject({ id: ID, mangaUrl: SERIES.replace(SITE, site) })
        expect(readingOf(title)).toEqual([])
        expect(await readChapter(worker, 4)).toMatchObject({ created: false, mangaId: ID })
        expect(await addSeries(worker)).toMatchObject({ added: false, mangaId: ID })
        for (const url of [`${SITE}/about/us`, `https://old.${HOST}/manga/iron-harbor`]) {
            expect(await worker.ask({ type: "chapter:track", url })).toEqual({ supported: false })
            expect(await addSeries(worker, url)).toEqual({ supported: false })
        }
        expect(await titles(worker)).toHaveLength(1)
    })
    // The profile of the site, as one whose list only a tab shows, or that has none.
    type Profile = { list?: unknown; listSource?: string }
    it.each<[string, (profile: Profile) => Profile]>([
        ["only a tab shows", profile => ({ ...profile, listSource: "tab" })],
        ["is not known", ({ list: _, ...profile }) => profile]
    ])("tells a series from an overview by the address where the list %s", async (_name, changed) => {
        const first = await start()
        const { db } = await import("../core/db/database")
        const [row] = await db.archProfiles.toArray()
        await db.archProfiles.put({ ...row!, profile: changed(row!.profile as Profile) } as typeof row & object)
        const worker = await start(await first.save())
        for (const name of ["popular", "new-releases", "romance", "completed-manga"]) {
            pages[`/manga/${name}`] = { title: "Lantern Keeper and more", links: [] }
            await expect(addSeries(worker, `${SITE}/manga/${name}`)).rejects.toThrow("no chapters of one title")
        }
        expect(await titles(worker)).toEqual([])
        pages["/manga/old-mill"] = { title: "Old Mill", links: [] }
        expect(await addSeries(worker, `${SITE}/manga/old-mill`)).toMatchObject({ added: true, title: "Old Mill" })
        expect(await titles(worker)).toHaveLength(1)
    })

    it.each(SITES.filter(({ shape, use }) => shape === "issue" && use !== "seen"))(
        "knows a series that 0.35.3 named after the word in front of its chapters ($use)",
        async site => {
            const library = new URL("../../fixtures/released-0.35.3/folders.json", import.meta.url)
            const released: SavedDevice = JSON.parse(readFileSync(library, "utf8"))
            const worker = await startWorker(ENTRY, { page: folderWeb(() => 5) }, released)
            const before = titlesOn(await worker.save(), site)
            expect(before).toMatchObject([{ id: `${site.host}:manga:issue`, read: 3 }])
            expect(await addSeries(worker, pageOf(site, LANTERN))).toMatchObject({
                added: false,
                mangaId: before[0]!.id
            })
            expect(titlesOn(await worker.save(), site)).toEqual(before)
            // Another series of the site is a title of its own.
            expect(await addSeries(worker, pageOf(site, HARBOR))).toMatchObject({ added: true, title: "Iron Harbor" })
        }
    )

    it("asks for access to a site the reader took it from", async () => {
        let hasAccess = true
        const worker = await start(undefined, {
            "permissions.contains": async () => hasAccess,
            "permissions.getAll": async () => ({ origins: hasAccess ? ["https://*/*"] : [] })
        })
        hasAccess = false
        await expect(addSeries(worker)).rejects.toThrow("Site access is required")
        expect(await titles(worker)).toEqual([])
    })
})

// "Sync library membership" puts every title of the library on the reader's list, so there it is one still to be read.
it.each([
    [false, []],
    [true, [[7, "PLANNING", 0]]]
])(
    "AniList gets no reading of a title added by its series page (membership synced: %s)",
    { timeout: 60_000 },
    async (syncMembership, entries) => {
        const aniList = new FakeAniList()
        const list = aniList.account("reader")
        const worker = await start()
        const others = globalThis.fetch
        vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) =>
            String(input).includes("graphql.anilist.co") ? aniList.answer(init) : others(input as string, init)
        )
        await worker.ask({ type: "anilist:config", config: { token: "reader", autoSync: true, syncMembership } })
        await addSeries(worker)
        const { db } = await import("../core/db/database")
        await db.manga.update(ID, { anilistId: 7 })
        const syncAniList = async () => {
            await worker.ask({ type: "anilist:sync" })
            await quiet()
            return [...list].map(([id, { status, progress }]) => [id, status, progress])
        }
        expect(await syncAniList()).toEqual(entries)
        expect(aniList.requests.some(({ kind }) => kind === "save")).toBe(syncMembership)
        // The same title once a chapter of it is read, so the silence is not that of a sync that never ran.
        await readChapter(worker, 4)
        expect(await syncAniList()).toMatchObject([[7, expect.anything(), 4]])
    }
)
describe("a title added by its series page, on two devices of one account", { timeout: 120_000 }, () => {
    it("goes to the account as not started, which is all a device on 0.35.3 gets", async () => {
        const worker = await start()
        await addSeries(worker)
        await sync(worker)
        const sent = [...account.rows.values()].filter(row => row.clientId === ID)
        expect(sent).toHaveLength(1)
        expect(sent[0]).toMatchObject({ clientId: ID, title: "Lantern Keeper" })
        const reading = Object.entries(sent[0]!).filter(
            ([key, value]) => /^(lastRead|readingStatus)/.test(key) && value
        )
        expect(reading).toEqual([])
    })

    type Step = [device: "A" | "B", run: (worker: WholeWorker) => Promise<unknown>]
    const steps: Step[] = [
        ["A", addSeries],
        ["A", sync],
        ["B", worker => readChapter(worker, 5)],
        ["B", sync],
        ["A", addSeries]
    ]
    it.each([
        [0, 1, 2, 3, 4],
        [2, 3, 0, 1, 4],
        [0, 2, 1, 3, 4],
        [2, 0, 3, 4, 1],
        [0, 4, 2, 3, 1]
    ])("never takes back what the other one read: %i %i %i %i %i", async (...order) => {
        const empty = await (await start()).save()
        const saved = { A: empty, B: empty }
        const on = async (device: "A" | "B", run: (worker: WholeWorker) => Promise<unknown>) => {
            const at = Math.max(saved.A.at, saved.B.at)
            const worker = await start({ ...saved[device], at })
            await run(worker)
            saved[device] = await worker.save()
        }
        for (const at of order) await on(...steps[at]!)
        for (const device of ["A", "B", "A", "B"] as const) await on(device, sync)
        for (const device of [saved.A, saved.B]) {
            const rows = rowsOf<LibraryManga>(device, "manga")
            expect(rows.map(row => [row.id, row.lastReadChapterNumber])).toEqual([[ID, 5]])
        }
    })

    it("brings back a title removed earlier, as one of its chapters does", async () => {
        const worker = await start()
        await readChapter(worker, 5)
        await sync(worker)
        await worker.ask({ type: "library:remove", mangaId: ID })
        await sync(worker)
        expect(await titles(worker)).toEqual([])
        expect(await addSeries(worker)).toMatchObject({ added: true, mangaId: ID })
        await sync(worker)
        await sync(worker)
        const rows = await titles(worker)
        expect(rows.map(row => row.id)).toEqual([ID])
        expect(readingOf(rows[0])).toEqual([])
        const other = await start({ ...(await worker.save()), databases: [], storage: {} })
        await sync(other)
        expect((await titles(other)).map(row => [row.id, row.lastReadChapterNumber])).toEqual([[ID, undefined]])
    })
})
