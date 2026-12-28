import { afterEach, describe, expect, it, vi } from "vitest"
import { openApp, titleRow, wait, type OpenApp } from "./test-support/mounted-app"
import { press } from "./test-support/mounted-page"
import type { TagChange } from "./core/tags"
import type { AppSettings } from "./settings"

// A page is always a little behind what is stored. So it sends only what the reader changed, never a list it shows,
// and an answer that comes late never puts something older back.

afterEach(() => void vi.useRealTimers())

const A = titleRow("a").id
const B = titleRow("b").id
const later = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const shown = (page: OpenApp) =>
    [...page.target.querySelectorAll(".detail-stack .tag-chip-label")].map(tag => tag.textContent)
const tagsOf = async (page: OpenApp, id = A) => (await page.stored(id))?.categories ?? []
async function addTag(page: OpenApp, tag: string) {
    await page.type(".detail-stack .tag-add input", tag)
    await page.click("Add", ".detail-stack .tag-add")
}
async function removeFirstTag(page: OpenApp) {
    press(page.target.querySelector<HTMLElement>(".detail-stack .tag-x")!)
    await wait(0)
}
// Written by the background itself, as a sync does while this page is open.
async function syncChangesTags(id: string, change: TagChange) {
    await (await import("./core/repositories/titles")).changeCategories(id, change)
}

describe("tags", () => {
    it("keeps a tag another device added since the page read the title", async () => {
        const page = await openApp({ rows: [titleRow("a", { categories: ["old"] })] })
        await page.openTitle(A)
        await syncChangesTags(A, { add: ["synced"] })
        await addTag(page, "mine")
        await wait(2_000)
        expect(await tagsOf(page)).toEqual(["old", "synced", "mine"])
        expect(shown(page)).toEqual(["old", "synced", "mine"])
    })

    it.each([9_000, 25_000])("stores and shows every tag added while each save takes %i ms", async ms => {
        const page = await openApp({ rows: [titleRow("a")] })
        await page.openTitle(A)
        page.answers["library:categories"] = async (_, real) => {
            await later(ms)
            return real()
        }
        for (const tag of ["first", "second", "third"]) await addTag(page, tag)
        await wait(100_000)
        expect(await tagsOf(page)).toEqual(["first", "second", "third"])
        expect(shown(page)).toEqual(["first", "second", "third"])
    })

    it("keeps a removed tag away when its save is slower than the next one", async () => {
        const page = await openApp({ rows: [titleRow("a", { categories: ["old", "keep"] })] })
        await page.openTitle(A)
        let nth = 0
        page.answers["library:categories"] = async (_, real) => {
            if (++nth === 1) await later(12_000)
            return real()
        }
        await removeFirstTag(page)
        await addTag(page, "new")
        await wait(60_000)
        expect(await tagsOf(page)).toEqual(["keep", "new"])
        expect(shown(page)).toEqual(["keep", "new"])
    })

    it("shows only the tag that was stored when the one before it is refused late", async () => {
        const page = await openApp({ rows: [titleRow("a")] })
        await page.openTitle(A)
        let nth = 0
        page.answers["library:categories"] = async (_, real) => {
            if (++nth > 1) return real()
            await later(12_000)
            return new Promise(() => undefined)
        }
        await addTag(page, "first")
        await addTag(page, "second")
        await wait(60_000)
        expect(await tagsOf(page)).toEqual(["second"])
        expect(shown(page)).toEqual(["second"])
    })

    it("keeps a tag that is still being saved when many titles get a tag at once", async () => {
        const page = await openApp({ rows: [titleRow("a"), titleRow("b")] })
        const { libraryPage } = await import("./ui/stores/library-page.svelte")
        await page.openTitle(A)
        let nth = 0
        page.answers["library:categories"] = async (_, real) => {
            if (++nth === 1) await later(2_000)
            return real()
        }
        await addTag(page, "first")
        press(page.target.querySelector<HTMLElement>(`[aria-label="Close"]`)!)
        libraryPage.selectMode = true
        libraryPage.selectedIds = new Set([A, B])
        await wait(100)
        await page.type(".lib-ctx-tags", "bulk")
        await page.click("Add tags")
        await wait(10_000)
        expect(await tagsOf(page, B)).toEqual(["bulk"])
        expect((await tagsOf(page)).sort()).toEqual(["bulk", "first"])
    })

    it("leaves the box to the next tag while the one before it is saved", async () => {
        const page = await openApp({ rows: [titleRow("a")] })
        await page.openTitle(A)
        page.answers["library:categories"] = async (_, real) => {
            await later(600)
            return real()
        }
        const box = () => page.target.querySelector<HTMLInputElement>(".detail-stack .tag-add input")!
        await addTag(page, "first")
        expect(box().value).toBe("")
        await page.type(".detail-stack .tag-add input", "seco")
        await wait(3_000)
        expect(box().value).toBe("seco")
        expect(await tagsOf(page)).toEqual(["first"])
    })

    it("renames a tag in its place, and only on the titles that still have it", async () => {
        const page = await openApp({
            rows: [
                titleRow("a", { categories: ["one", "typo", "two"] }),
                titleRow("b", { categories: ["typo"], updatedAt: 2 })
            ]
        })
        press(page.target.querySelector<HTMLElement>('[aria-label="Library tools"]')!)
        await wait(0)
        await page.click("Manage tags")
        await syncChangesTags(B, { remove: ["typo"] })
        await page.type('[aria-label="Rename typo"]', "fixed", "change")
        await wait(2_000)
        expect(await tagsOf(page)).toEqual(["one", "fixed", "two"])
        expect(await tagsOf(page, B)).toEqual([])
    })
})

