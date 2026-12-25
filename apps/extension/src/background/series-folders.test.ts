import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
    addFrom,
    chapterOf,
    folderWeb,
    HARBOR,
    LANTERN,
    SHAPES,
    SITES,
    titlesOn,
    type Site
} from "../test-support/folder-sites"
import { startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// Which folder names the series, tried with the real background on every shape of folder-sites.ts: on a fresh device,
// and on one that 0.35.3 left behind (fixtures/released-0.35.3/folders.json, written by its own code).

const ENTRY = () => import("../../entrypoints/background")
const released = JSON.parse(
    readFileSync(new URL("../../fixtures/released-0.35.3/folders.json", import.meta.url), "utf8")
) as SavedDevice

let out = 5
let listed = false
const web = { page: folderWeb(() => out, { listed: () => listed }) }
beforeEach(() => {
    vi.restoreAllMocks()
    out = 5
    listed = false
})

const siteOf = (shape: string, use: Site["use"]) => SITES.find(site => site.shape === shape && site.use === use)!
const paths = (shape: string, series: typeof LANTERN, ...numbers: number[]) =>
    numbers.map(number => SHAPES[shape]!.chapter(series, number)).sort()
const read = async (worker: WholeWorker, site: Site, series: typeof LANTERN, ...numbers: number[]) => {
    for (const number of numbers) await worker.visit(chapterOf(site, series, number))
}
const FOLDED = ["language", "volume", "volume-in-word"]

describe.each(FOLDED)("a series with a %s behind its name", shape => {
    const seen = siteOf(shape, "seen")

    it.each([false, true])("is one title on a site that is not added (page with its list: %s)", async withList => {
        listed = withList
        const worker = await startWorker(ENTRY, web)
        await read(worker, seen, LANTERN, 2, 5)
        await read(worker, seen, HARBOR, 3)
        await read(worker, seen, LANTERN, 4)
        expect(titlesOn(await worker.save(), seen)).toMatchObject([
            { id: `detected:${seen.host}:manga:iron-harbor`, read: 3, chapters: paths(shape, HARBOR, 3) },
            { id: `detected:${seen.host}:manga:lantern-keeper`, read: 5, chapters: paths(shape, LANTERN, 2, 4, 5) }
        ])
    })

    it("is followed with every other series once the site is added", async () => {
        const worker = await startWorker(ENTRY, web)
        const added = siteOf(shape, "added")
        await addFrom(worker, chapterOf(added, LANTERN, 2))
        await read(worker, added, HARBOR, 2, 3)
        out = 8
        const { status } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        const names = titlesOn(await worker.save(), added).map(({ id, title, read, latest }) => [
            id,
            title,
            read,
            latest
        ])
        expect(names).toEqual([
            [`${added.host}:manga:iron-harbor`, "Iron Harbor", 3, 8],
            [`${added.host}:manga:lantern-keeper`, "Lantern Keeper", 2, 8]
        ])
    })

    // 0.35.3 has read chapters 2 and 3 of one series, and then chapter 2 of another, into one title.
    it.each([false, true])("goes on in the title 0.35.3 has for it (page with its list: %s)", async withList => {
        listed = withList
        const worker = await startWorker(ENTRY, web, released)
        const mixed = `detected:${seen.host}:manga:${SHAPES[shape]!.oldId}`
        await read(worker, seen, LANTERN, 4)
        expect(titlesOn(await worker.save(), seen)).toMatchObject([
            { id: mixed, read: 4, chapters: [...paths(shape, HARBOR, 2), ...paths(shape, LANTERN, 3, 4)].sort() }
        ])
        // The other series goes on in a title of its own.
        await read(worker, seen, HARBOR, 3)
        await read(worker, seen, LANTERN, 5)
        expect(titlesOn(await worker.save(), seen)).toMatchObject(
            [
                { id: mixed, read: 5 },
                { id: `detected:${seen.host}:manga:iron-harbor`, read: 3, chapters: paths(shape, HARBOR, 3) }
            ].sort((a, b) => (a.id < b.id ? -1 : 1))
        )
    })
})
