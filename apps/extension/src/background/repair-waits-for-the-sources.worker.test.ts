import { afterEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { rowsOf, startWorker, type WebPage } from "../test-support/whole-worker"

// Older versions left entries named after a site, which the background takes out at its start once their chapters are on
// another title. In a start where the added sites did not load nothing is taken out of the library.

const HOST = "reader.example"
const SITE = `https://${HOST}`
const chapter = (n: number) => `${SITE}/manga/lantern/chapter-${n}`
const STUB = `${HOST}:manga:/chapter/1`
const SOURCES = "../features/sources/arch-sources"

const load = () => import("../../entrypoints/background")
const page = (url: string): WebPage | undefined => {
    const [, n] = /^\/manga\/lantern(?:\/chapter-(\d+))?$/.exec(new URL(url).pathname) ?? [undefined, null]
    if (n === null) return undefined
    const links = [3, 2, 1].map(number => ({ href: chapter(number), text: `Chapter ${number}` }))
    return n ? { title: `Lantern Chapter ${n}`, links, reader: true } : { title: "Lantern", links }
}
const idsOf = (device: Parameters<typeof rowsOf>[0]) => rowsOf<LibraryManga>(device, "manga").map(({ id }) => id)

afterEach(() => vi.doUnmock(SOURCES))

describe("an entry an older version named after the site", { timeout: 60_000 }, () => {
    it("stays while the added sites did not load, and goes at the next start", async () => {
        const first = await startWorker(load, { page })
        await first.visit(chapter(1))
        await first.add(chapter(1))
        const device = await first.save()
        const [title] = rowsOf<LibraryManga>(device, "manga")
        rowsOf<object>(device, "manga").push({
            ...{ id: STUB, title: HOST, normalizedTitle: HOST, sourceId: title!.sourceId, mangaUrl: SITE },
            ...{ sourceUrl: chapter(1), authors: [], status: "unknown", addedAt: 1, updatedAt: 1 }
        })
        rowsOf<object>(device, "chapters").push({
            ...{ id: `${STUB}:ext:1`, mangaId: STUB, sourceId: title!.sourceId },
            ...{ title: "External chapter", url: chapter(1), sortKey: Number.POSITIVE_INFINITY }
        })
        // The site was added in the start before, whose repair found nothing and ran for good.
        for (const key of Object.keys(device.storage))
            if (key.startsWith("siteWideStubRepair")) delete device.storage[key]

        vi.doMock(SOURCES, async (original: () => Promise<object>) => ({
            ...(await original()),
            initUserSources: () => Promise.reject(new Error("not loaded"))
        }))
        vi.spyOn(console, "error").mockImplementation(() => {})
        const broken = await (await startWorker(load, { page }, device)).save()
        expect(idsOf(broken)).toEqual(expect.arrayContaining([title!.id, STUB]))

        vi.doUnmock(SOURCES)
        const sound = await (await startWorker(load, { page }, broken)).save()
        expect(idsOf(sound)).toEqual([title!.id])
    })
})