describe("two status buttons, one right after the other", () => {
    const STORED = {
        Reading: {},
        "On Hold": { onHold: true },
        Dropped: { readingStatus: "dropped" },
        Planning: { readingStatus: "planning" }
    }
    const BUTTONS = Object.keys(STORED) as (keyof typeof STORED)[]
    const PAIRS = BUTTONS.flatMap(first => BUTTONS.filter(next => next !== first).map(next => [first, next] as const))

    it.each(PAIRS)("%s and then %s leaves the title in the second", async (first, next) => {
        for (const ms of [50, 400]) {
            const page = await openApp({ rows: [titleRow("a")] })
            await page.openTitle(A)
            for (const type of ["library:status", "library:hold"])
                page.answers[type] = async (_, real) => {
                    await later(ms)
                    return real()
                }
            await page.click(first, ".detail-status")
            await wait(ms / 2)
            await page.click(next, ".detail-status")
            await wait(5_000)
            const { onHold, readingStatus } = (await page.stored(A))!
            expect({ ...(onHold && { onHold }), ...(readingStatus && { readingStatus }) }).toEqual(STORED[next])
            expect(page.button(next, ".detail-status").getAttribute("aria-pressed")).toBe("true")
        }
    })

    it("does not wait for good for a first one that is never answered", async () => {
        const page = await openApp({ rows: [titleRow("a")] })
        await page.openTitle(A)
        page.answers["library:hold"] = async () => {
            delete page.answers["library:hold"]
            return new Promise(() => undefined)
        }
        await page.click("Dropped", ".detail-status")
        await page.click("On Hold", ".detail-status")
        await wait(15_000)
        expect((await page.stored(A))?.onHold).toBe(true)
    })
})

describe("an answer that comes late", () => {
    // Stored at once and answered `ms` later; the other device's change comes in between. With `fullRead`, a read of
    // the whole library was already on its way.
    async function around(
        type: "library:categories" | "library:rate",
        ms: number,
        fullRead: boolean,
        act: (page: OpenApp) => Promise<void>,
        sync: () => Promise<void>
    ) {
        const page = await openApp({ rows: [titleRow("a"), titleRow("b")] })
        await page.openTitle(A)
        page.answers["library:list"] = async (_, real) => {
            const read = await real()
            await later(1_000)
            return read
        }
        page.answers[type] = async (_, real) => {
            const saved = await real()
            await later(ms)
            return saved
        }
        if (fullRead) {
            const { changeBus } = await import("./core/events")
            changeBus.emit({ table: "manga" })
        }
        await wait(300)
        await act(page)
        await wait(50)
        await sync()
        await wait(10_000)
        return page
    }

    it.each([
        [80, true],
        [250, true],
        [400, true],
        [600, true],
        [400, false],
        [600, false],
        [3_000, false]
    ])("%i ms after the save leaves another device's newer tag in place (full read: %s)", async (ms, fullRead) => {
        const page = await around(
            "library:categories",
            ms,
            fullRead,
            page => addTag(page, "mine"),
            () => syncChangesTags(A, { add: ["synced"] })
        )
        expect(shown(page)).toEqual(["mine", "synced"])
        await addTag(page, "third")
        await wait(5_000)
        expect(await tagsOf(page)).toEqual(["mine", "synced", "third"])
    })

    it.each([
        [400, true],
        [600, false],
        [3_000, false]
    ])("%i ms after the save leaves another device's newer rating in place (full read: %s)", async (ms, fullRead) => {
        const page = await around(
            "library:rate",
            ms,
            fullRead,
            async page => {
                press(page.target.querySelector<HTMLElement>('[aria-label="5 star"]')!)
                await wait(0)
            },
            async () => (await import("./core/repositories/titles")).setRating(A, 2)
        )
        expect((await page.stored(A))?.rating).toBe(2)
        const { libraryStore } = await import("./ui/stores/library.svelte")
        expect(libraryStore.rows.find(row => row.id === A)?.rating).toBe(2)
    })

    it("does not make the page read again when a change notice already did", async () => {
        const page = await openApp({ rows: [titleRow("a")] })
        await page.openTitle(A)
        page.sent.length = 0
        await addTag(page, "mine")
        await wait(5_000)
        expect(page.sent.filter(({ type }) => type === "library:rows" || type === "library:list")).toHaveLength(1)
    })
})

