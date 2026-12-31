import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga, LogEntry } from "../../core/db/database"
import { addedFrom, HOUR, range, siteOf, withTitlesLike, type Shelf } from "../../test-support/script-lists"
import { startWorker, type SavedDevice, type WebPage, type WholeWorker } from "../../test-support/whole-worker"

// The real background goes through what a reader reports, then the page builds the text from what is stored.

const load = () => import("../../../entrypoints/background")
const ORIGIN = "https://reader.example"
const chapter = (series: string, n: number) => `${ORIGIN}/manga/${series}/chapter-${n}`
const series = (name: string, chapters: number): Record<string, WebPage> => {
    const links = Array.from({ length: chapters }, (_, n) => ({
        href: chapter(name, n + 1),
        text: `Chapter ${n + 1}`
    }))
    const page = { title: `The ${name}`, links }
    return Object.fromEntries([
        [`${ORIGIN}/manga/${name}`, page],
        ...links.map(({ href }) => [href, { ...page, reader: true }])
    ])
}

let worker: WholeWorker
const answersPages = {
    "runtime.sendMessage": async (message: { type: string }) => ({ ok: true, data: await worker.ask(message) })
}
const textOf = async (mangaId?: string) => {
    const { supportText } = await import(".")
    return supportText(mangaId)
}
const store = (device: SavedDevice, name: string) =>
    device.databases.flatMap(({ stores }) => stores).find(found => found.name === name)!
const events = async () => {
    const device = await worker.save()
    return (store(device, "logs").rows as LogEntry[])
        .filter(({ scope }) => ["library", "background", "sites", "jobs"].includes(scope))
        .map(({ message, detail }) => {
            const { mangaId: _mangaId, ...rest } = JSON.parse(detail ?? "{}") as Record<string, unknown>
            return { message, ...rest }
        })
}

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}))
afterEach(() => vi.unstubAllEnvs())

describe("the support log of a real run", { timeout: 120_000 }, () => {
    it("explains a latest number that a visit read from an address", async () => {
        const web = { page: (url: string) => ({ ...series("lantern", 116), ...odd })[url] }
        const odd = { [chapter("lantern", 5704)]: { title: "The lantern", links: [], reader: true } }
        worker = await startWorker(load, web, undefined, answersPages)
        await worker.visit(chapter("lantern", 115))
        await worker.add(chapter("lantern", 115))
        await worker.check()
        await worker.visit(chapter("lantern", 5704))
        await worker.check()

        const [row] = store(await worker.save(), "manga").rows as LibraryManga[]
        expect(row!.latestChapterNumber).toBe(5704)
        for (const text of [await textOf(), await textOf(row!.id)]) {
            expect(text).toMatch(/read: 5704 \| latest: 5704 \(from: visit, 2026-12-\d\d\)/)
            expect(text).toContain("address: /manga/<word>/chapter-5704")
            expect(text).toContain("list: 116 chapters, 1 to 116")
            expect(text).toContain("odd: latest is far above the end of the list")
            expect(text).toContain("latest number jumped: The lantern (was: 116, now: 5704, by: visit)")
            expect(text).not.toContain("reader.example")
        }
    })
})

// A site of 64 titles that answers every request with a bot check, with the newest chapter only on an opened page.
// `looksAt` says what a page is, look by look. The last one stays.
type Look = "check" | "leaves" | "bare" | "list"
async function guarded(looksAt: (name: string) => Look[], change?: (device: SavedDevice, ids: string[]) => void) {
    const names = range(1, 64).map(n => `lantern-${n}x`)
    const shelf: Shelf = Object.fromEntries(names.map(name => [name, { out: 10, linked: 0, rest: "page" }]))
    const { web, site } = siteOf(shelf)
    worker = await startWorker(load, web)
    await addedFrom(worker, names[0]!, 10)
    await worker.check()
    const device = withTitlesLike(await worker.save(), names[0]!, names.slice(1))
    const titles = store(device, "manga").rows as (LibraryManga & { sourceMangaId: string })[]
    device.storage["tabListRenderedAt"] = Object.fromEntries(
        titles.map(title => [`${title.sourceId}:${title.sourceMangaId}`, device.at - 4 * HOUR])
    )
    change?.(
        device,
        titles.map(({ id }) => id)
    )
    for (const shown of Object.values(shelf)) shown.out = 11
    site.isGuarded = true
    const { rendered } = web
    const looked = new Map<string, number>()
    web.rendered = url => {
        const looks = looksAt(url.split("/").at(-1)!)
        const at = looked.get(url) ?? 0
        looked.set(url, at + 1)
        const look = looks[Math.min(at, looks.length - 1)]
        if (look === "check") return rendered!(url)
        if (look === "leaves") throw new Error("Frame with ID 0 was removed.")
        if (look === "bare") return { title: "x", links: [{ href: "https://reader.example/", text: "Home" }] }
        site.isGuarded = false
        const shown = rendered!(url)!
        site.isGuarded = true
        return shown
    }
    worker = await startWorker(load, web, device, answersPages)
}

