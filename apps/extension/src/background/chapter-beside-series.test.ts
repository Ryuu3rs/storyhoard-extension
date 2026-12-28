import { beforeEach, describe, expect, it, vi } from "vitest"
import { rowsOf, startWorker, type SavedDevice, type WebPage } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// A site turned on for the titles of the library whose chapters stand beside the pages of its series: "/manga/lantern"
// is a series, "/manga/lantern-chapter-5" a chapter of it, and "/manga/lantern-chapter-5" could be a series too.

const ENTRY = () => import("../../entrypoints/background")
type Row = Record<string, any>
const SITE = "beside.example"
const at = (name: string) => `https://${SITE}/manga/${name}`
const CHAPTER = at("lantern-keeper-chapter-5")
const PAGE: WebPage = {
    title: "Lantern Keeper Chapter 5",
    links: [
        { href: "/manga/lantern-keeper/", text: "Lantern Keeper" },
        { href: "/manga/iron-harbor", text: "Iron Harbor" }
    ],
    reader: true
}

let pages: Record<string, WebPage>
const web = { page: (url: string) => pages[url] }
beforeEach(() => {
    vi.restoreAllMocks()
    pages = { [CHAPTER]: PAGE }
})

// The library as another device sent it: the page of each series and nothing of its chapters.
async function turnedOnFor(...names: string[]) {
    const device = await (await startWorker(ENTRY, web)).save()
    const manga = device.databases.flatMap(({ stores }) => stores).find(({ name }) => name === "manga")!
    manga.rows.push(
        ...names.map(name => ({
            id: `${SITE}:manga:${name}`,
            title: name,
            normalizedTitle: name,
            sourceId: SITE,
            sourceMangaId: name,
            sourceUrl: at(name),
            mangaUrl: at(name),
            authors: [],
            status: "unknown",
            addedAt: 1,
            updatedAt: 1,
            lastReadChapterNumber: 2
        }))
    )
    const worker = await startWorker(ENTRY, web, device)
    expect(await worker.ask({ type: "fixit:enable-site", sourceId: SITE })).toEqual({ enabled: true })
    return worker
}
const readOf = (device: SavedDevice) =>
    Object.fromEntries(rowsOf<Row>(device, "manga").map(row => [row["sourceMangaId"], row["lastReadChapterNumber"]]))

describe("a chapter beside the pages of the series", () => {
    it("is recorded in its title when the page shows whose chapter it is", async () => {
        const worker = await turnedOnFor("lantern-keeper", "iron-harbor")
        const before = rowsOf<Row>(await worker.save(), "archProfiles")
        await worker.visit(CHAPTER)
        const device = await worker.save()
        expect(readOf(device)).toEqual({ "lantern-keeper": 5, "iron-harbor": 2 })
        const chapters = rowsOf<Row>(device, "chapters").map(({ mangaId, url, sortKey }) => [mangaId, url, sortKey])
        expect(chapters).toEqual([[`${SITE}:manga:lantern-keeper`, CHAPTER, 5]])
        // Older versions read whatever pattern a site has for its chapters, and would take a series for one.
        expect(rowsOf<Row>(device, "archProfiles")).toEqual(before)
    })

    it.each<[string, WebPage]>([
        ["links to no page of the title", { ...PAGE, links: PAGE.links.slice(1) }],
        ["names another chapter", { ...PAGE, title: "Lantern Keeper Chapter 6" }],
        ["names no chapter", { ...PAGE, title: "Lantern Keeper" }],
        ["is no reader", { ...PAGE, reader: false }]
    ])("is not recorded when its page %s", async (_, page) => {
        pages[CHAPTER] = page
        const worker = await turnedOnFor("lantern-keeper")
        await worker.visit(CHAPTER)
        const device = await worker.save()
        expect([readOf(device), rowsOf(device, "chapters")]).toEqual([{ "lantern-keeper": 2 }, []])
    })

    it("is not one when a title of the library has this address as its own", async () => {
        const worker = await turnedOnFor("lantern-keeper", "lantern-keeper-chapter-5")
        await worker.visit(CHAPTER)
        const device = await worker.save()
        expect(readOf(device)).toEqual({ "lantern-keeper": 2, "lantern-keeper-chapter-5": 2 })
        expect(rowsOf(device, "chapters")).toEqual([])
    })

    it("is not recorded in a title whose name is only the start of its own", async () => {
        const road = at("lantern-keeper-road-chapter-5")
        pages[road] = { ...PAGE, title: "Lantern Keeper Road Chapter 5" }
        const worker = await turnedOnFor("lantern-keeper")
        await worker.visit(road)
        const device = await worker.save()
        expect([readOf(device), rowsOf(device, "chapters")]).toEqual([{ "lantern-keeper": 2 }, []])
    })
})