const SITES = ["one.example", "two.example", "three.example"]

describe("search switches", () => {
    async function openSources() {
        const page = await openApp({
            section: "Sources",
            answers: {
                "sources:list": async () => ({
                    ok: true,
                    data: SITES.map((site, i) => ({
                        ...{ id: site, label: site, position: i + 1, official: false, domains: [site] },
                        ...{ capabilities: [], canSearch: true }
                    }))
                })
            }
        })
        await (await import("./ui/stores/sources.svelte")).sources.loadList()
        await wait(500)
        const switchFor = (site: string) => page.target.querySelector<HTMLElement>(`[aria-label="Search ${site}"]`)!
        return {
            ...page,
            async flip(site: string) {
                press(switchFor(site))
                await wait(0)
            },
            off: () => SITES.filter(site => switchFor(site).getAttribute("aria-checked") === "false"),
            stored: async () => (await (await import("./settings")).getSettings()).searchDisabledSourceIds
        }
    }

    it("keeps what another tab switched off while this page still shows it on", async () => {
        const page = await openSources()
        const { settingsStore } = await import("./ui/stores/settings.svelte")
        const shownBefore = settingsStore.value!
        const { updateSettings } = await import("./settings")
        await updateSettings({ searchDisabledSourceIds: ["one.example"] })
        // The notice of it has not come yet.
        settingsStore.set(shownBefore)
        await page.flip("two.example")
        await wait(1_000)
        expect(await page.stored()).toEqual(["one.example", "two.example"])
        expect(page.off()).toEqual(["one.example", "two.example"])
    })

    it.each([9_000, 12_000])("keeps both when the first save takes %i ms and the page reads again", async ms => {
        const page = await openSources()
        let nth = 0
        const slow = async (_: unknown, real: () => Promise<unknown>) => {
            if (++nth === 1) await later(ms)
            return real()
        }
        page.answers["settings:update"] = slow
        page.answers["settings:search"] = slow
        await page.flip("one.example")
        await wait(1_000)
        const { changeBus } = await import("./core/events")
        changeBus.emit({ table: "manga" })
        await wait(60_000)
        expect(page.off()).toEqual(["one.example"])
        await page.flip("two.example")
        await wait(5_000)
        expect(await page.stored()).toEqual(["one.example", "two.example"])
        expect(page.off()).toEqual(["one.example", "two.example"])
    })

    it("turns a site back on alone, and all of them on and off", async () => {
        const page = await openSources()
        await page.click("Turn all off")
        await wait(500)
        expect(await page.stored()).toEqual(SITES)
        await page.flip("two.example")
        await wait(500)
        expect(await page.stored()).toEqual(["one.example", "three.example"])
        await page.click("Turn all on")
        await wait(500)
        expect(await page.stored()).toEqual([])
        expect(page.off()).toEqual([])
    })
})

describe("what a page may send", () => {
    // Lists a reader changes one entry of. Sent whole, the copy on the page replaces what is stored.
    const LISTS: readonly (keyof AppSettings | "categories")[] = ["categories", "searchDisabledSourceIds"]

    it("sends no whole list for one tag or one switch", async () => {
        const page = await openApp({ rows: [titleRow("a", { categories: ["old"] })] })
        await page.openTitle(A)
        await addTag(page, "mine")
        await removeFirstTag(page)
        await (await import("./ui/stores/settings.svelte")).settingsStore.switchSearch(["one.example"], false)
        await wait(500)
        const changes = page.sent.filter(({ type }) => /^(library:categories|settings:(update|search))$/.test(type))
        expect(changes).toEqual([
            { type: "library:categories", mangaId: A, add: ["mine"] },
            { type: "library:categories", mangaId: A, remove: ["old"] },
            { type: "settings:search", ids: ["one.example"], on: false }
        ])
        for (const sent of changes) for (const list of LISTS) expect(sent).not.toHaveProperty(list)
    })

    it("still takes the whole list an older page sends", async () => {
        const page = await openApp({ rows: [titleRow("a", { categories: ["old"] })] })
        const { sendRuntimeMessage } = await import("./runtime")
        await sendRuntimeMessage({ type: "library:categories", mangaId: A, categories: ["one", "two"] })
        expect(await tagsOf(page)).toEqual(["one", "two"])
        await sendRuntimeMessage({ type: "library:categories", mangaId: A, categories: [] })
        expect((await page.stored(A))!.categories).toBeUndefined()
        await sendRuntimeMessage({ type: "settings:update", settings: { searchDisabledSourceIds: ["one.example"] } })
        expect((await (await import("./settings")).getSettings()).searchDisabledSourceIds).toEqual(["one.example"])
    })
})
