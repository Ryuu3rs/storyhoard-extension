import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "./database"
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
    const read = vi.fn(async (ids: readonly string[]) => {
        const out = new Map<string, { blob: Blob }>()
        for (const id of ids) if (cached.includes(id)) out.set(id, { blob: new Blob([id]) })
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
    return { covers: new PopupCovers(read, mint, revoke), read, mint, revoke, live }
}

describe("popup covers", () => {
    it("reads and mints only for the rows it is given", async () => {
        const h = harness(["a", "b", "c"])
        const urls = await h.covers.load([row("a"), row("b")])
        expect(h.read).toHaveBeenCalledWith(["a", "b"])
        expect(Object.keys(urls)).toEqual(["a", "b"])
        expect(h.mint).toHaveBeenCalledTimes(2)
    })

    it("skips titles with a display cover and titles already read", async () => {
        const h = harness(["a", "b", "c"])
        await h.covers.load([row("a"), row("b", { displayCoverUrl: "https://cdn.example/b.jpg" })])
        const urls = await h.covers.load([row("a"), row("c")])
        expect(h.read.mock.calls).toEqual([[["a"]], [["c"]]])
        expect(Object.keys(urls).sort()).toEqual(["a", "c"])
        expect(h.mint).toHaveBeenCalledTimes(2)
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
        expect(h.read).toHaveBeenLastCalledWith(["a"])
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
            ids =>
                new Promise(resolve => {
                    release = () => resolve(new Map(ids.map(id => [id, { blob: new Blob([id]) }])))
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

    it("is what the popup uses, over the rendered rows, revoked on reload and unload", () => {
        const popup = readFileSync(fileURLToPath(new URL("../entrypoints/popup/App.svelte", import.meta.url)), "utf8")
        expect(popup).toContain("new PopupCovers(getCachedCovers)")
        expect(popup).not.toContain("URL.createObjectURL")
        expect(popup).not.toMatch(/covers\.(load|reload)\(library\)/)
        expect(popup).toContain("covers.reload(")
        expect(popup).toMatch(/addEventListener\("pagehide", revokeCovers\)/)
    })
})
