import { beforeAll, describe, expect, it, vi } from "vitest"
import { rowsOf, startWorker, type SavedDevice, type WebPage } from "../test-support/whole-worker"

// A title moved to another site is still read on the one it left, where the address of a chapter holds only an id. That
// site's list is not read any more, so the page itself has to say which chapter it is.
const ENTRY = () => import("../../entrypoints/background")
beforeAll(() => startWorker(ENTRY, { page: () => undefined }), 600_000)

type Row = Record<string, any>
const NUMBERS = [1, 2, 3, 4, 5, 6]
const OLD = "https://ids.example/manga/salt-road"
const NEW = "https://numbered.example/series/907/salt-road"
const oldAt = (n: number) => `${OLD}/chapter/${9_475_000 + n * 10}`
const newAt = (n: number) => `${NEW}/chapter-${n}`

const OTHER = "https://numbered.example/series/811/night-owl"

// `named`: what the page of a chapter on the old site has for a title.
const pageWith =
    (named: (n: number) => string, loadedUrl?: string) =>
    (url: string): WebPage | undefined => {
        for (const [name, series, at, title] of [
            ["Salt Road", OLD, oldAt, named],
            ["Salt Road", NEW, newAt, undefined],
            ["Night Owl", OTHER, (n: number) => `${OTHER}/chapter-${n}`, undefined]
        ] as const) {
            if (url === series)
                return { title: name, links: NUMBERS.map(n => ({ href: at(n), text: `Chapter ${n}` })).reverse() }
            const n = NUMBERS.find(n => at(n) === url)
            const links = [{ href: series, text: name }]
            if (n)
                return {
                    title: title?.(n) ?? `${name} Chapter ${n}`,
                    links,
                    reader: true,
                    ...(at === oldAt && n > 2 ? { loadedUrl } : {})
                }
        }
        return undefined
    }

// Read up to 2 on the old site, then moved to the new one. `later`: the titles of the pages from 3 on.
type Apis = Parameters<typeof startWorker>[3]
async function movedAway(later = (n: number) => `Salt Road Chapter ${n}`, loadedUrl?: string, apis?: Apis) {
    const named = (n: number) => (n < 3 ? `Salt Road Chapter ${n}` : later(n))
    const worker = await startWorker(ENTRY, { page: pageWith(named, loadedUrl) }, undefined, apis)
    for (const url of [`${OTHER}/chapter-1`, oldAt(1)]) {
        await worker.visit(url)
        const added = await worker.add(url)
        expect(added).toMatchObject({ ok: true })
        if (!added["carriedOver"]) await worker.ask({ type: "page:capture", url })
    }
    await worker.check()
    await worker.visit(oldAt(2))
    const mangaId = titlesOf(await worker.save()).at(0)!["id"]
    const { candidate } = await worker.ask<{ candidate: Row }>({ type: "title:source-preview", mangaId, url: NEW })
    const { sourceId, sourceMangaId, mangaUrl } = candidate
    const to = { sourceId, sourceMangaId, mangaUrl }
    await worker.ask({ type: "title:source-change", mangaId, allowTabFallback: true, ...to })
    return worker
}
const titlesOf = (saved: SavedDevice) => rowsOf<Row>(saved, "manga").filter(title => title["title"] === "Salt Road")
function readingOf(saved: SavedDevice) {
    const [title, ...others] = titlesOf(saved)
    const done = new Set(rowsOf<Row>(saved, "progress").flatMap(row => (row["completed"] ? [row["chapterId"]] : [])))
    const numberOf = new Map(
        rowsOf<Row>(saved, "chapters")
            .filter(row => row["mangaId"] === title!["id"])
            .map(row => [row["id"], row["sortKey"]])
    )
    const read = [...numberOf].flatMap(([id, number]) => (done.has(id) ? [number] : []))
    const events = rowsOf<Row>(saved, "historyEvents").flatMap(({ type, mangaId, chapterId }) =>
        type === "completed" && mangaId === title!["id"] ? [numberOf.get(chapterId)] : []
    )
    return {
        others: others.length,
        position: title!["lastReadChapterNumber"],
        read: read.sort(),
        events: events.sort()
    }
}

describe("a title read on the site it was moved away from", () => {
    it("goes on from chapter to chapter there", async () => {
        const worker = await movedAway()
        for (const n of [3, 4]) await worker.visit(oldAt(n))
        const expected = { others: 0, position: 4, read: [1, 2, 3, 4], events: [1, 2, 3, 4] }
        expect(readingOf(await worker.save())).toEqual(expected)
        await worker.check()
        await worker.visit(oldAt(4))
        expect(readingOf(await worker.save())).toEqual(expected)
    })

    it("counts a chapter once that is marked read by the label of its page", async () => {
        const worker = await movedAway(() => "Salt Road")
        await worker.visit(oldAt(3))
        await worker.ask({ type: "chapter:track", url: oldAt(3), label: "Chapter 3" })
        const expected = { others: 0, position: 3, read: [1, 2, 3], events: [1, 2, 3] }
        expect(readingOf(await worker.save())).toEqual(expected)
    })

    it("asks for no access and tells nothing when the page cannot be read", async () => {
        const request = vi.fn(async () => false)
        const told = vi.spyOn(console, "error")
        const executeScript = vi.fn(async () => Promise.reject(new Error("Cannot access contents of the page")))
        const worker = await movedAway(undefined, undefined, { "permissions.request": request })
        const real = (globalThis as unknown as { browser: Row }).browser
        const scripting = { executeScript }
        vi.stubGlobal(
            "browser",
            new Proxy(real, { get: (_, key) => (key === "scripting" ? scripting : real[key as string]) })
        )
        await worker.visit(oldAt(3))
        expect(readingOf(await worker.save())).toMatchObject({ position: 2, read: [1, 2, Infinity] })
        expect(executeScript).toHaveBeenCalled()
        expect(request).not.toHaveBeenCalled()
        expect(told).not.toHaveBeenCalled()
    })

    it("keeps its place when the page names no chapter", async () => {
        const worker = await movedAway(() => "Salt Road 100")
        await worker.visit(oldAt(3))
        const { position, read } = readingOf(await worker.save())
        expect({ position, read }).toEqual({ position: 2, read: [1, 2, Infinity] })
    })

    it.each([
        ["Salt Road - The #1 Manga Reader", Infinity],
        ["No. 1 Manga Site | Salt Road", Infinity],
        ["Beast No. 8 | Read Online", Infinity],
        ["Beast No. 8 Chapter 3", 3],
        ["#1 Manga Reader | Salt Road Chapter 3", 3],
        ["Salt Road #3 - The Gate", 3],
        ["Salt Road \u7b2c3\u8bdd", 3],
        ["Mob 100 Chapter 3", 3],
        ["Salt Road Season 2 Chapter 3 Page 7", 3],
        ["Salt Road Chapter 3-5", 3],
        ["Salt Road #3", 3]
    ])("reads the chapter in %s", async (name, number) => {
        const worker = await movedAway(() => name)
        await worker.visit(oldAt(3))
        const position = number === 3 ? 3 : 2
        expect(readingOf(await worker.save())).toMatchObject({ position, read: [1, 2, number] })
    })

    it("leaves a chapter without a number when a reader turned to it and still shows the one before it", async () => {
        const worker = await movedAway(() => "Salt Road Chapter 3", oldAt(3))
        for (const n of [3, 4]) await worker.visit(oldAt(n))
        expect(readingOf(await worker.save())).toMatchObject({ position: 3, read: [1, 2, 3, Infinity] })
    })
})
