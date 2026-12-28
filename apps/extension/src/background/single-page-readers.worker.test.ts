import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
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
import { startWorker, type WholeWorker } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// Many readers change the address and the page without loading a new one, and the browser then tells of the new address
// alone. What is read there has to end in the library just as on a site that loads every page.

const ENTRY = () => import("../../entrypoints/background")
const TAB = 1
const web = { page: folderWeb(() => 5, { listed: () => false }) }

beforeAll(async () => void (await startWorker(ENTRY, web)), 180_000)
beforeEach(() => void vi.restoreAllMocks())

async function turnsTo(worker: WholeWorker, url: string): Promise<void> {
    // The tab the worker sees, which its site moves on by itself.
    const tab = await browser.tabs.get(TAB)
    Object.assign(tab, { url, status: "complete" })
    await worker.tell("tabs.onUpdated", TAB, { url }, { ...tab })
}

async function libraryAfter(site: Site, goTo: (worker: WholeWorker, url: string) => Promise<unknown>) {
    const worker = await startWorker(ENTRY, web)
    await addFrom(worker, chapterOf(site, LANTERN, 2))
    for (const [series, number] of [
        [LANTERN, 3],
        [HARBOR, 2],
        [HARBOR, 3],
        [LANTERN, 4]
    ] as const)
        await goTo(worker, chapterOf(site, series, number))
    return titlesOn(await worker.save(), site).map(({ id, title, read, chapters }) => ({ id, title, read, chapters }))
}

describe("a reader that never loads a second page", { timeout: 60_000 }, () => {
    it.each(Object.keys(SHAPES))("records what one that loads each page does (%s)", async shape => {
        const site = SITES.find(site => site.shape === shape && site.use === "added")!
        const loaded = await libraryAfter(site, (worker, url) => worker.visit(url))
        expect(loaded.map(({ read }) => read).sort()).toEqual([3, 4])
        expect(await libraryAfter(site, turnsTo)).toEqual(loaded)
    })
})
