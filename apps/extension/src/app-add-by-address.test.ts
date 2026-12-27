import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { access, openApp, titleRow, wait } from "./test-support/mounted-app"
import { press } from "./test-support/mounted-page"

// Loading the whole page is no part of a test's time.
beforeAll(async () => void (await openApp()), 600_000)
afterEach(() => void vi.useRealTimers())

const SERIES = "https://reader.example/manga/lantern-keeper"
const says = (data: unknown) => async () => ({ ok: true, data })
const UNREAD = { supported: false, seriesPage: true }

async function add(typed: string, tracked: unknown, series?: unknown) {
    const page = await openApp({
        rows: [titleRow("a")],
        answers: {
            "source:host-origins": says(["https://reader.example/*"]),
            "chapter:track": says(tracked),
            "library:add-series": says(series)
        }
    })
    access.allow = true
    press(page.target.querySelector<HTMLElement>('button[aria-label="Library tools"]')!)
    await wait(0)
    await page.click("Add title by URL")
    await wait(100)
    await page.type(".lib-panel .url-form input", typed)
    page.target.querySelector(".lib-panel .url-form")!.dispatchEvent(new Event("submit"))
    await wait(500)
    const asked = page.sent.filter(({ type }) => type === "chapter:track" || type === "library:add-series")
    return { notice: page.target.querySelector(".lib-panel p.notice")?.textContent, asked: asked.map(r => r.type) }
}

it.each([
    [true, "Added “Lantern Keeper” to your library. No chapter is marked read."],
    [false, "Already in your library as “Lantern Keeper”. Nothing was changed."]
])(
    "the address of a series page adds the title unread, or names the one that is there (new: %s)",
    async (added, notice) => {
        const answer = { supported: true, added, mangaId: "m", title: "Lantern Keeper" }
        expect(await add(SERIES, UNREAD, answer)).toEqual({ notice, asked: ["chapter:track", "library:add-series"] })
    }
)

it("the series page of an added site on its www twin is added too", async () => {
    const answer = { supported: true, added: true, mangaId: "m", title: "Lantern Keeper" }
    const { notice, asked } = await add(SERIES.replace("//", "//www."), UNREAD, answer)
    expect(notice).toContain("Added “Lantern Keeper” to your library.")
    expect(asked).toEqual(["chapter:track", "library:add-series"])
})

it("the address of a chapter is added as before", async () => {
    expect(await add(`${SERIES}/chapter-3`, { supported: true, tracked: true, created: true })).toEqual({
        notice: "Added to your library. This chapter is marked read.",
        asked: ["chapter:track"]
    })
})

it("a series page of a site that was not added is not asked for", async () => {
    const { notice, asked } = await add("https://unknown.example/manga/a", { supported: false })
    expect(notice).toContain("StoryHoard does not know this site yet.")
    expect(asked).toEqual(["chapter:track"])
})

it("an address that is neither says that both kinds work", async () => {
    const { notice } = await add("https://reader.example/about", { supported: false })
    expect(notice).toContain("doesn't recognise this link as a series page or a chapter")
})
