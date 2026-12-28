import { describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { rowsOf, startWorker, type WebPage } from "../test-support/whole-worker"

// A title added by the address of its series page shows the picture that page names, from a copy of its own: many image
// hosts give theirs to no other page. A picture that cannot be had keeps no title out of the library.

const SITE = "https://reader.example"
const COVER = "https://img.reader.example/lantern.jpg"
const chapter = (series: string, n: number) => `${SITE}/manga/${series}/chapter-${n}`
const page = (url: string): WebPage | undefined => {
    const [, series, n] = /^\/manga\/([a-z]+)(?:\/chapter-(\d+))?$/.exec(new URL(url).pathname) ?? []
    if (!series) return undefined
    const links = [3, 2, 1].map(number => ({ href: chapter(series, number), text: `Chapter ${number}` }))
    return n ? { title: `${series} Chapter ${n}`, links, reader: true } : { title: series, links, cover: COVER }
}

describe("a title added by its series page", { timeout: 60_000 }, () => {
    it.each([
        ["with a copy of its cover", 200, 1],
        ["without one when the image host refuses it", 403, 0]
    ])("is in the library %s", async (_, status, copies) => {
        const worker = await startWorker(() => import("../../entrypoints/background"), { page })
        await worker.visit(chapter("harbor", 1))
        await worker.add(chapter("harbor", 1))
        const site = globalThis.fetch
        vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = input instanceof Request ? input.url : String(input)
            if (new URL(url).host !== "img.reader.example") return site(input, init)
            return new Response("a picture", { status, headers: { "content-type": "image/jpeg" } })
        })

        const answer = await worker.ask<{ mangaId: string }>({
            type: "library:add-series",
            url: `${SITE}/manga/lantern`
        })
        expect(answer).toMatchObject({ supported: true, added: true })
        const device = await worker.save()
        const title = rowsOf<LibraryManga>(device, "manga").find(({ id }) => id === answer.mangaId)
        expect(title).toMatchObject({ coverUrl: COVER, latestChapterNumber: 3 })
        const kept = rowsOf<{ mangaId: string }>(device, "covers").filter(({ mangaId }) => mangaId === answer.mangaId)
        expect(kept).toHaveLength(copies)
    })
})
