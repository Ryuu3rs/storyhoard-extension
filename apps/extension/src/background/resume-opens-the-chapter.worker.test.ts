import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { quiet, rowsOf, startWorker, type Web, type WholeWorker } from "../test-support/whole-worker"

// A title reaches a second device through the account, before anything there has read its list.
const ENTRY = () => import("../../entrypoints/background")
const HOST = "https://tower.example"
const SERIES = `${HOST}/series/glass-tower`
const at = (chapter: number) => `${SERIES}/chapter-${chapter}`
const OTHER = `${HOST}/series/iron-harbor/chapter-1`
const NUMBERS = [...Array.from({ length: 18 }, (_, i) => i + 1), 18.2]
const NOW = Date.UTC(2026, 11, 1, 8)
const HOUR = 3_600_000

beforeEach(quiet)
afterEach(() => vi.restoreAllMocks())

function world() {
    const account = new FakeAccount()
    const site = { isDown: false, hangs: false, isLimited: false }
    const asked: string[] = []
    const web: Web = {
        page: url => {
            asked.push(url)
            if (site.isDown) return undefined
            if (site.isLimited) return { title: "", links: [], status: 429, headers: { "Retry-After": "3600" } }
            if (url === SERIES)
                return {
                    title: "Glass Tower",
                    links: NUMBERS.map(n => ({ href: at(n), text: `Chapter ${n}` }))
                }
            if (url === `${HOST}/series/iron-harbor`)
                return { title: "Iron Harbor", links: [{ href: OTHER, text: "Chapter 1" }] }
            if (url === OTHER) {
                const links = [{ href: `${HOST}/series/iron-harbor`, text: "Iron Harbor" }]
                return { title: "Iron Harbor Chapter 1", links, reader: true }
            }
            const n = NUMBERS.find(n => url === at(n))
            const links = [{ href: SERIES, text: "Glass Tower" }]
            return n === undefined ? undefined : { title: `Glass Tower Chapter ${n}`, links, reader: true }
        },
        hangs: url => site.hangs && url === SERIES,
        api: (url, init) => accountAnswer(account, url, init)
    }
    return { web, site, asked }
}

async function device(web: Web, time: number): Promise<WholeWorker> {
    const worker = await startWorker(ENTRY, web, { at: time, databases: [], storage: {} })
    await worker.tell("runtime.onInstalled", { reason: "install" })
    await worker.ask({ type: "account:link", token: "made-up-token" })
    await worker.ask({ type: "account:sync" })
    return worker
}

type Row = { id: string; title: string; lastReadChapterNumber?: number; lastReadChapterUrl?: string; sourceUrl: string }
const titleOf = async (worker: WholeWorker) =>
    rowsOf<Row>(await worker.save(), "manga").find(({ title }) => title === "Glass Tower")!
const resume = async (worker: WholeWorker, mangaId: string) =>
    (await worker.ask<{ url?: string }>({ type: "chapter:resume", mangaId })).url

async function readOnTheFirst(web: Web, number: number): Promise<string> {
    const worker = await device(web, NOW)
    await worker.visit(at(1))
    await worker.add(at(1))
    await worker.check()
    const { id: mangaId } = await titleOf(worker)
    await worker.ask({ type: "library:numbers", mangaId, lastReadChapterNumber: number, forwardOnly: true })
    await worker.ask({ type: "account:sync" })
    return mangaId
}

describe("Resume of a title that came through the account", { timeout: 60_000 }, () => {
    it("opens the chapter the other device marked as read up to, with the site out of reach", async () => {
        const { web, site } = world()
        const id = await readOnTheFirst(web, 18.2)
        site.isDown = true
        const second = await device(web, NOW + 6 * HOUR)
        expect(await titleOf(second)).toMatchObject({ lastReadChapterNumber: 18.2, sourceUrl: SERIES })
        expect(rowsOf(await second.save(), "chapters")).toEqual([])
        expect(await resume(second, id)).toBe(at(18.2))
    })

    describe("with a read number that came without an address", () => {
        // 0.35.4 and older sent such a number for every title marked as read up to a chapter.
        async function numberOnly(read: number, browserApis = {}) {
            const { web, site, asked } = world()
            const id = await readOnTheFirst(web, read)
            const second = await device(web, NOW + 6 * HOUR)
            // The site is added there for another series.
            await second.visit(OTHER)
            expect(await second.add(OTHER)).toMatchObject({ ok: true })
            const saved = await second.save()
            expect(rowsOf<{ mangaId: string }>(saved, "chapters").filter(row => row.mangaId === id)).toEqual([])
            for (const row of rowsOf<Row>(saved, "manga")) delete row.lastReadChapterUrl
            const worker = await startWorker(ENTRY, web, saved, browserApis)
            asked.length = 0
            return { id, site, asked, worker }
        }

        it.each([
            [18.2, 18.2],
            [18, 18.2],
            [4, 5]
        ])("reads the list first: read to %d, it opens %d", async (read, opens) => {
            const { id, worker } = await numberOnly(read)
            expect(await resume(worker, id)).toBe(at(opens))
            await worker.save()
            expect(worker.notices).toEqual([])
            expect(await titleOf(worker)).toMatchObject({ lastReadChapterNumber: read })
        })

        it.each(["isDown", "hangs"] as const)("opens the series page when the list cannot be read: %s", async how => {
            const { id, site, worker } = await numberOnly(18.2)
            site[how] = true
            expect(await resume(worker, id)).toBe(SERIES)
        })

        it("asks once for presses that come together", async () => {
            const { id, asked, worker } = await numberOnly(4)
            const opened = await Promise.all([1, 2, 3, 4, 5].map(() => resume(worker, id)))
            expect(opened).toEqual(Array(5).fill(at(5)))
            expect(asked).toEqual([SERIES])
        })

        it("asks once for them when the site refuses, too", async () => {
            const { id, site, asked, worker } = await numberOnly(4)
            site.isLimited = true
            await Promise.all([1, 2, 3, 4, 5].map(() => resume(worker, id)))
            expect(asked).toEqual([SERIES])
        })

        it("does not ask again for some minutes when the list could not be read", async () => {
            const { id, site, asked, worker } = await numberOnly(4)
            site.isDown = true
            await resume(worker, id)
            site.isDown = false
            expect(await resume(worker, id)).toBe(SERIES)
            expect(asked).toEqual([SERIES])
            for (let i = 0; i < 3; i++) await worker.visit("https://elsewhere.example/")
            expect(await resume(worker, id)).toBe(at(5))
        })

        it("leaves a site alone that asked a check for a pause", async () => {
            const { id, site, asked, worker } = await numberOnly(4)
            site.isLimited = true
            await worker.check()
            expect(asked.length).toBeGreaterThan(0)
            asked.length = 0
            expect(await resume(worker, id)).toBe(SERIES)
            expect(asked).toEqual([])
        })

        it("keeps the pause a site asks for on Resume, for the checks too", async () => {
            const { id, site, asked, worker } = await numberOnly(4)
            site.isLimited = true
            await resume(worker, id)
            expect(asked).toEqual([SERIES])
            await worker.check(5)
            expect(asked).toEqual([SERIES])
        })

        it("does not ask a site whose access was taken away", async () => {
            let isGiven = true
            const { id, asked, worker } = await numberOnly(4, {
                "permissions.contains": async () => isGiven,
                "permissions.getAll": async () => ({ origins: isGiven ? ["https://*/*"] : [] })
            })
            isGiven = false
            expect(await resume(worker, id)).toBe(SERIES)
            expect(asked).toEqual([])
        })
    })
})
