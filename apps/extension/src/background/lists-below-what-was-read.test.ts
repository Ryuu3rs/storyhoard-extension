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

// What the series' own page shows, as a check reads it, what a chapter's page shows in the reader's tab, and a number
// the site lists by mistake.
type Shown = { listed: number; inTab?: number; mistyped?: number | undefined }
const webOf = (shown: Record<string, Shown>): Web => ({
    page: (url): WebPage | undefined => {
        const [, name, n] = /\/manga\/([a-z-]+)(?:\/chapter-(\d+))?$/.exec(url) ?? []
        const of = name === undefined ? undefined : shown[name]
        if (!name || !of) return undefined
        const wrong = of.mistyped ? [{ href: chapter(name, of.mistyped), text: `Chapter ${of.mistyped}` }] : []
        return n === undefined
            ? { title: name, links: [...wrong, ...list(name, of.listed)] }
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

describe("a title saved with a higher chapter than its site lists now", () => {
    const NAME = "quiet-garden"
    const shortRow = (id: string, more: object) => [{ mangaId: id, sourceId: "reader.example", kind: "short", ...more }]
    const start = async (shown: Shown, read = 11) => {
        const worker = await startWorker(ENTRY, webOf({ [NAME]: shown }))
        await worker.visit(chapter(NAME, read))
        await worker.add(chapter(NAME, read))
        await worker.check()
        const { id } = await titleOf(worker, NAME)
        const use = () => worker.ask({ type: "updates:use-listed-number", mangaId: id })
        const numbers = async () =>
            rowsOf<{ sortKey: number }>(await worker.save(), "chapters")
                .map(row => row.sortKey)
                .toSorted((a, b) => a - b)
        const status = () => worker.ask({ type: "updates:get" }) as Promise<Record<string, unknown>>
        return { worker, id, use, numbers, status }
    }

    it("goes back to the site's number when the reader says so, and hears of the next chapter", async () => {
        const shown: Shown = { listed: 11, mistyped: 110 }
        const { worker, id, use, numbers, status } = await start(shown)
        expect(await titleOf(worker, NAME)).toMatchObject({ latestChapterNumber: 110 })

        Object.assign(shown, { listed: 12, mistyped: undefined })
        const found = await worker.check()
        expect(found.status).toMatchObject({ listTitles: shortRow(id, { listed: 12, saved: 110 }) })
        expect(await titleOf(worker, NAME)).toMatchObject({ latestChapterNumber: 110 })

        expect(await use()).toBe(true)
        expect(await status()).toMatchObject({ listTitles: [], shortLists: {} })
        expect(await titleOf(worker, NAME)).toMatchObject({
            ...{ latestChapterNumber: 12, latestResetAt: expect.any(Number), lastReadChapterNumber: 11 },
            sourceUrl: chapter(NAME, 12)
        })
        expect(await numbers()).toEqual(Array.from({ length: 12 }, (_, i) => i + 1))
        expect(await use()).toBe(false)

        expect((await worker.check()).status).toMatchObject({ listTitles: [] })
        expect(worker.notices).toEqual([])
        shown.listed = 13
        await worker.check()
        expect(worker.notices).toEqual([NAME])
        expect(await titleOf(worker, NAME)).toMatchObject({ latestChapterNumber: 13 })
    }, 60_000)

    it("keeps its chapter when that was read after the check", async () => {
        const shown: Shown = { listed: 11, mistyped: 110 }
        const { worker, use, numbers } = await start(shown)
        Object.assign(shown, { mistyped: undefined })
        await worker.check()
        await worker.visit(chapter(NAME, 110))
        expect(await use()).toBe(false)
        expect(await titleOf(worker, NAME)).toMatchObject({ latestChapterNumber: 110, lastReadChapterNumber: 110 })
        expect(await numbers()).toContain(110)
    }, 60_000)

    it("is named with both numbers when the page the reader visits shows more than a check finds", async () => {
        const { worker, id, status } = await start({ listed: 63, inTab: 100 }, 60)
        expect(await titleOf(worker, NAME)).toMatchObject({ latestChapterNumber: 100, lastReadChapterNumber: 60 })
        expect(await status()).toMatchObject({ listTitles: shortRow(id, { listed: 63, saved: 100 }) })
        await worker.visit(chapter(NAME, 64))
        await worker.check()
        expect(await status()).toMatchObject({ listTitles: shortRow(id, { listed: 63 }) })
        expect(await titleOf(worker, NAME)).toMatchObject({ latestChapterNumber: 100, lastReadChapterNumber: 64 })
        expect(worker.notices).toEqual([])
    }, 60_000)
})
