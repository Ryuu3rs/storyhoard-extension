import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { rowsOf, startWorker, type WebPage, type WholeWorker } from "../test-support/whole-worker"

// A site, a file and the account send markup as a name, script addresses, addresses of other hosts, the names of what
// every object has as ids, and far more links than any series. Nothing of it may be kept as an address or opened, and
// every page of the app must still get its answers.
type Row = Record<string, any>
const NAMES = [
    '<img src=x onerror="alert(1)">',
    '"><script>alert(1)</script>',
    "__proto__",
    "javascript:alert(1)",
    "constructor"
]
const IDS = ["__proto__", "constructor", "toString", "valueOf", "good.example:manga:good"]
const SCRIPTS = [
    "javascript:alert(1)",
    " jAvAsCrIpT:alert(1)//chapter-9",
    "data:text/html,<script>alert(1)</script>",
    "file:///c:/chapter-9",
    "chrome-extension://storyhoard/app.html?chapter-9"
]
const ELSEWHERE = [
    "https://other.example/manga/x/chapter-9",
    "//other.example/manga/x/chapter-9",
    "http://127.0.0.1/x/9"
]
const ADDRESSES: Record<string, string[]> = {
    manga: ["sourceUrl", "mangaUrl", "lastReadChapterUrl"],
    chapters: ["url"],
    sourceLinks: ["url"],
    versions: ["url"]
}
const LISTS = [
    ...["library:list", "library:overview", "library:cleanup:scan", "stats:get", "history:list", "activity:get"],
    ...["updates:get", "data:export", "log:export", "support:rows", "source:list", "sources:list", "title:unresolved"],
    ...["fixit:library-sites", "fixit:names", "title:unresolved"]
]
const OF_TITLE = ["library:get", "title:sources", "chapter:adjacent", "chapter:resume", "manga:genres", "support:rows"]

const pages = new Map<string, WebPage>()
let account: FakeAccount
let worker: WholeWorker

const load = () => import("../../entrypoints/background")
const page = (url: string) => pages.get(url)
const titles = async () => rowsOf<Row>(await worker.save(), "manga")

// What is wrong with what is stored and with what the app's pages are told.
async function harm(): Promise<string[]> {
    const device = await worker.save()
    const found = [...worker.openedPages].map(url => `opened ${url}`)
    for (const [table, fields] of Object.entries(ADDRESSES))
        for (const row of rowsOf<Row>(device, table))
            for (const field of fields)
                if (/^\s*(javascript|data|file|chrome-extension):/i.test(row[field] ?? ""))
                    found.push(`${table}.${field} ${row[field]}`)
    if (Object.keys(Object.prototype).length > 0 || "polluted" in {}) found.push("the prototype of every object")
    const requests = [
        ...LISTS.map(type => ({ type })),
        ...rowsOf<Row>(device, "manga").flatMap(({ id }) => OF_TITLE.map(type => ({ type, mangaId: id as string })))
    ]
    for (const request of requests) await worker.ask(request).catch(error => found.push(String(error)))
    return found
}

beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    pages.clear()
    account = new FakeAccount()
    worker = await startWorker(load, { page, rendered: page, api: (url, init) => accountAnswer(account, url, init) })
    // Opened are only pages a check may look at, never one a site chose.
    worker.openedPages.length = 0
})

