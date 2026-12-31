import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { rowsOf, startWorker, type SavedDevice, type WebPage, type WholeWorker } from "../test-support/whole-worker"

// A site turned on from synced titles knows its series pages, not its chapter links. What the reader pastes or opens
// there, on the real background.

vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    loadSeedProfiles: () => new Map(),
    isCommittedSeedProfile: () => false,
    seedIsBundled: () => false
}))
const ENTRY = () => import("../../entrypoints/background")
const HOST = "reader-demo.example"
const SITE = `https://${HOST}`
const ADDED = "https://added.example"
const PROFILE = {
    profileFormat: 2,
    id: "reader-demo",
    name: "Reader Demo",
    engine: "generic",
    numberingKind: "chapter",
    origin: SITE,
    domains: [HOST],
    languages: ["en"],
    capabilities: ["manga"],
    requestRateLimit: { requests: 3, intervalMs: 1000 },
    origins: [`${SITE}/*`],
    match: { manga: "^/manga/([^/]+)/?$" },
    series: {
        urlTemplate: "/manga/{slug}/",
        titlePattern: '<meta[^>]+property="og:title"[^>]+content="(?<title>[^"]+)"'
    }
}
const NAMES: Record<string, string> = {
    "first-tale": "First Tale",
    "new-tale": "New Tale",
    "other-tale": "Other Tale",
    home: "Home",
    daily: "Daily",
    action: "Action manga"
}
let isUp: boolean
let isEmpty: boolean
let hasAccess: boolean
const web = {
    page: (url: string): WebPage | undefined => {
        const { origin, pathname } = new URL(url)
        const parts = pathname.split("/").filter(Boolean)
        if (origin === ADDED) {
            const links = [3, 2, 1].map(n => ({ href: `/manga/iron-harbor/chapter-${n}`, text: `Chapter ${n}` }))
            if (parts.length === 2) return { title: "Iron Harbor", links: isEmpty ? [] : links }
            const series = { href: "/manga/iron-harbor", text: "Iron Harbor" }
            return { title: `Iron Harbor Chapter ${/\d+$/.exec(pathname)?.[0]}`, links: [series], reader: true }
        }
        const series = parts.find(part => NAMES[part])
        if (origin !== SITE || !series) return undefined
        if (parts.length === 2 && parts[0] === "manga")
            return isUp ? { title: NAMES[series]!, links: [] } : { title: "Just a moment...", links: [], status: 503 }
        const n = /(\d+)$/.exec(pathname)?.[1]
        const title = series === "action" ? `Action manga, page ${n}` : `${NAMES[series]} Chapter ${n}`
        return { title, links: [{ href: `/manga/${series}`, text: NAMES[series]! }], reader: true }
    }
}
// Loading the background is no part of a test's time.
beforeAll(async () => {
    vi.stubGlobal("defineBackground", () => undefined)
    await ENTRY()
}, 600_000)
beforeEach(() => {
    vi.restoreAllMocks()
    isUp = hasAccess = true
    isEmpty = false
})

const start = async (device?: SavedDevice): Promise<WholeWorker> => {
    const worker = await startWorker(ENTRY, web, device, {
        "permissions.contains": async () => hasAccess,
        "permissions.getAll": async () => ({ origins: hasAccess ? [`${SITE}/*`, `${ADDED}/*`] : [] })
    })
    await worker.ask({ type: "source:host-origins", of: "stored" })
    return worker
}
const titleAt = (slug: string, more: object = {}) => ({
    id: `reader-demo:manga:${slug}`,
    sourceId: "reader-demo",
    sourceMangaId: slug,
    title: NAMES[slug],
    normalizedTitle: NAMES[slug]!.toLowerCase(),
    authors: [],
    status: "unknown",
    addedAt: 1,
    updatedAt: 1,
    sourceUrl: `${SITE}/manga/${slug}/`,
    mangaUrl: `${SITE}/manga/${slug}/`,
    ...more
})
async function synced(titles: object[] = [], before?: (worker: WholeWorker) => Promise<void>): Promise<WholeWorker> {
    const first = await startWorker(ENTRY, web)
    await before?.(first)
    const device = await first.save()
    const rows = (store: string) =>
        device.databases.flatMap(({ stores }) => stores).find(({ name }) => name === store)!.rows
    rows("archProfiles").push({ id: "reader-demo", profile: PROFILE, importedAt: 1, origin: "seed" })
    rows("manga").push(titleAt("first-tale"), ...titles)
    return start(device)
}
const addHarbor = async (worker: WholeWorker) => {
    await worker.visit(`${ADDED}/manga/iron-harbor/chapter-1`)
    expect(await worker.add(`${ADDED}/manga/iron-harbor/chapter-1`)).toMatchObject({ ok: true })
}
const paste = (worker: WholeWorker, path: string) => worker.ask({ type: "chapter:track", url: SITE + path })
const titles = async (worker: WholeWorker) => rowsOf<LibraryManga>(await worker.save(), "manga")
const profile = async (worker: WholeWorker) => rowsOf(await worker.save(), "archProfiles")
const readTo = async (worker: WholeWorker) =>
    Object.fromEntries((await titles(worker)).map(row => [row.title, row.lastReadChapterNumber]))

