import { fakeBrowser } from "wxt/testing"
import { flushSync } from "svelte"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.stubGlobal("browser", fakeBrowser)

async function freshNav() {
    vi.resetModules()
    const startPage = await import("../../start-page")
    const store = await import("./nav.svelte")
    return { ...store, startPage }
}

beforeEach(async () => {
    await fakeBrowser.storage.local.clear()
})

describe("nav store", () => {
    it("lists the sections in sidebar order", async () => {
        const { sections } = await freshNav()
        expect(sections).toEqual(["Discover", "Library", "Activity", "Stats", "Sources", "Data", "Settings"])
    })

    it("opens on the start section primed after the store loaded", async () => {
        const { nav, startPage } = await freshNav()
        expect(nav.section).toBe("Discover")
        await fakeBrowser.storage.local.set({ settings: { startPage: "library" } })
        await startPage.primeStartSection()
        expect(nav.section).toBe("Library")
    })

    it("keeps the section it was moved to", async () => {
        const { nav, startPage } = await freshNav()
        nav.section = "Stats"
        await fakeBrowser.storage.local.set({ settings: { startPage: "library" } })
        await startPage.primeStartSection()
        expect(nav.section).toBe("Stats")
    })

    it("reruns what reads the section when it moves", async () => {
        const { nav } = await freshNav()
        const seen: string[] = []
        const stop = $effect.root(() => {
            $effect(() => {
                seen.push(nav.section)
            })
        })
        flushSync()
        nav.section = "Data"
        flushSync()
        nav.section = "Data"
        flushSync()
        nav.section = "Settings"
        flushSync()
        stop()
        expect(seen).toEqual(["Discover", "Data", "Settings"])
    })

    it("opens a title through the page that shows titles, and the newest page wins", async () => {
        const { nav } = await freshNav()
        expect(() => nav.openTitle("a")).not.toThrow()

        const first = vi.fn()
        const second = vi.fn()
        const stopFirst = nav.handleOpenTitle(first)
        nav.openTitle("a")
        const stopSecond = nav.handleOpenTitle(second)
        nav.openTitle("b")
        stopFirst()
        nav.openTitle("c")
        stopSecond()
        nav.openTitle("d")

        expect(first.mock.calls).toEqual([["a"]])
        expect(second.mock.calls).toEqual([["b"], ["c"]])
    })
})
