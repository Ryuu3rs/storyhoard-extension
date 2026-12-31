import { afterEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "./core/db/database"
import type { Suggestion } from "./features/discover/suggestions"
import { openApp, titleRow, wait } from "./test-support/mounted-app"
import { press } from "./test-support/mounted-page"

// The Discover page with the background behind it. AniList and weeb.ltd answer nothing unless a test says so.
afterEach(() => void vi.useRealTimers())

const pick = (n: number, more: Partial<Suggestion> = {}): Suggestion => ({
    anilistId: 100 + n,
    title: `Pick ${n}`,
    genres: ["Drama"],
    frequency: 1,
    overlapScore: 0,
    community: false,
    score: 20 - n,
    reasons: ["Title a"],
    searchTitles: [],
    ...more
})
const picks = (count: number) => Array.from({ length: count }, (_, n) => pick(n))
const matched = ["a", "b", "c", "d", "e", "f"].map((name, at) => titleRow(name, { anilistId: at + 1 }))
const rails = {
    rails: [
        {
            rail: "trending",
            label: "Trending",
            note: null,
            genre: null,
            items: [
                {
                    anilistId: 500,
                    workId: null,
                    title: "From the site",
                    altTitles: [],
                    cover: null,
                    mediaType: null,
                    genres: [],
                    metric: "1K follows"
                }
            ]
        }
    ],
    source: "discover",
    fetchedAt: 1
}
const SPOT = { detail: 1, clientX: 300, clientY: 200 }
const KEYBOARD = { detail: 0, clientX: 0, clientY: 0 }

type Setup = { rows?: LibraryManga[]; list?: Suggestion[]; layout?: string; answers?: object }
async function discover({ rows = matched, list = picks(12), layout = "mixer", answers = {} }: Setup = {}) {
    let kept = list.length === 0
    const page = await openApp({
        section: "Discover",
        rows,
        settings: { discoverLayout: layout },
        answers: {
            "suggestions:get": async (_request, real) => {
                if (!kept)
                    await browser.storage.local.set({ suggestions: { suggestions: list, updatedAt: Date.now() } })
                kept = true
                return real()
            },
            ...answers
        }
    })
    await wait(500)
    const names = async (key: string) =>
        (((await browser.storage.local.get(key))[key] ?? []) as { title: string }[]).map(({ title }) => title)
    return {
        ...page,
        cards: () => [...page.target.querySelectorAll(".pick-layout .pick-title")].map(card => card.textContent),
        answer: (kind: "read" | "hide", at = 0, event: object = SPOT) =>
            press(
                page.target.querySelectorAll<HTMLElement>(`.pick-layout [data-answer="${kind}"]`)[at]!,
                "click",
                event
            ),
        hidden: () => names("hiddenSuggestions"),
        added: async () =>
            (await page.db.manga.toArray()).filter(row => row.id.startsWith("anilist")).map(row => row.title),
        toast: () => page.target.querySelector(".sug-toast")?.textContent ?? ""
    }
}

describe("answers one after another", () => {
    it.each(["read", "hide"] as const)("a second click on the same spot answers nothing (%s)", async kind => {
        const page = await discover()
        page.answer(kind)
        await wait(200)
        expect(page.cards()[0]).toBe("Pick 1")
        page.answer(kind, 0, { ...SPOT, detail: 2, clientX: 304 })
        await wait(1_000)
        expect([...(await page.added()), ...(await page.hidden())]).toEqual(["Pick 0"])
        page.answer(kind)
        await wait(200)
        expect(page.cards()[0]).toBe("Pick 2")
    })

    it("a click on the same spot counts again after a moment", async () => {
        const page = await discover()
        page.answer("hide")
        await wait(400)
        page.answer("hide")
        await wait(400)
        expect(await page.hidden()).toEqual(["Pick 0", "Pick 1"])
    })

    it.each(["mixer", "spotlight"])("a click right after one that failed is not lost (%s)", async layout => {
        let up = false
        const page = await discover({
            layout,
            answers: {
                "suggestions:hide": async (_request: unknown, real: () => Promise<unknown>) =>
                    up ? real() : { ok: false, error: "down" }
            }
        })
        const press = () =>
            layout === "mixer" ? page.answer("hide") : void page.click("Not interested", ".pick-layout")
        press()
        await wait(50)
        expect(page.toast()).not.toBe("")
        up = true
        press()
        await wait(200)
        expect(await page.hidden()).toHaveLength(1)
    })

    it("quick clicks on other cards all count", async () => {
        const page = await discover()
        page.answer("hide")
        await wait(50)
        page.answer("hide", 2, { ...SPOT, clientX: 700 })
        await wait(50)
        page.answer("hide", 4, { ...SPOT, clientY: 600 })
        await wait(500)
        expect(await page.hidden()).toEqual(["Pick 0", "Pick 3", "Pick 6"])
    })

    it("the keyboard never waits, but Enter held down does not go on", async () => {
        const page = await discover()
        page.answer("hide", 0, KEYBOARD)
        await wait(50)
        page.answer("hide", 0, KEYBOARD)
        await wait(500)
        expect(await page.hidden()).toEqual(["Pick 0", "Pick 1"])
        const button = page.target.querySelector<HTMLElement>('[data-answer="hide"]')!
        const stopped = (key: string, repeat: boolean) => {
            const preventDefault = vi.fn()
            press(button, "keydown", { key, repeat, preventDefault })
            return preventDefault.mock.calls.length > 0
        }
        expect([stopped("Enter", true), stopped("Enter", false), stopped("Tab", true)]).toEqual([true, false, false])
    })

    it("takes away only the answered card, not another work with the same short other name", async () => {
        const page = await discover({
            list: [
                pick(0, { title: "Silver Lake", searchTitles: ["Silver Lake", "SL"] }),
                pick(1),
                pick(2, { title: "Salt Lighthouse", searchTitles: ["Salt Lighthouse", "SL"] })
            ]
        })
        page.answer("read")
        await wait(2_000)
        expect(await page.added()).toEqual(["Silver Lake"])
        expect(page.cards()).toEqual(["Pick 1", "Salt Lighthouse"])
    })

    it("sends away a title with a very long other name", async () => {
        const page = await discover({ list: [pick(0, { searchTitles: ["x".repeat(301), "Short"] }), pick(1)] })
        page.answer("hide")
        await wait(300)
        expect(await page.hidden()).toEqual(["Pick 0"])
    })
})

describe("Undo", () => {
    it.each([
        ["one of the picks", "Pick 0"],
        ["a title of weeb.ltd", "From the site"]
    ])("brings back %s after a look at another page", async (_name, title) => {
        let withoutSite = false
        const page = await discover({
            answers: {
                "discover:weeb": async () => ({ ok: true, data: withoutSite ? { ...rails, rails: [] } : rails }),
                "suggestions:unhide": async (_request: unknown, real: () => Promise<unknown>) => {
                    withoutSite = false
                    return real()
                }
            }
        })
        page.answer("hide", page.cards().indexOf(title))
        await wait(200)
        withoutSite = title === "From the site"
        await page.goTo("Library")
        await page.goTo("Discover")
        expect(page.cards()).not.toContain(title)
        await page.click("Undo")
        await wait(1_000)
        expect(page.cards()).toContain(title)
    })

    it("loads nothing again on the page the title was answered on", async () => {
        const page = await discover()
        page.answer("hide")
        await wait(200)
        const before = page.sent.length
        await page.click("Undo")
        await wait(1_000)
        expect(page.cards()).toHaveLength(12)
        expect(page.sent.slice(before).map(({ type }) => type)).toEqual(["suggestions:unhide"])
    })
})

describe("Refresh", () => {
    const answered = () => {
        vi.stubGlobal("fetch", async (input: unknown) =>
            String(input).includes("graphql")
                ? Response.json({ data: { Media: { recommendations: { nodes: [] } }, Page: { media: [] } } })
                : Response.json({ rail: new URL(String(input)).searchParams.get("rail"), items: [] })
        )
    }
    const refused = () => vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))
    afterEach(refused)

    it("says so when AniList and weeb.ltd do not answer, and keeps the picks", async () => {
        const page = await discover()
        await page.click("Refresh")
        for (let left = 90; left > 0 && !page.toast(); left--) await wait(1_000)
        expect(page.toast()).toContain("Couldn't refresh right now.")
        expect(page.cards()).toHaveLength(12)
    })

    it("shows the picks worked out after an answer when AniList then refuses", async () => {
        let stored = picks(3)
        const page = await discover({
            answers: {
                "suggestions:get": async (request: { force?: boolean }) => {
                    if (!request.force) return { ok: true, data: stored }
                    const first = stored.length === 3
                    stored = [pick(7), pick(8)]
                    return first ? { ok: true, data: stored } : { ok: false, error: "AniList API 429" }
                },
                "discover:weeb": async () => ({ ok: true, data: { ...rails, rails: [] } })
            }
        })
        page.answer("hide")
        await wait(5_000)
        expect(page.cards()).toEqual(["Pick 1", "Pick 2"])
        await page.click("Refresh")
        await wait(500)
        expect(page.cards()).toEqual(["Pick 7", "Pick 8"])
        expect(page.toast()).toContain("Couldn't refresh right now.")
    })

    it("says so when only weeb.ltd does not answer", async () => {
        const page = await discover({
            answers: {
                "suggestions:get": async () => ({ ok: true, data: picks(3) }),
                "discover:weeb": async (request: { force?: boolean }) => ({
                    ok: true,
                    data: request.force ? { ...rails, failed: true } : rails
                })
            }
        })
        await page.click("Refresh")
        await wait(500)
        expect(page.toast()).toContain("Some lists could not be refreshed.")
        expect(page.toast()).not.toContain("last picks")
    })

    it.each(["suggestions:get", "discover:weeb"])("the button stays off until %s has ended too", async slow => {
        let end = () => {}
        const waits = new Promise<void>(resolve => (end = resolve))
        const data = { "suggestions:get": picks(3), "discover:weeb": rails }
        const answer = (type: keyof typeof data) => async (request: { force?: boolean }) => {
            if (request.force && type === slow) await waits
            return { ok: true, data: data[type] }
        }
        const page = await discover({
            answers: { "suggestions:get": answer("suggestions:get"), "discover:weeb": answer("discover:weeb") }
        })
        await page.click("Refresh")
        await wait(500)
        expect((page.button("Refreshing…") as HTMLButtonElement).disabled).toBe(true)
        end()
        await wait(100)
        expect((page.button("Refresh") as HTMLButtonElement).disabled).toBe(false)
    })

    it("says nothing when both answer, or when no new answer was needed", async () => {
        answered()
        const page = await discover()
        for (let round = 0; round < 2; round++) {
            await page.click("Refresh")
            for (let second = 0; second < 40; second++) {
                await wait(1_000)
                expect(page.toast()).toBe("")
            }
            expect(page.button("Refresh").textContent).toBe("Refresh")
        }
    })
})