describe("a chapter pasted on a site whose chapter links are not known yet", { timeout: 60_000 }, () => {
    it.each([
        "/manga/new-tale/season-2/chapter-5",
        "/manga/new-tale/s2/chapter-5",
        "/manga/new-tale/part-2/chapter-5",
        "/manga/new-tale/arc-3/chapter-5",
        "/manga/first-tale/season-2/chapter-5",
        "/manga/first-tale/special/chapter-5",
        "/manga/first-tale/the-beginning/chapter-5",
        "/manga/first-tale/2/chapter-5",
        "/new-tale/season-2/chapter-5",
        "/series/123/season-2/chapter-5",
        "/2026/12/new-tale-chapter-5"
    ])("in a folder of one series is refused: %s", async path => {
        const worker = await synced()
        const [before, library] = [await profile(worker), await titles(worker)]
        expect(await paste(worker, path)).toEqual({ supported: false })
        expect(await profile(worker)).toEqual(before)
        expect(await titles(worker)).toEqual(library)
    })

    it("leaves the ordinary chapter links as they were learned after four such pastes", async () => {
        const worker = await synced()
        await paste(worker, "/manga/new-tale/chapter-5")
        const learned = await profile(worker)
        for (const name of ["new-tale", "other-tale", "first-tale", "far-tale"])
            await paste(worker, `/manga/${name}/season-2/chapter-9`)
        expect(await profile(worker)).toEqual(learned)
        expect(await readTo(worker)).toEqual({ "First Tale": undefined, "New Tale": 5 })
    })

    it.each([true, false])("gets its own name behind a folder of the site, series page up: %s", async up => {
        const worker = await synced()
        isUp = up
        await paste(worker, "/novel/new-tale/chapter-5")
        await paste(worker, "/raw/other-tale/chapter-6")
        expect(await readTo(worker)).toEqual({ "First Tale": undefined, "New Tale": 5, "Other Tale": 6 })
    })

    it("a title named after such a folder gets its own name from the next chapter opened", async () => {
        const worker = await synced()
        await paste(worker, "/novel/new-tale/chapter-5")
        const device = await worker.save()
        const row = rowsOf<LibraryManga>(device, "manga").find(({ title }) => title === "New Tale")!
        Object.assign(row, { title: "Novel", normalizedTitle: "novel" })
        const next = await start(device)
        await next.visit(`${SITE}/novel/new-tale/chapter-6`)
        expect(await readTo(next)).toEqual({ "First Tale": undefined, "New Tale": 6 })
    })

    it.each([
        ["Drama", "/drama/a1b2c3/chapter-", "Drama"],
        ["Romance", "/romance/0f8fad5b-d9cb-469f-a165-70867728950e/chapter-", "Romance"],
        ["Novel", "/novel/new-tale/chapter-", "New Tale"]
    ])("the name %s is only traded for one that can be read, from %s", async (name, path, expected) => {
        const worker = await synced()
        await paste(worker, `${path}5`)
        const device = await worker.save()
        const row = rowsOf<LibraryManga>(device, "manga").find(({ id }) => !id.endsWith(":first-tale"))!
        Object.assign(row, { title: name, normalizedTitle: name.toLowerCase() })
        isUp = false
        const next = await start(device)
        await next.visit(`${SITE}${path}6`)
        expect(await readTo(next)).toEqual({ "First Tale": undefined, [expected]: 6 })
    })

    it("is not named after a code or left with the name of a folder", async () => {
        const worker = await synced()
        isUp = false
        await paste(worker, "/novel/0f8fad5b-d9cb-469f-a165-70867728950e/chapter-5")
        await paste(worker, `/novel/${encodeURIComponent("桜の話")}/chapter-6`)
        expect(await readTo(worker)).toEqual({ "First Tale": undefined, Novel: 5, 桜の話: 6 })
    })

    it("teaches and adds nothing once the site's access is gone", async () => {
        const worker = await synced()
        await paste(worker, "/manga/new-tale/chapter-5")
        hasAccess = false
        const [learned, library] = [await profile(worker), await titles(worker)]
        await worker.tell("permissions.onRemoved", { origins: [`${SITE}/*`] })
        await paste(worker, "/manga/other-tale/episode-6")
        expect(await profile(worker)).toEqual(learned)
        expect(await titles(worker)).toEqual(library)
    })

    it("is added by the next paste when the background was stopped right after it had learned", async () => {
        const worker = await synced()
        await paste(worker, "/manga/new-tale/chapter-5")
        const device = await worker.save()
        for (const store of device.databases.flatMap(({ stores }) => stores)) {
            if (store.name === "archProfiles") continue
            store.rows = store.rows.filter(row => !JSON.stringify(row).includes("new-tale"))
        }
        const next = await start(device)
        expect(await readTo(next)).toEqual({ "First Tale": undefined })
        expect(await paste(next, "/manga/new-tale/chapter-5")).toMatchObject({ tracked: true, created: true })
        expect(await readTo(next)).toEqual({ "First Tale": undefined, "New Tale": 5 })
    })
})

