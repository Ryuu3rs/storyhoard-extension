import "fake-indexeddb/auto"
import { draftProfileFromChapterPage, parseProfile, type SiteProfile } from "@amr/source-engine"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const fetchChapterHtmlViaTabMock = vi.fn()
vi.mock("./tab-fetch", () => ({
    fetchChapterHtmlViaTab: (...args: unknown[]) => fetchChapterHtmlViaTabMock(...args)
}))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("../../settings", () => ({ getSettings: async () => ({ language: "en" }) }))
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn() }))

const { probeListTier } = await import("./add-source-handlers")

const SERIES_URL = "https://reader.example/manga/demo-title"

const SHELL = `<html><head><meta property="og:title" content="Demo Title - Example Reader"></head><body><div id="app"></div><script src="/app.js"></script></body></html>`
const RENDERED = `<html><head><meta property="og:title" content="Demo Title - Example Reader"></head><body><ul class="chapters">
<li><a href="/manga/demo-title/chapter-3">Chapter 3</a></li>
<li><a href="/manga/demo-title/chapter-2">Chapter 2</a></li>
<li><a href="/manga/demo-title/chapter-1">Chapter 1</a></li>
</ul></body></html>`

function draftedProfile(): SiteProfile {
    const draft = draftProfileFromChapterPage({
        url: `${SERIES_URL}/chapter-2`,
        ogTitle: "Demo Title Chapter 2 | Example Reader",
        ogSiteName: "Example Reader",
        links: [
            { href: "/manga/demo-title/chapter-1", text: "Prev" },
            { href: "/manga/demo-title/chapter-3", text: "Next" }
        ],
        images: []
    })
    const parsed = parseProfile(draft?.profile)
    if (!parsed.ok) throw new Error("fixture profile must parse")
    return parsed.profile
}

// A minimal fetch response: status, the final url (the bounded client verifies it) and the body.
function stubFetch(handler: (url: string) => { status?: number; body: string }): void {
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            const { status = 200, body } = handler(url)
            return { ok: status >= 200 && status < 300, status, url, text: async () => body }
        })
    )
}

beforeEach(() => {
    fetchChapterHtmlViaTabMock.mockReset()
})

afterEach(() => {
    vi.unstubAllGlobals()
})

