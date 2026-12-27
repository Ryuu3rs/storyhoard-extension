import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga, LogEntry } from "../../core/db/database"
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
        const odd = { [chapter("lantern", 57004)]: { title: "The lantern", links: [], reader: true } }
        worker = await startWorker(load, web, undefined, answersPages)
        await worker.visit(chapter("lantern", 115))
        await worker.add(chapter("lantern", 115))
        await worker.check()
        await worker.visit(chapter("lantern", 57004))
        await worker.check()

        const [row] = store(await worker.save(), "manga").rows as LibraryManga[]
        expect(row!.latestChapterNumber).toBe(57004)
        for (const text of [await textOf(), await textOf(row!.id)]) {
            expect(text).toMatch(/read: 57004 \| latest: 57004 \(from: visit, 2026-12-\d\d\)/)
            expect(text).toContain("address: /manga/<word>/chapter-57004")
            expect(text).toContain("list: 116 chapters, 1 to 116")
            expect(text).toContain("odd: latest is far above the end of the list")
            expect(text).toContain("latest number jumped: The lantern (was: 116, now: 57004, by: visit)")
            expect(text).not.toContain("reader.example")
        }
    })

    it("explains a site that showed a bot check in a tab and held its other titles back", async () => {
        worker = await startWorker(load, { page: url => series("lantern", 5)[url] }, undefined, answersPages)
        await worker.visit(chapter("lantern", 5))
        await worker.add(chapter("lantern", 5))
        const device = await worker.save()
        for (const row of store(device, "archProfiles").rows as { profile: { listSource?: string } }[])
            row.profile.listSource = "tab"
        for (const [name, key] of [
            ["manga", "id"],
            ["sourceLinks", "mangaId"]
        ] as const) {
            const [only] = store(device, name).rows as Record<string, unknown>[]
            const copies = Array.from({ length: 63 }, (_, n) => {
                const copy = JSON.stringify(only).replaceAll("lantern", `lantern${n}`)
                return { ...(JSON.parse(copy) as object), [key]: `${String(only![key])}${n}` }
            })
            store(device, name).rows.push(...copies)
        }

        const gate = `<html><head><title>Just a moment...</title></head><body><a href="/a">a</a><a href="/b">b</a></body></html>`
        let opened = ""
        worker = await startWorker(load, { page: () => ({ title: "", links: [] }) }, device, {
            ...answersPages,
            "tabs.create": async ({ url }: { url: string }) => {
                opened = url
                return { id: 99, url }
            },
            "tabs.get": async (id: number) => (id === 99 ? { id, url: opened, status: "complete" } : undefined),
            "scripting.executeScript": async ({ target }: { target: { tabId: number } }) =>
                target.tabId === 99 ? [{ result: gate }] : [{ result: undefined }]
        })
        await worker.check()

        const text = await textOf()
        expect(text).toContain("problems: needs verify: 64")
        expect(text).toContain("- Source 1: 64 title(s) - open the site once")
        expect(text).toMatch(
            /asked .*: answered 200 .*, opened in a tab .*, page loaded .*, bot check on the page x5 \(\d+ s\), 2 links on the page/
        )
        expect(text).toMatch(/gave up: the site asks to prove you are human \| waited: \d+ s \| held back: 63/)
        expect(await events()).toContainEqual(expect.objectContaining({ why: "challenge" }))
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
