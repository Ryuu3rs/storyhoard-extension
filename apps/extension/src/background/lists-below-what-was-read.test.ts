import { afterEach, describe, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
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

        // What an older version left: the end of the cut list, below what was read.
        const device = await worker.save()
        const stored = rowsOf<Title>(device, "manga").find(({ id }) => id === title.id)!
        Object.assign(stored, { latestChapterNumber: 3, latestChapterId: "reader.example:chapter:quiet-garden:3" })
        const updated = await startWorker(ENTRY, webOf(shown), device)
        await updated.check()
        expect(await titleOf(updated, "quiet-garden")).toMatchObject({ latestChapterNumber: 12 })
        expect(updated.notices).toEqual([])
    }, 60_000)

    it("hears of the first chapter after it once the list reaches that far", async () => {
        const shown = { "quiet-garden": { listed: 3 }, "iron-harbor": { listed: 6 } }
        const worker = await startWorker(ENTRY, webOf(shown))
        await worker.visit(chapter("quiet-garden", 12))
        await worker.visit(chapter("iron-harbor", 4))
        await worker.add(chapter("iron-harbor", 4))
        await worker.check()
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

    it("goes back on another device too, which then goes on from the real chapter", async () => {
        const account = new FakeAccount()
        const shown: Shown = { listed: 11, mistyped: 110 }
        const web: Web = { ...webOf({ [NAME]: shown }), api: (url, init) => accountAnswer(account, url, init) }
        const sync = (worker: WholeWorker) => worker.ask({ type: "account:sync" })
        let worker = await startWorker(ENTRY, web)
        await worker.visit(chapter(NAME, 11))
        await worker.add(chapter(NAME, 11))
        await worker.check()
        const { id: mangaId } = await titleOf(worker, NAME)
        await worker.ask({ type: "account:link", token: "made-up-token" })
        await sync(worker)
        const both = await worker.save()

        Object.assign(shown, { listed: 12, mistyped: undefined })
        worker = await startWorker(ENTRY, web, structuredClone(both))
        await worker.check()
        expect(await worker.ask({ type: "updates:use-listed-number", mangaId })).toBe(true)
        await sync(worker)

        worker = await startWorker(ENTRY, web, structuredClone(both))
        await sync(worker)
        const goesOnAt = () => worker.ask({ type: "chapter:resume", mangaId })
        const fresh = async () =>
            ((await worker.ask({ type: "updates:new-chapters", mangaId })) as unknown as { url: string }[]).map(
                row => row.url
            )
        expect(await titleOf(worker, NAME)).toMatchObject({ latestChapterNumber: 12, lastReadChapterNumber: 11 })
        expect(await fresh()).not.toContain(chapter(NAME, 110))
        await worker.visit(chapter(NAME, 12))
        expect(await goesOnAt()).toEqual({ url: chapter(NAME, 12) })
        expect(await worker.ask({ type: "chapter:adjacent", mangaId })).toMatchObject({ next: null })
        shown.listed = 13
        await worker.check()
        expect(await goesOnAt()).toEqual({ url: chapter(NAME, 13) })
        expect(await fresh()).toEqual([chapter(NAME, 13)])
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

// Only a chapter opened in the series a check lists says that the list is short. The same story on another site, in
// another series of the site, or by a number the reader typed can be counted another way.
describe("a title read further on another count than its site's", () => {
    const NAME = "quiet-garden"
    const ON_SITE = series(NAME)
    const OLD = "https://old-reader.example/manga/quiet-garden"
    const OTHER = series("quiet-garden-old")
    type Ends = Record<string, number>
    const bySeries = (ends: Ends): Web => ({
        page: (url): WebPage | undefined => {
            const [, address = "", n] = /^(.*\/manga\/[a-z-]+)(?:\/chapter-(\d+))?$/.exec(url) ?? []
            const to = ends[address]
            if (to === undefined) return undefined
            if (n !== undefined) return { title: `${NAME} Chapter ${n}`, links: [], reader: true }
            const at = (i: number) => ({ href: `${address}/chapter-${i + 1}`, text: `Chapter ${i + 1}` })
            return { title: NAME, links: Array.from({ length: to }, (_, i) => at(i)).reverse() }
        }
    })
    const link = { type: "library:link-url", mangaUrl: ON_SITE }
    const change = { type: "library:switch", sourceId: "reader.example", sourceMangaId: NAME, mangaUrl: ON_SITE }
    const type = { type: "library:numbers", lastReadChapterNumber: 40 }
    type Move = (worker: WholeWorker, mangaId: string, ends: Ends) => Promise<unknown>
    it.each<[string, from: string, to: number, move: Move]>([
        [
            "on another site, before its page here was linked",
            OLD,
            40,
            (worker, id) => worker.ask({ ...link, mangaId: id })
        ],
        [
            "on another site, before its source was changed",
            OLD,
            40,
            (worker, id) => worker.ask({ ...change, mangaId: id })
        ],
        [
            "on another site, since its source was changed",
            OLD,
            40,
            async (worker, id, ends) => {
                await worker.ask({ ...change, mangaId: id })
                await worker.check()
                ends[OLD] = 41
                await worker.visit(`${OLD}/chapter-41`)
            }
        ],
        [
            "in another series here, before this one was linked",
            OTHER,
            40,
            (worker, id) => worker.ask({ ...link, mangaId: id })
        ],
        ["by a typed number", ON_SITE, 11, (worker, id) => worker.ask({ ...type, mangaId: id })]
    ])(
        "%s: every next chapter is news, and the site is well",
        async (_, from, to, move) => {
            const ends: Ends = { [OLD]: 40, [OTHER]: 40, [ON_SITE]: 12, [series("first")]: 5 }
            const worker = await startWorker(ENTRY, bySeries(ends))
            await worker.visit(chapter("first", 5))
            expect(await worker.add(chapter("first", 5))).toMatchObject({ ok: true })
            await worker.visit(`${from}/chapter-${to}`)
            if (from === OLD) expect(await worker.add(`${from}/chapter-${to}`)).toMatchObject({ ok: true })
            await worker.check()
            const titles = async () => rowsOf<Title>(await worker.save(), "manga")
            const first = (await titles()).find(title => title.sourceMangaId === "first")!
            await worker.ask({ type: "library:remove", mangaId: first.id })
            const [{ id }] = (await titles()) as [Title]
            await move(worker, id, ends)
            await worker.check()
            expect((await titles())[0]).toMatchObject({ latestChapterNumber: 12 })
            worker.notices.length = 0
            for (const next of [13, 14, 15]) {
                ends[ON_SITE] = next
                const { status } = await worker.check()
                const { latestChapterAt, latestChapterNumber } = (await titles())[0]!
                expect({ next, latestChapterNumber, notices: worker.notices.splice(0) }).toEqual({
                    ...{ next, latestChapterNumber: next, notices: [NAME] }
                })
                expect(latestChapterAt).toBeGreaterThan(Date.now() - 60 * 60_000)
                expect(status).toMatchObject({ updated: 1, listTitles: [], shortLists: {} })
            }
            const { storage } = await worker.save()
            expect(storage["profileHealth"]).toMatchObject({ "reader.example": { state: "healthy" } })
        },
        60_000
    )

    // Versions before 0.33.1 left the row of a misread chapter behind when the reader put the number right.
    it("by a misread chapter the reader has put right since: the next chapter is news", async () => {
        const ends: Ends = { [ON_SITE]: 12 }
        let worker = await startWorker(ENTRY, bySeries(ends))
        await worker.visit(`${ON_SITE}/chapter-11`)
        await worker.add(`${ON_SITE}/chapter-11`)
        await worker.check()
        const device = await worker.save()
        const [title] = rowsOf<Title & { lastReadChapterId?: string }>(device, "manga")
        const rows = rowsOf<{ id: string; sortKey: number; url: string }>(device, "chapters")
        const misread = { ...rows[0]!, id: `${title!.id}:ext:ch-110`, url: `${ON_SITE}/chapter-110`, sortKey: 110 }
        rows.push(misread)
        title!.lastReadChapterId = misread.id
        worker = await startWorker(ENTRY, bySeries(ends), device)
        ends[ON_SITE] = 13
        expect((await worker.check()).status).toMatchObject({ updated: 1, listTitles: [] })
        expect(worker.notices).toEqual([NAME])
    }, 60_000)
})
