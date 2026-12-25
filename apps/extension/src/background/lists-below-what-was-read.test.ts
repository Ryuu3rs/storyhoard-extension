import { afterEach, describe, expect, it, vi } from "vitest"
import { rowsOf, startWorker, type Web, type WebPage, type WholeWorker } from "../test-support/whole-worker"

// The real background on a site whose pages do not show every chapter: what a check finds there is held against what
// the reader has read and has seen on the site.

const ENTRY = () => import("../../entrypoints/background")
const SITE = "https://reader.example"
const series = (name: string) => `${SITE}/manga/${name}`
const chapter = (name: string, n: number) => `${series(name)}/chapter-${n}`
const list = (name: string, to: number) =>
    Array.from({ length: to }, (_, i) => ({ href: chapter(name, i + 1), text: `Chapter ${i + 1}` })).reverse()

// What the series' own page shows, as a check reads it, and what a chapter's page shows in the reader's tab.
type Shown = { listed: number; inTab?: number }
const webOf = (shown: Record<string, Shown>): Web => ({
    page: (url): WebPage | undefined => {
        const [, name, n] = /\/manga\/([a-z-]+)(?:\/chapter-(\d+))?$/.exec(url) ?? []
        const of = name === undefined ? undefined : shown[name]
        if (!name || !of) return undefined
        return n === undefined
            ? { title: name, links: list(name, of.listed) }
            : { title: `${name} Chapter ${n}`, links: list(name, of.inTab ?? 0), reader: true }
    }
})

type Title = {
    id: string
    sourceMangaId?: string
    lastReadChapterNumber?: number
    latestChapterNumber?: number
    latestChapterAt?: number
}
const titleOf = async (worker: WholeWorker, name: string) =>
    rowsOf<Title>(await worker.save(), "manga").find(title => title.sourceMangaId === name)!

afterEach(() => vi.restoreAllMocks())

describe("a title followed before its site was added", () => {
    it("stays at the chapter that was read when the site's list ends below it, and is reported", async () => {
        const shown = { "quiet-garden": { listed: 3 }, "iron-harbor": { listed: 6 } }
        const worker = await startWorker(ENTRY, webOf(shown))
        await worker.visit(chapter("quiet-garden", 12))
        await worker.visit(chapter("iron-harbor", 4))
        expect(await worker.add(chapter("iron-harbor", 4))).toMatchObject({ ok: true })

        const { status } = await worker.check()
        const title = await titleOf(worker, "quiet-garden")
        expect(title).toMatchObject({ lastReadChapterNumber: 12, latestChapterNumber: 12 })
        expect(status["listTitles"]).toEqual([expect.objectContaining({ mangaId: title.id, kind: "short" })])
        expect(worker.notices).toEqual([])

        shown["quiet-garden"].listed = 12
        expect((await worker.check()).status["listTitles"]).toEqual([])
        expect(worker.notices).toEqual([])
        shown["quiet-garden"].listed = 13
        await worker.check()
        expect(worker.notices).toEqual(["quiet-garden"])
        expect(await titleOf(worker, "quiet-garden")).toMatchObject({ latestChapterNumber: 13 })
    }, 60_000)
})

describe("a new chapter the reader opens before a check finds it", () => {
    it("gives the title the time it came out, and the check does not announce it", async () => {
        const shown = { "quiet-garden": { listed: 6 } }
        const worker = await startWorker(ENTRY, webOf(shown))
        await worker.visit(chapter("quiet-garden", 6))
        await worker.add(chapter("quiet-garden", 6))
        await worker.check()
        expect((await titleOf(worker, "quiet-garden")).latestChapterAt).toBeUndefined()

        shown["quiet-garden"].listed = 7
        await worker.visit(chapter("quiet-garden", 7))
        const { latestChapterAt } = await titleOf(worker, "quiet-garden")
        expect(latestChapterAt).toBeGreaterThan(Date.now() - 60_000)
        await worker.check()
        expect(await titleOf(worker, "quiet-garden")).toMatchObject({ latestChapterNumber: 7, latestChapterAt })
        expect(worker.notices).toEqual([])
    }, 60_000)
})
