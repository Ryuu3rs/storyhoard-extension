import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { siteOf, webOf, type ReaderSite } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { SITES } from "../test-support/released-library"
import { rowsOf, startWorker, type SavedDevice, type Web } from "../test-support/whole-worker"

// A library of 0.35.3 (fixtures/released-0.35.3) in which some titles were saved under the share title of their site,
// words of the site included, is opened by this version, and its reader goes on. The addresses there spell each name.

const ENTRY = () => import("../../entrypoints/background")
const released: SavedDevice = JSON.parse(
    readFileSync(new URL("../../fixtures/released-0.35.3/library.json", import.meta.url), "utf8")
)

type Saved = {
    // What the site's share titles call the series, and the library with them.
    as: string
    heading: string
    updated: string
    visited: string
    // The name the account made out of the saved one, which the library shows.
    displayTitle?: string
}
const certain = (as: string, name: string): Saved => ({ as, heading: name, updated: name, visited: name })
const byItsPage = (as: string, name: string): Saved => ({ as, heading: name, updated: as, visited: name })
const real = (as: string): Saved => ({ as, heading: as, updated: as, visited: as })
const shownAs = (displayTitle: string, saved: Saved): Saved => ({ ...saved, displayTitle })
const NAMES: Record<string, Saved> = {
    "plain-added": certain("[Manga]: Manga Plain Added Read", "Plain Added"),
    "plain-seen": certain("[Manga]: Manga Plain Seen Read", "Plain Seen"),
    "file-added": certain("(Manhwa) - FILE Added", "FILE Added"),
    "file-seen": certain("Read File Seen Manga Online for Free", "File Seen"),
    "plain-on-www": certain("Plain On Www Manga Online", "Plain On Www"),
    "plain-on-bare": shownAs("Plain On Bare Online", certain("Read Manga Plain On Bare Online", "Plain On Bare")),
    "plain-then-www": shownAs(
        "[Manga] Plain Then Www",
        certain("[Manga] Plain Then Www - Paper Lamp Scans", "Plain Then Www")
    ),
    "page-added": shownAs("Page Added", certain("Read Manga Page Added", "Page Added")),
    "plain-beside-bare": shownAs(
        "Plain Beside Bare Manga",
        byItsPage("Plain Beside Bare Manga - Paper Lamp Scans", "Plain Beside Bare")
    ),
    "plain-beside-www": byItsPage("Plain Beside Www Webtoon", "Plain Beside Www"),
    // Its site has the name of the series, so a heading of only that name would be the site's.
    "query-seen": byItsPage("Query Seen Twice Comics", "Query Seen Twice"),
    "dot-added": real("Dot Added Online"),
    "dot-seen": real("Read Dot Seen Twice"),
    "id-added": shownAs("The Other Name", real("[Manga]: Manga Id Added Read"))
}
const lowercase = (name: string) => name.toLowerCase().replace(/\s+/g, " ")

function withSavedNames(device: SavedDevice): SavedDevice {
    const copy = structuredClone(device)
    for (const row of rowsOf<LibraryManga>(copy, "manga")) {
        const saved = NAMES[row.sourceMangaId!]
        if (!saved) continue
        row.title = saved.as
        row.normalizedTitle = lowercase(saved.as)
        if (saved.displayTitle) row.displayTitle = saved.displayTitle
    }
    return copy
}
const library = withSavedNames(released)

const pages = webOf(
    SITES.map(site => ({ ...site, title: NAMES[site.name]?.as ?? site.title })),
    site => site.before
)
const seriesAt = (url: string) => new URL(url).pathname.split("/")[2] ?? ""
const page: Web["page"] = url => {
    const shown = pages(url)
    const heading = NAMES[seriesAt(url)]?.heading
    return shown && heading !== undefined ? { ...shown, heading } : shown
}

const titlesIn = (device: SavedDevice) =>
    new Map(rowsOf<LibraryManga>(device, "manga").map(row => [row.sourceMangaId!, row]))
const namesIn = (device: SavedDevice) => {
    const rows = titlesIn(device)
    return Object.fromEntries(Object.keys(NAMES).map(slug => [slug, rows.get(slug)?.title]))
}
const wanted = (when: "updated" | "visited") =>
    Object.fromEntries(Object.entries(NAMES).map(([slug, name]) => [slug, name[when]]))
const nameless = (row: LibraryManga) => {
    const { title: _title, normalizedTitle: _key, pageName: _given, displayTitle: _shown, ...rest } = row
    // The update looks up genres as well.
    return { ...rest, metadataUpdatedAt: undefined }
}

const openAll = async (worker: Awaited<ReturnType<typeof startWorker>>, chapter: 0 | 1 | 2 | 3) => {
    for (const site of SITES.filter(({ name }) => NAMES[name])) {
        // On the address its site was added from.
        const www = ["plain-on-www.example", "plain-then-www.example"].includes(site.host)
        await worker.visit(site.at(site.before[chapter]![0], { www }))
    }
}

