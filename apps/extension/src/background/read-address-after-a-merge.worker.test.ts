import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { quiet, rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// A site gave a series a new address, so it is in the library twice. The copy at the old address was read further. After
// the two are merged the title has the new address, and what goes to the account must not lead back to the old one.
const ENTRY = () => import("../../entrypoints/background")
const HOST = "https://reader.example"
const [OLD, NEW, FIRST] = [`${HOST}/manga/quiet-garden`, `${HOST}/manga/quiet-garden_142`, `${HOST}/manga/iron-harbor`]
const ELSEWHERE = "https://harbor.example/manga/quiet-garden"
const at = (series: string, chapter: number) => `${series}/chapter-${chapter}`
const NAMES: Record<string, string> = {
    [OLD]: "Quiet Garden",
    [NEW]: "Quiet Garden",
    [ELSEWHERE]: "Quiet Garden",
    [FIRST]: "Iron Harbor"
}
type Row = {
    id: string
    title: string
    mangaUrl: string
    lastReadChapterId?: string
    lastReadChapterNumber?: number
    lastReadChapterUrl?: string
}

beforeEach(quiet)
afterEach(() => vi.restoreAllMocks())

const gardens = async (worker: WholeWorker) =>
    rowsOf<Row>(await worker.save(), "manga").filter(({ title }) => title === "Quiet Garden")
const chapterOf = async (worker: WholeWorker, id: string | undefined) =>
    rowsOf<{ id: string; url: string; sortKey: number }>(await worker.save(), "chapters").find(row => row.id === id)

function world(rules: 1 | 2 = 2) {
    const account = new FakeAccount()
    account.rules = rules
    // The last chapter the site lists at each address.
    const last: Record<string, number> = { [OLD]: 38, [NEW]: 38, [ELSEWHERE]: 38, [FIRST]: 3 }
    const web: Web = {
        page: url => {
            const [, series = "", chapter] = /^(.*\/manga\/[a-z0-9_-]+?)(?:\/chapter-(\d+))?$/.exec(url) ?? []
            const name = NAMES[series]
            if (!name) return undefined
            if (chapter) {
                return { title: `${name} Chapter ${chapter}`, links: [{ href: series, text: name }], reader: true }
            }
            const links = Array.from({ length: last[series]! }, (_, i) => ({
                href: at(series, i + 1),
                text: `Chapter ${i + 1}`
            }))
            return { title: name, links }
        },
        api: (url, init) => accountAnswer(account, url, init)
    }
    return { account, last, web }
}

const link = async (worker: WholeWorker) => {
    await worker.ask({ type: "account:link", token: "made-up-token" })
    await worker.ask({ type: "account:sync" })
}

type How = "opened" | "typed"
async function firstDevice(web: Web, read: number, how: How, [further, other] = [OLD, NEW]) {
    const worker = await startWorker(ENTRY, web)
    const opened = how === "opened" ? read : 1
    await worker.visit(at(further, opened))
    await worker.add(at(further, opened))
    await worker.check()
    await worker.visit(at(other, 5))
    if (new URL(other).host !== new URL(further).host) await worker.add(at(other, 5))
    await worker.check()
    const titles = await gardens(worker)
    const [kept, gone] = [other, further].map(url => titles.find(row => row.mangaUrl === url)!)
    if (how === "typed") {
        await worker.ask({ type: "library:numbers", mangaId: gone!.id, lastReadChapterNumber: read, forwardOnly: true })
    }
    await link(worker)
    return { worker, kept: kept!, gone: gone! }
}

// Another device, with the site added there for another series, so it may read its lists.
async function newDevice(web: Web, now: number): Promise<SavedDevice> {
    const worker = await startWorker(ENTRY, web, { at: now, databases: [], storage: {} })
    await worker.tell("runtime.onInstalled", { reason: "install" })
    await worker.visit(at(FIRST, 1))
    await worker.add(at(FIRST, 1))
    await link(worker)
    return worker.save()
}

const merge = (worker: WholeWorker, primaryId: string, loserId: string, isYes: boolean) =>
    worker.ask({ type: "library:merge", primaryId, loserIds: [loserId], ...(isYes ? { keepsAddress: true } : {}) })

describe("the read chapter of two copies that were merged", { timeout: 120_000 }, () => {
    const READS = [
        ["caught up", 38, "opened"],
        ["halfway", 30, "opened"],
        ["typed", 38, "typed"]
    ] as const
    const CASES = READS.flatMap(([name, read, how]) =>
        (["newly linked", "had both"] as const).flatMap(second =>
            ([true, false] as const).flatMap(isYes =>
                ([1, 2] as const).map(rules => ({ name, read, how, second, isYes, rules }))
            )
        )
    )
    it.each(CASES)(
        "opens at the address of the title on a second device: $name, $second, yes $isYes, rules $rules",
        async ({ read, how, second, isYes, rules }) => {
            const { web, account } = world(rules)
            const { worker: first, kept, gone } = await firstDevice(web, read, how)
            let device = await first.save()
            let other = second === "had both" ? await newDevice(web, device.at) : undefined
            let worker = await startWorker(ENTRY, web, device)
            await merge(worker, kept.id, gone.id, isYes)
            await worker.ask({ type: "account:sync" })
            const [title] = await gardens(worker)
            // Merged by hand, the title follows the copy that was used last, here the one the number was typed on.
            const home = how === "typed" && !isYes ? OLD : NEW
            expect(title).toMatchObject({
                mangaUrl: home,
                lastReadChapterNumber: read,
                lastReadChapterUrl: at(home, read)
            })
            expect(await chapterOf(worker, title!.lastReadChapterId)).toMatchObject({
                url: at(NEW, read),
                sortKey: read
            })
            device = await worker.save()
            other ??= await newDevice(web, device.at)

            worker = await startWorker(ENTRY, web, other)
            await worker.ask({ type: "account:sync" })
            const { url } = await worker.ask<{ url?: string }>({ type: "chapter:resume", mangaId: title!.id })
            expect(url).toBe(at(home, read))
            await worker.visit(url!)
            expect(await gardens(worker)).toHaveLength(1)
            other = await worker.save()

            const written = () => JSON.stringify([...account.live().values()])
            const settle = async () => {
                worker = await startWorker(ENTRY, web, device)
                await worker.ask({ type: "account:sync" })
                device = await worker.save()
                worker = await startWorker(ENTRY, web, other)
                await worker.ask({ type: "account:sync" })
                other = await worker.save()
            }
            await settle()
            const settled = written()
            await settle()
            expect(written()).toBe(settled)
        }
    )

    it("leads to the new address when a second device read on at the old one first", async () => {
        const { web } = world()
        const { worker: first, kept, gone } = await firstDevice(web, 30, "opened")
        const device = await first.save()
        let worker = await startWorker(ENTRY, web, await newDevice(web, device.at))
        await worker.visit(at(OLD, 31))
        await worker.check()
        const other = await worker.save()
        worker = await startWorker(ENTRY, web, { ...device, at: other.at })
        await merge(worker, kept.id, gone.id, true)
        await worker.ask({ type: "account:sync" })
        const merged = await worker.save()

        worker = await startWorker(ENTRY, web, { ...other, at: merged.at })
        await worker.ask({ type: "account:sync" })
        const there = { mangaUrl: NEW, lastReadChapterNumber: 31, lastReadChapterUrl: at(NEW, 31) }
        expect(await gardens(worker)).toMatchObject([there])
        worker = await startWorker(ENTRY, web, { ...merged, at: (await worker.save()).at })
        await worker.ask({ type: "account:sync" })
        expect(await gardens(worker)).toMatchObject([there])
    })

    it.each([true, false])("sends no address when the new one does not list the chapter: yes %s", async isYes => {
        const { web, last } = world()
        last[NEW] = 35
        const { worker: first, kept, gone } = await firstDevice(web, 38, "opened")
        await merge(first, kept.id, gone.id, isYes)
        await first.ask({ type: "account:sync" })
        const [title] = await gardens(first)
        expect(title).toMatchObject({ mangaUrl: NEW, lastReadChapterNumber: 38 })
        expect(title!.lastReadChapterUrl).toBeUndefined()
        const worker = await startWorker(ENTRY, web, await newDevice(web, (await first.save()).at))
        expect(await gardens(worker)).toMatchObject([{ mangaUrl: NEW, lastReadChapterNumber: 38 }])
        const { url } = await worker.ask<{ url?: string }>({ type: "chapter:resume", mangaId: title!.id })
        expect(url!.startsWith(NEW)).toBe(true)
    })

    it("keeps the address on another site, which can be the only one there is", async () => {
        const { web } = world()
        const { worker, kept, gone } = await firstDevice(web, 38, "opened", [ELSEWHERE, NEW])
        await merge(worker, gone.id, kept.id, false)
        expect(await gardens(worker)).toMatchObject([
            { mangaUrl: ELSEWHERE, lastReadChapterNumber: 38, lastReadChapterUrl: at(ELSEWHERE, 38) }
        ])
    })

    it("gives both copies their own address back when the merge is undone", async () => {
        const { web } = world()
        const { worker, kept, gone } = await firstDevice(web, 38, "opened")
        const reads = async () =>
            (await gardens(worker)).map(row => [row.id, row.lastReadChapterNumber, row.lastReadChapterUrl]).sort()
        const before = await reads()
        expect(before).toEqual(
            [
                [gone.id, 38, at(OLD, 38)],
                [kept.id, 5, at(NEW, 5)]
            ].sort()
        )
        await merge(worker, kept.id, gone.id, true)
        const [backup] = (await worker.ask<{ id: number; reason: string }[]>({ type: "data:backup:list" })).filter(
            ({ reason }) => reason === "pre-merge"
        )
        await worker.ask({ type: "data:backup:restore", id: backup!.id })
        expect(await reads()).toEqual(before)
    })
})
