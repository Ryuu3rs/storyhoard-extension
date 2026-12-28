import { beforeEach, describe, expect, it, vi } from "vitest"
import { rowsOf, startWorker, type SavedDevice, type WebPage } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// "Mark read on visit" is turned off by a reader who wants to say so themselves. Every way a visit is recorded has to
// ask for it, also the one for a chapter that stands beside the pages of the series.

const ENTRY = () => import("../../entrypoints/background")
type Row = Record<string, any>
const SITE = "beside.example"
const SERIES = `https://${SITE}/manga/lantern-keeper`
const CHAPTER = `${SERIES}-chapter-5`
const PAGE: WebPage = {
    title: "Lantern Keeper Chapter 5",
    links: [{ href: "/manga/lantern-keeper/", text: "Lantern Keeper" }],
    reader: true
}
const web = { page: (url: string) => (url === CHAPTER ? PAGE : undefined) }

beforeEach(() => void vi.restoreAllMocks())

async function visited(markReadOnVisit: boolean): Promise<SavedDevice> {
    const device = await (await startWorker(ENTRY, web)).save()
    const manga = device.databases.flatMap(({ stores }) => stores).find(({ name }) => name === "manga")!
    manga.rows.push({
        id: `${SITE}:manga:lantern-keeper`,
        title: "Lantern Keeper",
        normalizedTitle: "lantern keeper",
        sourceId: SITE,
        sourceMangaId: "lantern-keeper",
        sourceUrl: SERIES,
        mangaUrl: SERIES,
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1,
        lastReadChapterNumber: 2
    })
    const worker = await startWorker(ENTRY, web, device)
    await worker.ask({ type: "settings:update", settings: { markReadOnVisit } })
    expect(await worker.ask({ type: "fixit:enable-site", sourceId: SITE })).toEqual({ enabled: true })
    await worker.visit(CHAPTER)
    return worker.save()
}

describe("a visit to a chapter beside the pages of its series", () => {
    it.each([
        ["on", true, 5, [true]],
        ["off", false, 2, []]
    ])("with marking on a visit turned %s", async (_, markReadOnVisit, read, marked) => {
        const device = await visited(markReadOnVisit)
        expect(rowsOf<Row>(device, "manga").map(row => row["lastReadChapterNumber"])).toEqual([read])
        const done = rowsOf<Row>(device, "progress").filter(row => row["completed"])
        expect(done.map(row => row["completed"])).toEqual(marked)
    })
})
