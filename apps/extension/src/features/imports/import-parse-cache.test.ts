import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.stubGlobal("browser", fakeBrowser)

const { db } = await import("../../core/db/database")
const { importHandlers } = await import("./handlers")
const { getImportFormat } = await import("./index")

const ctx = { sender: {} as never }

function varint(n: number): number[] {
    let v = BigInt(n)
    const out: number[] = []
    do {
        let b = Number(v & 0x7fn)
        v >>= 7n
        if (v) b |= 0x80
        out.push(b)
    } while (v)
    return out
}
const tag = (f: number, w: number) => varint((f << 3) | w)
const lenDelim = (f: number, b: number[]) => [...tag(f, 2), ...varint(b.length), ...b]
const strF = (f: number, s: string) => lenDelim(f, [...new TextEncoder().encode(s)])
const varF = (f: number, n: number) => [...tag(f, 0), ...varint(n)]

function backupB64(...titles: string[]): string {
    const bytes = new Uint8Array(titles.flatMap(t => lenDelim(1, [...strF(3, t), ...varF(8, 1)])))
    let bin = ""
    for (const b of bytes) bin += String.fromCharCode(b)
    return btoa(bin)
}

const mihon = getImportFormat("mihon")!

async function run(dataB64: string, preview: boolean) {
    return (await importHandlers["import:reader"]!(
        { type: "import:reader", format: "mihon", dataB64, preview },
        ctx
    )) as {
        total: number
        counts: Record<string, number>
    }
}

beforeEach(async () => {
    fakeBrowser.reset()
    await db.manga.clear()
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe("import:reader parse cache", () => {
    it("parses once for a preview then a commit of the same file", async () => {
        const spy = vi.spyOn(mihon, "parse")
        const dataB64 = backupB64("Cache Title One", "Cache Title Two")
        const preview = await run(dataB64, true)
        const commit = await run(dataB64, false)
        expect(spy).toHaveBeenCalledTimes(1)
        expect(preview.counts).toEqual(commit.counts)
        expect(commit.total).toBe(2)
        expect(await db.manga.count()).toBe(2)
    })

    it("reuses the parse for a second preview of the same file", async () => {
        const spy = vi.spyOn(mihon, "parse")
        const dataB64 = backupB64("Repeat Preview Title")
        await run(dataB64, true)
        await run(dataB64, true)
        expect(spy).toHaveBeenCalledTimes(1)
    })

    it("parses again for a different file", async () => {
        const spy = vi.spyOn(mihon, "parse")
        await run(backupB64("First File Title"), true)
        const commit = await run(backupB64("Second File Title"), false)
        expect(spy).toHaveBeenCalledTimes(2)
        expect(commit.total).toBe(1)
        expect((await db.manga.toArray()).map(m => m.title)).toEqual(["Second File Title"])
    })

    it("parses again when the file changed by one byte", async () => {
        const spy = vi.spyOn(mihon, "parse")
        await run(backupB64("Changed Title A"), true)
        await run(backupB64("Changed Title B"), false)
        expect(spy).toHaveBeenCalledTimes(2)
        expect((await db.manga.toArray()).map(m => m.title)).toEqual(["Changed Title B"])
    })

    it("empties the cache after a commit", async () => {
        const spy = vi.spyOn(mihon, "parse")
        const dataB64 = backupB64("After Commit Title")
        await run(dataB64, true)
        await run(dataB64, false)
        await run(dataB64, true)
        expect(spy).toHaveBeenCalledTimes(2)
    })

    it("empties the cache even after a commit of a different file", async () => {
        const spy = vi.spyOn(mihon, "parse")
        const kept = backupB64("Previewed Not Committed")
        await run(kept, true)
        await run(backupB64("Committed Other File"), false)
        await run(kept, false)
        expect(spy).toHaveBeenCalledTimes(3)
    })

    it("keeps only a bounded number of previews", async () => {
        const spy = vi.spyOn(mihon, "parse")
        const files = ["Bounded One", "Bounded Two", "Bounded Three"].map(t => backupB64(t))
        for (const f of files) await run(f, true)
        await run(files[2]!, true)
        await run(files[1]!, true)
        expect(spy).toHaveBeenCalledTimes(3)
        await run(files[0]!, true)
        expect(spy).toHaveBeenCalledTimes(4)
    })

    it("does not keep a failed parse", async () => {
        const spy = vi.spyOn(mihon, "parse")
        const bin = atob(backupB64("Cut Off Title"))
        const cut = btoa(bin.slice(0, bin.length - 3))
        await expect(run(cut, true)).rejects.toThrow(/cut off/)
        await expect(run(cut, true)).rejects.toThrow(/cut off/)
        expect(spy).toHaveBeenCalledTimes(2)
    })
})