describe("pages of a site whose chapters are bare numbers", { timeout: 60_000 }, () => {
    it("a list opened there is no title, and a new series is", async () => {
        const worker = await synced()
        await paste(worker, "/manga/new-tale/5")
        await worker.visit(`${SITE}/manga/action/2`)
        await worker.visit(`${SITE}/manga/other-tale/3`)
        expect(await readTo(worker)).toEqual({ "First Tale": undefined, "New Tale": 5, "Other Tale": 3 })
    })

    it("a series with the name of a list is added when its page names the chapter, or its address does", async () => {
        const worker = await synced()
        await paste(worker, "/manga/new-tale/5")
        await worker.visit(`${SITE}/manga/daily/7`)
        await paste(worker, "/manga/new-tale/chapter/6")
        await worker.visit(`${SITE}/manga/home/chapter/7`)
        expect(await readTo(worker)).toEqual({ "First Tale": undefined, "New Tale": 6, Daily: 7, Home: 7 })
    })

    it("a series with the name of a list is read when it is in the library, or when the reader pastes it", async () => {
        const worker = await synced([titleAt("home")])
        await paste(worker, "/manga/new-tale/5")
        await worker.visit(`${SITE}/manga/home/7`)
        await paste(worker, "/manga/action/2")
        expect(await readTo(worker)).toMatchObject({ Home: 7, Action: 2 })
    })
})

// What the popup makes of these numbers is in popup-check.test.ts.
describe("what a check tells the popup", { timeout: 60_000 }, () => {
    const counts = async (worker: WholeWorker) => {
        const { status } = await worker.check()
        const run = (await worker.save()).storage["updateProgress"] as Record<string, number>
        const { checked, total, onVisit, cut } = run
        return { checked, total, onVisit, cut, emptyLists: status["emptyLists"] }
    }

    it("counts a title of a site that is read on visits apart from those it could not check", async () => {
        const worker = await synced([], addHarbor)
        expect(await counts(worker)).toEqual({ checked: 1, total: 2, onVisit: 1, cut: 0, emptyLists: {} })
    })

    it("names a list that came back empty", async () => {
        const worker = await start()
        await addHarbor(worker)
        isEmpty = true
        const emptyLists = { "added.example": 1 }
        expect(await counts(worker)).toEqual({ checked: 1, total: 1, onVisit: 0, cut: 1, emptyLists })
    })
})
