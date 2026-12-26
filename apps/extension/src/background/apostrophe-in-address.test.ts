import { expect, it, vi } from "vitest"
import { rowsOf, startWorker, type WebPage } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

const at = (path: string) => `https://apostrophe.example${path}`

// The list ends each address in double quotes, and the browser leaves an apostrophe in an address as it is.
it.each([
    ["the title of a chapter", "/manga/lantern-keeper", ["chapter-1-the-start", "chapter-2-the-hero's-tale"]],
    ["the name of a series", "/manga/lantern's-keeper", ["chapter-1-the-start", "chapter-2-the-tale"]]
])("an apostrophe in %s cuts no address of a check short", async (_, series, chapters) => {
    let out = 1
    const page = (url: string): WebPage | undefined => {
        const { pathname } = new URL(url)
        const links = chapters.slice(0, out).map((name, i) => ({ href: `${series}/${name}`, text: `Chapter ${i + 1}` }))
        if (pathname === series) return { title: "Lantern Keeper", links }
        const shown = chapters.slice(0, out).findIndex(name => pathname === `${series}/${name}`)
        return shown < 0 ? undefined : { title: `Lantern Keeper Chapter ${shown + 1}`, links: [], reader: true }
    }
    const worker = await startWorker(() => import("../../entrypoints/background"), { page })
    const first = at(`${series}/${chapters[0]}`)
    await worker.visit(first)
    expect(await worker.add(first)).toMatchObject({ ok: true })
    out = 2
    const { status } = await worker.check()
    expect(status).toMatchObject({ failed: 0, emptyLists: {} })
    await worker.visit(at(`${series}/${chapters[1]}`))
    const device = await worker.save()
    const rows = rowsOf<{ url: string; sortKey: number }>(device, "chapters").toSorted((a, b) => a.sortKey - b.sortKey)
    expect(rows.map(({ url }) => url)).toEqual(chapters.map(name => at(`${series}/${name}`)))
    expect(rowsOf<{ lastReadChapterNumber: number }>(device, "manga").map(row => row.lastReadChapterNumber)).toEqual([
        2
    ])
})
