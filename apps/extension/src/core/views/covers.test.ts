import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.stubGlobal("browser", fakeBrowser)

const { db } = await import("../db/database")
const { getCachedCovers } = await import("../repositories/covers")
const { savedCoversFor } = await import("./covers")

async function text(blob: Blob): Promise<string> {
    return new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()))
}

describe("savedCoversFor", () => {
    beforeEach(async () => {
        await db.covers.clear()
        await db.covers.bulkPut([
            { mangaId: "plain", blob: new Blob(["plain"]), cachedAt: 111 },
            { mangaId: "fixed", blob: new Blob(["fixed"]), cachedAt: 222 }
        ])
    })

    it("returns the saved image and its cachedAt for each title without an account cover", async () => {
        const covers = await savedCoversFor([{ id: "plain" }, { id: "missing" }])

        expect([...covers.keys()]).toEqual(["plain"])
        expect(covers.get("plain")!.cachedAt).toBe(111)
        expect(await text(covers.get("plain")!.blob)).toBe("plain")
    })

    it("never looks up a title whose cover the account has fixed", async () => {
        const covers = await savedCoversFor([
            { id: "plain" },
            { id: "fixed", displayCoverUrl: "https://covers.example.invalid/fixed.jpg" }
        ])

        expect(covers.has("fixed")).toBe(false)
        expect(covers.has("plain")).toBe(true)
    })

    it("answers exactly what the repository read gives for the same titles", async () => {
        const titles = [{ id: "plain" }, { id: "fixed" }, { id: "missing" }]

        const fromView = await savedCoversFor(titles)
        const fromRepository = await getCachedCovers(titles.map(title => title.id))

        expect([...fromView.entries()].map(([id, row]) => [id, row.cachedAt])).toEqual(
            [...fromRepository.entries()].map(([id, row]) => [id, row.cachedAt])
        )
    })
})