describe("harmful input", { timeout: 60_000 }, () => {
    it("from a site", async () => {
        const slugs = ["x", ...IDS.slice(0, 4), "..%2f..%2fadmin", "%E0%A4%A"]
        for (const [i, slug] of slugs.entries()) {
            const host = `https://bad-${i}.example`
            const links = [1, 2, 3].map(n => ({ href: `/manga/${slug}/chapter-${n}`, text: `Chapter ${n}` }))
            for (const href of [...SCRIPTS, ...ELSEWHERE]) links.push({ href, text: "Chapter 9" })
            const title = NAMES[i % NAMES.length]!
            const shown = { title, heading: title, cover: SCRIPTS[i % SCRIPTS.length]!, links }
            pages.set(`${host}/manga/${slug}`, shown)
            pages.set(`${host}/manga/${slug}/chapter-1`, { ...shown, reader: true })
            await worker.visit(`${host}/manga/${slug}/chapter-1`)
            await worker.add(`${host}/manga/${slug}/chapter-1`)
        }
        await worker.check()
        expect(await titles()).toHaveLength(slugs.length)
        const chapters = rowsOf<Row>(await worker.save(), "chapters")
        expect(chapters.length).toBeGreaterThan(slugs.length)
        expect(chapters.filter(({ url }) => !/^https:\/\/bad-\d\.example\//.test(url))).toEqual([])
        expect(chapters.filter(({ sortKey }) => sortKey > 3)).toEqual([])
        expect(await harm()).toEqual([])
    })

    it("from a file", async () => {
        const at = Date.now() - 60_000
        const each = (row: (id: string, i: number) => Row) => IDS.map(row)
        const script = (i: number) => SCRIPTS[i % SCRIPTS.length]
        const data = {
            manga: each((id, i) => ({
                ...{ id, title: NAMES[i], normalizedTitle: `t${i}`, authors: [NAMES[0]], status: "ongoing" },
                ...{
                    sourceId: id === IDS.at(-1) ? "good.example" : id,
                    sourceMangaId: id,
                    sourceUrl: script(i),
                    mangaUrl: script(i + 1)
                },
                ...{ coverUrl: script(i), lastReadChapterUrl: script(i), lastReadChapterNumber: 1 },
                ...{ categories: IDS, formerIds: ["__proto__"], notes: NAMES[1], addedAt: at, updatedAt: at }
            })),
            chapters: each((id, i) => ({
                ...{ id, mangaId: id, sourceId: id, title: NAMES[0], sortKey: 1 },
                url: i % 2 ? script(i) : "https://good.example/1"
            })),
            sourceLinks: each((id, i) => ({ mangaId: id, sourceId: id, url: script(i), addedAt: at, updatedAt: at })),
            progress: each(id => ({
                ...{ mangaId: id, chapterId: id, pageIndex: 0, pageCount: 1, completed: true, updatedAt: at }
            })),
            historyEvents: each(id => ({ mangaId: id, chapterId: id, type: "completed", occurredAt: at })),
            versions: each((id, i) => ({
                ...{ id, workKey: id, sourceId: id, sourceMangaId: id, url: script(i), languages: ["en"] },
                ...{ health: "ok", numberingKind: "chapter", lastSeenAt: at, observedVia: "search" }
            })),
            sourcePrefs: each((id, position) => ({ sourceId: id, position, name: NAMES[0], updatedAt: at }))
        }
        // JSON.parse makes a field called __proto__, which a written object does not have.
        const envelope = JSON.parse(
            JSON.stringify({ format: "all-mangas-reader", version: 1, exportedAt: at, data }).replace(
                '"data":{',
                '"data":{"__proto__":{"polluted":1},"oldIds":{"__proto__":{"polluted":1}},'
            )
        )
        await worker.ask({ type: "data:import", envelope })
        expect((await titles()).map(({ id }) => id).sort()).toEqual(["good.example:manga:good"])
        await worker.check()
        expect(await harm()).toEqual([])
    })

    it("from the account", async () => {
        const at = Date.now()
        const rows = [...IDS, ...IDS.map(id => `bad.example:manga:${id}`)].map((clientId, i) => ({
            ...{ clientId, clientUpdatedAt: at, title: NAMES[i % NAMES.length], normalizedTitle: "x" },
            ...{ sourceId: "bad.example", sourceMangaId: clientId },
            mangaUrl: i % 2 ? SCRIPTS[(i >> 1) % SCRIPTS.length] : `https://bad.example/manga/${i}`,
            ...{ coverUrl: SCRIPTS[0], lastReadChapterUrl: SCRIPTS[1], lastReadChapterNumber: 1e308, lastReadAt: at },
            ...{ latestChapterNumber: 1e308, categories: IDS, genres: IDS, notes: NAMES[1] }
        }))
        account.apply(rows as never[], "ext/2")
        await worker.ask({ type: "account:link", token: "made-up-token" })
        await worker.ask({ type: "account:sync" })
        await worker.check()
        const known = [...IDS.slice(4), ...IDS.map(id => `bad.example:manga:${id}`)]
        expect((await titles()).map(({ id }) => id).sort()).toEqual(known.filter((_id, i) => i % 2 === 0).sort())
        expect(await harm()).toEqual([])
    })

    it("as a list of 100,000 chapters", async () => {
        const links = Array.from({ length: 100_000 }, (_, n) => ({
            href: `/manga/many/chapter-${n + 1}`,
            text: `Chapter ${n + 1}`
        }))
        const chapter = "https://many.example/manga/many/chapter-1"
        pages.set(chapter, { title: "Many", links: links.slice(0, 3), reader: true })
        pages.set("https://many.example/manga/many", { title: "Many", links })
        await worker.visit(chapter)
        await worker.add(chapter)
        await worker.check()
        expect((await titles())[0]).toMatchObject({ title: "Many", lastReadChapterNumber: 1 })
        expect(await harm()).toEqual([])
    })
})