describe("after every pick is answered", () => {
    const answerAll = async (page: Awaited<ReturnType<typeof discover>>) => {
        while (page.cards().length > 0) {
            page.answer("hide", 0, KEYBOARD)
            await wait(200)
        }
    }

    it("the next visit still has the layouts and Refresh, and gives no wrong reason", async () => {
        const page = await discover({ list: picks(3) })
        await answerAll(page)
        await page.goTo("Library")
        await page.goTo("Discover")
        expect(page.text()).toContain("No new picks right now. Refresh looks for more.")
        expect(page.text()).not.toContain("matched on AniList")
        expect(page.target.querySelectorAll(".layout-switch button")).toHaveLength(4)
        expect(page.button("Refresh")).toBeTruthy()
    })

    it("titles of weeb.ltd still show in the layouts", async () => {
        const page = await discover({
            list: picks(2),
            answers: { "discover:weeb": async () => ({ ok: true, data: rails }) }
        })
        page.answer("hide", page.cards().indexOf("Pick 0"), KEYBOARD)
        await wait(200)
        page.answer("hide", page.cards().indexOf("Pick 1"), KEYBOARD)
        await wait(200)
        await page.goTo("Library")
        await page.goTo("Discover")
        expect(page.cards()).toEqual(["From the site"])
    })

    it("a library that is not matched on AniList yet is still told so", async () => {
        vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))
        const page = await discover({ rows: matched.map(({ anilistId: _id, ...row }) => row), list: [] })
        expect(page.text()).toContain("once they are matched on AniList")
        expect(page.target.querySelector(".layout-switch")).toBeNull()
    })
})

describe("From your shelf", () => {
    it.each<[string, Partial<LibraryManga>, string]>([
        ["only planned", { readingStatus: "planning" }, "In your library"],
        ["read", { lastReadChapterNumber: 3, lastReadAt: 5 }, "You read"],
        ["rated", { rating: 4 }, "You rated it 4 of 5"]
    ])("says what is true of a title that is %s", async (_name, more, label) => {
        const page = await discover({ rows: matched.map(row => ({ ...row, ...more })), layout: "shelf" })
        expect(page.target.querySelector(".shelf-seed p")?.textContent).toBe(label)
    })
})
