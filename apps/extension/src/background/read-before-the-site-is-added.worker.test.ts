import "fake-indexeddb/auto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { quiet, rowsOf, startWorker, type Web } from "../test-support/whole-worker"

// One device added a site, another one has its titles from the account only and reads on there. Reading goes on in the
// title that is there, however the site writes its chapter addresses.
const ENTRY = () => import("../../entrypoints/background")
const NOW = Date.UTC(2026, 11, 1, 8)
const DAY = 86_400_000
type Row = { id: string; lastReadChapterNumber?: number }

beforeEach(quiet)
afterEach(() => vi.restoreAllMocks())

const SHAPES = {
    "beside the series": ["", (slug: string, n: number) => `/${slug}-chapter-${n}`],
    "under the series": ["/manga", (slug: string, n: number) => `/manga/${slug}/chapter-${n}`]
} as const

function world([folder, chapterAt]: (typeof SHAPES)[keyof typeof SHAPES]) {
    const account = new FakeAccount()
    const series = { tower: "Tower", "tower-of-glass": "Tower of Glass" }
    const at = (slug: string, n: number, host = "reader.example") => `https://${host}${chapterAt(slug, n)}`
    const numbers = [1, 2, 3, 4, 5, 6]
    const web: Web = {
        page: url => {
            const { pathname } = new URL(url)
            for (const [slug, title] of Object.entries(series)) {
                const page = `${folder}/${slug}`
                if (pathname === page)
                    return { title, links: numbers.map(n => ({ href: chapterAt(slug, n), text: `Chapter ${n}` })) }
                const n = numbers.find(n => pathname === chapterAt(slug, n))
                if (n) return { title: `${title} Chapter ${n}`, links: [{ href: page, text: title }], reader: true }
            }
            return undefined
        },
        api: (url, init) => accountAnswer(account, url, init)
    }
    async function device(time: number) {
        const worker = await startWorker(ENTRY, web, { at: time, databases: [], storage: {} })
        await worker.tell("runtime.onInstalled", { reason: "install" })
        await worker.ask({ type: "account:link", token: "made-up-token" })
        await worker.ask({ type: "account:sync" })
        const titles = async () =>
            Object.fromEntries(rowsOf<Row>(await worker.save(), "manga").map(m => [m.id, m.lastReadChapterNumber]))
        return { ...worker, titles }
    }
    return { at, device }
}

it.each(Object.keys(SHAPES) as (keyof typeof SHAPES)[])("goes on in the synced title, chapters %s", async shape => {
    const { at, device } = world(SHAPES[shape])
    const first = await device(NOW)
    await first.visit(at("tower", 4))
    await first.add(at("tower", 4))
    await first.ask({ type: "account:sync" })

    const second = await device(NOW + DAY)
    await second.visit(at("tower", 5))
    expect(await second.titles()).toEqual({ "reader.example:manga:tower": 5 })

    await second.visit(at("tower", 6, "www.reader.example"))
    expect(await second.titles()).toEqual({ "reader.example:manga:tower": 6 })

    await second.visit(at("tower-of-glass", 2))
    expect(await second.titles()).toEqual({
        "reader.example:manga:tower": 6,
        "detected:reader.example:manga:tower-of-glass": 2
    })
})