it("tells the chapter below the last one of a stored list that no check has read", { timeout: 60_000 }, async () => {
    worker = await startWorker(load, { page: url => series("lantern", 116)[url] }, undefined, answersPages)
    await worker.visit(chapter("lantern", 5))
    await worker.add(chapter("lantern", 5))
    await worker.check()
    const device = await worker.save()
    delete device.storage["supportCheckedTitles"]
    const chapters = store(device, "chapters").rows as { url: string; sortKey: number }[]
    chapters.find(({ sortKey }) => sortKey === 116)!.sortKey = 5368
    const [row] = store(device, "manga").rows as LibraryManga[]
    row!.latestChapterNumber = 5368
    worker = await startWorker(load, { page: () => undefined }, device, answersPages)
    const { stored } = (await worker.ask({ type: "support:rows" })) as { stored: Record<string, object> }
    expect(stored[row!.id]).toEqual({ count: 116, first: 1, last: 5368, below: 115 })
})

type Rows = { waits: Record<string, string>; rests: Record<string, string> }
const rows = async () => (await worker.ask({ type: "support:rows" })) as Rows

describe("the support log of a site with 64 titles behind a bot check", { timeout: 180_000 }, () => {
    it("tells of one that stays, and of the 63 titles held back for it", async () => {
        await guarded(() => ["check"])
        await worker.check()
        const text = await textOf()
        expect(text).toContain("problems: needs verify: 64")
        expect(text).toContain("- Source 1: 64 title(s) - open the site once")
        expect(text).toMatch(
            /asked .*: answered 403 .*, opened in a tab .*, page loaded .*, bot check on the page x6 \(\d+ s\), 0 links on the page/
        )
        expect(text).toMatch(
            /gave up: the site asks to prove you are human \| waited: \d+ s \| held back: 63 \| paused until/
        )
        expect(await events()).toContainEqual(expect.objectContaining({ why: "challenge" }))
    })

    it("tells of two pages in a row that cannot be read, and of the 62 titles held back for them", async () => {
        await guarded(() => ["leaves"])
        await worker.check()
        expect(worker.openedPages).toHaveLength(2)
        const text = await textOf()
        expect(text).toContain("problems: needs verify: 64")
        expect(text).toMatch(/the page was being replaced x6 \(\d+ s\), the page could not be read/)
        expect(text).toMatch(/gave up: .* \| waited: \d+ s \| held back: 62 \| paused until/)
    })

    it("tells of the only one that cannot be read, and that others wait because the pages of the day are used up", async () => {
        let first = ""
        await guarded(name => (name === (first ||= name) ? ["leaves"] : ["list"]))
        await worker.check()
        expect(worker.openedPages).toHaveLength(24)
        const text = await textOf()
        expect(text).toContain("problems: needs verify: 1\n")
        expect(text).toMatch(/the page was being replaced x6 \(\d+ s\), the page could not be read/)
        expect(text).toMatch(/gave up: the site asks .* \| waited: \d+ s \| held back: 0, its other titles go on\n/)
        expect(text).toContain("pages used today: 24 of 24 here, 24 of 48 in all | titles waiting for one: 40")
        expect(await events()).not.toContainEqual(expect.objectContaining({ why: "challenge" }))
        const [waiting] = Object.keys((await rows()).waits)
        expect(await textOf(waiting)).toContain("waits for a page, the 24 a day of its site are used up")
    })

    it("tells of a bot check that passed by itself and of a list that came late", async () => {
        await guarded(() => ["check", "bare", "bare", "list"])
        await worker.check()
        const [waiting] = Object.keys((await rows()).waits)
        expect(await textOf(waiting)).toMatch(
            /bot check on the page \(\d+ s\), bot check passed by itself \(\d+ s\), list not there yet x2 \(\d+ s\), the list came late \(\d+ s\), \d+ links on the page/
        )
    })

    it("tells which title is left alone for a day because its own list was bad", async () => {
        let bad = ""
        await guarded(
            () => ["list"],
            (device, ids) => {
                bad = ids[0]!
                const [{ sourceId }] = store(device, "manga").rows as [LibraryManga]
                const { at } = device
                device.storage["profileHealth"] = {
                    [sourceId]: { state: "degraded", badRuns: 2, degradedSince: at, lastRunAt: at, bad: [bad] }
                }
                device.storage["updateLastChecked"] = Object.fromEntries(ids.map(id => [id, at]))
            }
        )
        expect((await rows()).rests).toEqual({ [bad]: "own" })
        expect(await textOf(bad)).toContain("left alone for a day, its own list was bad")
    })
})

