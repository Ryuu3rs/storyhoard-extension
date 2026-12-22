import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"

vi.stubGlobal("browser", fakeBrowser)

const PAGE = "https://reader.example/manga/demo-title/chapter-2"

// A worker of its own: everything held in memory is gone, storage.session is not.
async function freshWorker() {
    await new Promise(resolve => setTimeout(resolve, 0))
    vi.resetModules()
    return await import("./unrecorded-visits")
}

beforeEach(() => fakeBrowser.reset())

describe("visits nothing has recorded yet", () => {
    it("are kept once, by the first that asks", async () => {
        const { keepVisit, noteUnrecordedVisit } = await freshWorker()
        await noteUnrecordedVisit(1, PAGE)
        expect(await Promise.all([keepVisit(1, PAGE), keepVisit(1, PAGE)])).toEqual([true, false])
    })

    it("are still known, kept or not, after the worker was stopped", async () => {
        const first = await freshWorker()
        await first.noteUnrecordedVisit(1, PAGE)
        await first.noteUnrecordedVisit(2, PAGE)
        await first.keepVisit(2, PAGE)
        const second = await freshWorker()
        expect(await second.keepVisit(1, PAGE)).toBe(true)
        expect(await second.keepVisit(2, PAGE)).toBe(false)
    })

    it("stay kept when the page only rewrites its fragment, and start again on another page", async () => {
        const { keepVisit, noteUnrecordedVisit } = await freshWorker()
        await noteUnrecordedVisit(1, PAGE)
        await keepVisit(1, PAGE)
        await noteUnrecordedVisit(1, `${PAGE}#p4`)
        expect(await keepVisit(1, `${PAGE}#p4`)).toBe(false)
        const next = PAGE.replace("chapter-2", "chapter-3")
        await noteUnrecordedVisit(1, next)
        expect(await keepVisit(1, PAGE)).toBe(false)
        expect(await keepVisit(1, next)).toBe(true)
    })

    it("are forgotten with their tab", async () => {
        const { forgetVisit, keepVisit, noteUnrecordedVisit } = await freshWorker()
        await noteUnrecordedVisit(1, PAGE)
        await forgetVisit(1)
        expect(await keepVisit(1, PAGE)).toBe(false)
    })

    it("work without session storage, and past a damaged record", async () => {
        await fakeBrowser.storage.session.set({ unrecordedVisits: "not a list" })
        const { keepVisit, noteUnrecordedVisit } = await freshWorker()
        await noteUnrecordedVisit(1, PAGE)
        expect(await keepVisit(1, PAGE)).toBe(true)
    })
})