describe("probeListTier against a script-built chapter list", () => {
    it("reads a server-rendered list with the plain fetch", async () => {
        stubFetch(() => ({ body: RENDERED }))

        const decision = await probeListTier(draftedProfile(), SERIES_URL)

        expect(decision).toMatchObject({ ok: true, tier: "fetch" })
        expect(fetchChapterHtmlViaTabMock).not.toHaveBeenCalled()
    })

    it("resolves a single-page app (empty shell on fetch, chapters once rendered) to the tab tier, probing green", async () => {
        stubFetch(() => ({ body: SHELL }))
        fetchChapterHtmlViaTabMock.mockResolvedValue(RENDERED)

        const decision = await probeListTier(draftedProfile(), SERIES_URL)

        expect(decision).toMatchObject({ ok: true, tier: "tab" })
        if (!decision.ok) throw new Error("expected a decision")
        expect(decision.report.ok).toBe(true)
        expect(decision.report.stages.find(stage => stage.stage === "chapters")).toMatchObject({
            ok: true,
            detail: "3 chapter(s)"
        })
        expect(fetchChapterHtmlViaTabMock).toHaveBeenCalledWith(SERIES_URL, expect.any(Array))
    })

    const inFiles = (html: string) => html.replace(/(chapter-\d)"/g, '$1.html"')
    const ONE_LEFT_OVER = `${SHELL}<a href="/manga/demo-title/chapter-1.html">First</a>`

    it("reads the rendered list where the plain page links only one chapter, in a page file", async () => {
        stubFetch(() => ({ body: ONE_LEFT_OVER }))
        fetchChapterHtmlViaTabMock.mockResolvedValue(RENDERED)

        const decision = await probeListTier(draftedProfile(), SERIES_URL)

        expect(decision).toMatchObject({ ok: true, tier: "tab" })
        expect(decision.report!.chapters!.map(chapter => chapter.sortKey)).toEqual([3, 2, 1])
    })

    it.each([
        ["lists the same", async () => inFiles(RENDERED)],
        [
            "lists more in page files too",
            async () => inFiles(RENDERED).replaceAll("</ul>", '<a href="/manga/demo-title/chapter-4.html">4</a></ul>')
        ],
        ["lists fewer", async () => RENDERED.replace(/<li>.*chapter-[12].*<\/li>/g, "")],
        ["does not load", async () => Promise.reject(new Error("Tab load timed out"))]
    ])("keeps the plain fetch for a list in page files when the rendered page %s", async (_what, rendered) => {
        stubFetch(() => ({ body: inFiles(RENDERED) }))
        fetchChapterHtmlViaTabMock.mockImplementation(rendered)

        const decision = await probeListTier(draftedProfile(), SERIES_URL)

        expect(decision).toMatchObject({ ok: true, tier: "fetch" })
        expect(decision.report!.chapters).toHaveLength(3)
    })

    it.each([
        ["a visit on Android", "android", true, 0, "fetch"],
        ["a visit on desktop", "win", true, 1, "tab"],
        ["an add on Android", "android", false, 1, "tab"]
    ])(
        "opens a tab for a list in page files unless nobody asked for it on Android: %s",
        async (_who, os, onVisit, tabs, tier) => {
            vi.stubGlobal("browser", { runtime: { getPlatformInfo: async () => ({ os }) } })
            stubFetch(() => ({ body: ONE_LEFT_OVER }))
            fetchChapterHtmlViaTabMock.mockResolvedValue(RENDERED)

            const decision = await probeListTier(draftedProfile(), SERIES_URL, onVisit)

            expect(decision).toMatchObject({ ok: true, tier })
            expect(fetchChapterHtmlViaTabMock).toHaveBeenCalledTimes(tabs)
        }
    )

    const upTo = (last: number) =>
        `${SHELL}${Array.from({ length: last }, (_, i) => `<a href="/manga/demo-title/chapter-${i + 1}">${i + 1}</a>`).join("")}`
    it.each([
        ["goes further", async () => upTo(100), "tab", 100],
        ["shows no more", async () => upTo(63), "fetch", 63],
        ["does not load", async () => Promise.reject(new Error("Tab load timed out")), "fetch", 63]
    ])(
        "looks for a list that reaches the open chapter when the plain one ends below it: the rendered page %s",
        async (_what, rendered, tier, last) => {
            stubFetch(() => ({ body: upTo(63) }))
            fetchChapterHtmlViaTabMock.mockImplementation(rendered)

            const decision = await probeListTier(draftedProfile(), SERIES_URL, false, 70)

            expect(decision).toMatchObject({ ok: true, tier })
            expect(decision.report!.chapters).toHaveLength(last)
            expect(fetchChapterHtmlViaTabMock).toHaveBeenCalledTimes(1)
        }
    )

    it.each([
        ["the plain list reaches the open chapter", upTo(70)],
        ["the page's own data does", `${upTo(63)}<script>self.list=["/manga/demo-title/chapter-70"]</script>`]
    ])("opens no tab when %s", async (_what, body) => {
        stubFetch(() => ({ body }))

        expect(await probeListTier(draftedProfile(), SERIES_URL, false, 70)).toMatchObject({ ok: true, tier: "fetch" })
        expect(fetchChapterHtmlViaTabMock).not.toHaveBeenCalled()
    })

    // Chapters the plain page names in its data and links nowhere.
    const inData = (...numbers: number[]) =>
        `${SHELL}<script>self.list=${JSON.stringify(numbers.map(n => `/manga/demo-title/chapter-${n}`))}</script>`
    const doesNotLoad = async () => Promise.reject(new Error("Tab load timed out"))
    it.each<[string, string, () => Promise<string>, string, number]>([
        ["one, and the page lists more", inData(1), async () => RENDERED, "tab", 3],
        ["the first and the newest", inData(1, 50), async () => upTo(50), "tab", 50],
        ["all of them", inData(1, 2, 3), async () => RENDERED, "fetch", 3],
        ["all of them, while the page does not load", inData(1, 2, 3), doesNotLoad, "fetch", 3],
        ["one, while the page does not load", inData(1), doesNotLoad, "on-visit", 1]
    ])("holds chapters that no link names against the rendered page: %s", async (_, body, rendered, tier, count) => {
        stubFetch(() => ({ body }))
        fetchChapterHtmlViaTabMock.mockImplementation(rendered)

        const decision = await probeListTier(draftedProfile(), SERIES_URL, false, 1)

        expect(decision).toMatchObject({ ok: true, tier })
        expect(decision.report!.chapters).toHaveLength(count)
    })

    it("falls to on-visit when neither the fetch nor the rendered tab shows a list", async () => {
        stubFetch(() => ({ body: SHELL }))
        fetchChapterHtmlViaTabMock.mockResolvedValue(SHELL)

        const decision = await probeListTier(draftedProfile(), SERIES_URL)

        expect(decision).toMatchObject({ ok: true, tier: "on-visit" })
    })

    it("fails when the title page cannot be opened by either route", async () => {
        stubFetch(() => ({ status: 403, body: "blocked" }))
        fetchChapterHtmlViaTabMock.mockRejectedValue(new Error("Tab load timed out"))

        const decision = await probeListTier(draftedProfile(), SERIES_URL)

        expect(decision.ok).toBe(false)
    })
})