describe("the event log", { timeout: 120_000 }, () => {
    const web = { page: (url: string) => ({ ...series("lantern", 6), ...series("harbour", 4) })[url] }
    const ids = async () => (store(await worker.save(), "manga").rows as LibraryManga[]).map(({ id }) => id).sort()

    it("gets no line from a check that changes nothing, apart from the one of the run", async () => {
        worker = await startWorker(load, web)
        await worker.visit(chapter("lantern", 5))
        await worker.add(chapter("lantern", 5))
        await worker.check()
        const count = async () => (store(await worker.save(), "logs").rows as LogEntry[]).map(({ message }) => message)
        const before = await count()
        await worker.check()
        const added = (await count()).slice(before.length).filter(message => !message.startsWith("listed "))
        expect(added).toEqual([expect.stringMatching(/^run all: checked 1, updated 0, failed 0$/)])
    })

    it("names what the reader did to a title and to its number", async () => {
        worker = await startWorker(load, web)
        for (const name of ["lantern", "harbour"]) {
            await worker.visit(chapter(name, 4))
            await worker.add(chapter(name, 4))
        }
        const [harbour, lantern] = await ids()
        await worker.ask({ type: "library:numbers", mangaId: lantern, latestChapterNumber: 80 })
        await worker.ask({ type: "library:merge", primaryId: lantern, loserIds: [harbour] })
        await worker.ask({ type: "library:remove", mangaId: lantern })

        const said = await events()
        expect(said).toContainEqual({ message: "title added: Lantern", by: "visit" })
        expect(said).toContainEqual({ message: "latest number jumped: The lantern", was: 6, now: 80, by: "typed" })
        expect(said).toContainEqual({
            message: "title merged: The harbour, into: The lantern",
            by: "merged by the reader"
        })
        expect(said).toContainEqual({ message: "title removed: The lantern", by: "removed by the reader" })
    })

    it("counts what comes in great numbers instead of naming all of it", async () => {
        worker = await startWorker(load, web)
        const { addMany } = await many()
        await addMany(200)
        const said = (await events()).filter(({ message }) => message.includes("title added"))
        expect(said).toHaveLength(6)
        expect(said.at(-1)).toMatchObject({ message: "and 195 more: title added" })
    })

    it("counts the titles a check changed much, in one line when its run ends", async () => {
        await guarded(
            () => ["list"],
            device => void (store(device, "chapters").rows.length = 0)
        )
        const lines = async () => (await events()).filter(({ message }) => message.includes("chapters changed"))
        const before = (await lines()).length
        await worker.check()
        const said = (await lines()).slice(before)
        expect(said).toHaveLength(6)
        expect(said.at(-1)).toEqual({ message: "and 19 more: chapters changed", by: "check" })
    })

    it("tells the chapters a check took out of a list and put into it as one change", async () => {
        const shown = { pages: series("lantern", 6) }
        worker = await startWorker(load, { page: url => shown.pages[url] })
        await worker.visit(chapter("lantern", 5))
        await worker.add(chapter("lantern", 5))
        await worker.check()
        shown.pages = series("lantern", 40)
        await worker.check()
        const said = (await events()).filter(({ message }) => message === "chapters changed: The lantern")
        expect(said.at(-1)).toEqual({ message: "chapters changed: The lantern", added: 34, removed: 0, by: "check" })
    })

    it("says when a scheduled check had to wait for another one", async () => {
        const site = { hangs: false }
        worker = await startWorker(load, { ...web, hangs: () => site.hangs })
        await worker.visit(chapter("lantern", 5))
        await worker.add(chapter("lantern", 5))
        site.hangs = true
        await worker.ask({ type: "updates:check" })
        await worker.tell("alarms.onAlarm", { name: "check-manga-updates" })
        expect((await events()).map(({ message }) => message)).toContain(
            "scheduled check waits: another check still runs"
        )
    })

    it("says that an update went in, and keeps from which version", async () => {
        worker = await startWorker(load, web, undefined, answersPages)
        await worker.updated()
        expect((await events()).map(({ message }) => message)).toContain("updated from 0.35.3 to 0.0.0")
        expect(await textOf()).toMatch(/app: 0\.0\.0 \(updated from 0\.35\.3, 2026-12-\d\d \d\d:\d\d\)/)
        expect(await textOf()).toMatch(/background started: .* \(update\)/)
    })
})

// Titles that a file brings, all in one write or each in its own.
async function many() {
    const { db, trackTitles } = await import("../../core/db/database")
    return {
        addMany: async (count: number) => {
            for (let n = 0; n < count; n++) {
                const id = `reader.example:manga:m${n}`
                const row = { id, title: `Many ${n}`, normalizedTitle: `many ${n}`, sourceId: "reader.example" }
                const rest = {
                    sourceUrl: `${ORIGIN}/manga/m${n}`,
                    authors: [],
                    status: "unknown",
                    addedAt: 1,
                    updatedAt: 1
                }
                await trackTitles([id], () => db.manga.put({ ...row, ...rest } as LibraryManga))
            }
        }
    }
}