describe("titles 0.35.3 saved with their site's words around the name", () => {
    it("get their real name back after the update where the address shows it, with the old one in the backup", async () => {
        const worker = await startWorker(ENTRY, { page }, library)
        await worker.updated()
        const device = await worker.save()

        expect(namesIn(device)).toEqual(wanted("updated"))
        const before = titlesIn(library)
        for (const [slug, row] of titlesIn(device)) {
            expect(row.normalizedTitle, slug).toBe(lowercase(row.title))
            const old = before.get(slug)!
            expect(nameless(row), slug).toEqual(nameless(old))
            expect(row.displayTitle, slug).toBe(row.title === old.title ? old.displayTitle : undefined)
        }
        const [backup] = rowsOf<{ reason: string; envelope: { data: { manga: LibraryManga[] } } }>(device, "backups")
            .filter(({ reason }) => reason === "pre-update")
            .slice(-1)
        const kept = backup!.envelope.data.manga.find(row => row.sourceMangaId === "plain-added")
        expect(kept?.title).toBe(NAMES["plain-added"]!.as)
    })

    it("get it at the next visit where only their page shows it, and keep it from then on", async () => {
        const account = new FakeAccount()
        const api: Web["api"] = (url, init) => accountAnswer(account, url, init)
        const worker = await startWorker(ENTRY, { page, api }, library)
        await worker.updated()
        for (const chapter of [2, 3] as const) {
            await openAll(worker, chapter)
            expect(namesIn(await worker.save()), `chapter ${chapter}`).toEqual(wanted("visited"))
        }
        await worker.check()
        await worker.ask({ type: "account:link", token: "made-up-token" })
        await worker.ask({ type: "account:sync" })
        await openAll(worker, 3)
        const device = await worker.save()
        expect(namesIn(device)).toEqual(wanted("visited"))
        const rows = titlesIn(device)
        const sent = Object.keys(NAMES).map(slug => [slug, account.rows.get(rows.get(slug)!.id)?.["title"]])
        expect(Object.fromEntries(sent)).toEqual(wanted("visited"))
    })

    it("get it at a visit without the update's clean-up too, on sites added and only read", async () => {
        const worker = await startWorker(ENTRY, { page }, library)
        await openAll(worker, 3)
        expect(namesIn(await worker.save())).toEqual(wanted("visited"))
    })

    it("keep a name nothing proves wrong when their page does not show it", async () => {
        const blocked: Web["page"] = url => {
            const shown = page(url)
            return shown?.reader ? { ...shown, title: "Just a moment...", heading: "Just a moment..." } : shown
        }
        const worker = await startWorker(ENTRY, { page: blocked }, library)
        await openAll(worker, 3)
        expect(namesIn(await worker.save())).toEqual(wanted("updated"))
    })

    // The account's list joins titles that have one name.
    describe("a manga and a novel of one series on one site", () => {
        const NAME = "Plain Lantern"
        const ON = [
            ["a site that was added", "plain-added"],
            ["a site that is only read", "plain-seen"]
        ] as const
        const SAVED_AS = [
            ["with a tag in front", `[Novel] ${NAME}`],
            ["under its address", `${NAME} Novel`],
            ["not yet", undefined]
        ] as const
        it.each(ON.flatMap(on => SAVED_AS.map(saved => [...on, ...saved] as const)))(
            "have a name each on %s (%s), the novel saved %s, for the account's list as well",
            async (_, on, __, as) => {
                const beside = titlesIn(library).get(on)!
                const [manga, novel] = ["lantern", "lantern-novel"].map(state =>
                    siteOf("plain", state, new URL(beside.sourceUrl).hostname)
                ) as [ReaderSite, ReaderSite]
                const idOf = (title: ReaderSite) => `${beside.sourceId}:manga:${title.name}`
                const both = structuredClone(library)
                const save = (title: ReaderSite, name: string) =>
                    rowsOf<LibraryManga>(both, "manga").push({
                        id: idOf(title),
                        title: name,
                        normalizedTitle: lowercase(name),
                        sourceId: beside.sourceId,
                        sourceMangaId: title.name,
                        sourceUrl: title.at("12"),
                        mangaUrl: title.seriesUrl,
                        authors: [],
                        status: "unknown",
                        addedAt: beside.addedAt,
                        updatedAt: beside.updatedAt
                    })
                save(manga, `[Manga]: Manga ${NAME} Read`)
                if (as) save(novel, as)
                const shownAt = webOf(
                    [
                        { ...manga, title: `Manga ${NAME} Read` },
                        { ...novel, title: NAME }
                    ],
                    site => site.before
                )
                const account = new FakeAccount()
                const web: Web = {
                    page: url => {
                        const shown = shownAt(url)
                        return shown ? { ...shown, heading: NAME } : page(url)
                    },
                    api: (url, init) => accountAnswer(account, url, init)
                }
                const worker = await startWorker(ENTRY, web, both)
                const names = async () => {
                    const rows = titlesIn(await worker.save())
                    return [manga, novel].map(({ name }) => rows.get(name)?.title)
                }
                await worker.updated()
                expect(await names()).toEqual([NAME, as])
                const ends = [NAME, as ?? `${NAME} Novel`]
                for (const [ending] of novel.before) await worker.visit(novel.at(ending))
                await worker.visit(manga.at("12"))
                expect(await names()).toEqual(ends)
                await worker.ask({ type: "account:link", token: "made-up-token" })
                await worker.ask({ type: "account:sync" })
                await worker.visit(novel.at("12"))
                const listed = [manga, novel].map(title => account.rows.get(idOf(title)))
                expect(listed.map(row => row?.["title"])).toEqual(ends)
                expect(listed.map(row => row?.["normalizedTitle"])).toEqual(ends.map(lowercase))
                expect(await names()).toEqual(ends)
            }
        )
    })
})
