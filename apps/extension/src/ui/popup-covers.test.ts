import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "./row-types"
import { PopupCovers } from "./popup-covers"

const row = (id: string, over: Partial<LibraryManga> = {}): LibraryManga =>
    ({
        id,
        title: id,
        normalizedTitle: id,
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: "reader-example",
        sourceUrl: `https://reader.example/${id}`,
        ...over
    }) as LibraryManga

function harness(cached: readonly string[]) {
    const read = vi.fn(async (titles: readonly LibraryManga[]) => {
        const out = new Map<string, { blob: Blob }>()
        for (const { id } of titles) if (cached.includes(id)) out.set(id, { blob: new Blob([id]) })
        return out
    })
    let minted = 0
    const live = new Set<string>()
    const mint = vi.fn(() => {
        const url = `blob:cover-${++minted}`
        live.add(url)
        return url
    })
    const revoke = vi.fn((url: string) => live.delete(url))
    const asked = () => read.mock.calls.map(([titles]) => titles.map(m => m.id))
    return { covers: new PopupCovers(read, mint, revoke), read, asked, mint, revoke, live }
}

describe("popup covers", () => {
    it("reads and mints only for the rows it is given", async () => {
        const h = harness(["a", "b", "c"])
        const urls = await h.covers.load([row("a"), row("b")])
        expect(h.asked()).toEqual([["a", "b"]])
        expect(Object.keys(urls)).toEqual(["a", "b"])
        expect(h.mint).toHaveBeenCalledTimes(2)
    })

    it("skips titles with a display cover and titles already read", async () => {
        const h = harness(["a", "b", "c"])
        await h.covers.load([row("a"), row("b", { displayCoverUrl: "https://cdn.example/b.jpg" })])
        const urls = await h.covers.load([row("a"), row("c")])
        expect(h.asked()).toEqual([["a"], ["c"]])
        expect(Object.keys(urls).sort()).toEqual(["a", "c"])
        expect(h.mint).toHaveBeenCalledTimes(2)
    })

    it("reads the saved image of a title whose display cover did not load", async () => {
        const h = harness(["b"])
        const b = row("b", { displayCoverUrl: "https://cdn.example/b.jpg" })
        expect(await h.covers.load([b])).toEqual({})
        expect(await h.covers.loadSaved(b)).toEqual({ b: "blob:cover-1" })
        expect(h.asked()).toEqual([["b"]])
    })

    it("does not read again when every row was already asked for", async () => {
        const h = harness([])
        await h.covers.load([row("a")])
        await h.covers.load([row("a")])
        expect(h.read).toHaveBeenCalledTimes(1)
    })

    it("revokes the old URLs on reload, after the new ones are minted", async () => {
        const h = harness(["a", "b"])
        const first = await h.covers.load([row("a"), row("b")])
        const next = await h.covers.reload([row("a")])
        expect(h.asked().at(-1)).toEqual(["a"])
        expect(h.revoke.mock.calls.map(c => c[0]).sort()).toEqual(Object.values(first).sort())
        expect([...h.live]).toEqual(Object.values(next))
    })

    it("revokes everything on unload", async () => {
        const h = harness(["a", "b"])
        await h.covers.load([row("a"), row("b")])
        h.covers.revokeAll()
        expect(h.live.size).toBe(0)
        expect(h.revoke).toHaveBeenCalledTimes(2)
    })

    it("drops a read that a reload overtook instead of minting stale URLs", async () => {
        const h = harness(["a"])
        let release: () => void = () => undefined
        h.read.mockImplementationOnce(
            titles =>
                new Promise(resolve => {
                    release = () => resolve(new Map(titles.map(m => [m.id, { blob: new Blob([m.id]) }])))
                })
        )
        const slow = h.covers.load([row("a")])
        await h.covers.reload([row("a")])
        release()
        await slow
        expect(h.mint).toHaveBeenCalledTimes(1)
        expect(h.live.size).toBe(1)
    })

    it("keeps the list working when the cover read fails", async () => {
        const h = harness([])
        h.read.mockRejectedValueOnce(new Error("blocked"))
        expect(await h.covers.load([row("a")])).toEqual({})
    })

    const popup = () =>
        readFileSync(fileURLToPath(new URL("../../entrypoints/popup/App.svelte", import.meta.url)), "utf8")

    it("is what the popup uses, over the rendered rows, revoked on reload and unload", () => {
        const source = popup()
        expect(source).toContain("new PopupCovers(savedCoversFor)")
        expect(source).not.toContain("URL.createObjectURL")
        expect(source).not.toMatch(/covers\.(load|reload)\(next\.rows\)/)
        expect(source).toContain("covers.reload(")
        expect(source).toMatch(/addEventListener\("pagehide", revokeCovers\)/)
    })

    it("reads the cached covers before the rows they belong to render", () => {
        const source = popup()
        const assignments = source.match(/(?<!let )\boverview = (\w+)/g) ?? []
        expect(assignments).toEqual(["overview = next"])
        expect(source).toMatch(
            /coverSrcs = reload \? await covers\.reload\(rows\) : await covers\.load\(rows\)\s*overview = next/
        )
        expect(source).toMatch(/coverSrcs = await covers\.load\(overview\.rows\)\s*showAll = true/)
        expect(source.match(/showAll = true/g)).toHaveLength(1)
    })

    it("remembers a failed cover by its address, not by the title", () => {
        const source = popup()
        expect(source).toContain("const coverSrc = (m: LibraryManga) => coverAddress(m, coverSrcs, failedCovers)")
        expect(source).toContain("{#if cover}")
        expect(source).toContain("onerror={() => void coverFailed(m, cover)}")
        expect(source).toMatch(
            /async function coverFailed\(m: LibraryManga, cover: string\)[^{]*\{\s*failedCovers = new Set\(failedCovers\)\.add\(cover\)/
        )
        expect(source).not.toMatch(/failedCovers\)?\.(has|add)\(m\.id\)/)
    })
})
