import { afterEach, describe, expect, it, vi } from "vitest"
import { opened, openApp, titleRow, wait } from "./test-support/mounted-app"
import { press } from "./test-support/mounted-page"
import { FakeAniList } from "./test-support/fake-anilist"

// An old lookup linked "Title a" to another AniList series. Its page asks the reader, and says what the answer does.
afterEach(() => {
    vi.useRealTimers()
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))
})

const A = titleRow("a").id
const QUESTION =
    "This title is linked to Loud Butcher on AniList. AniList also has Title a, which has exactly this title's name. Which one is it?"
const HINT =
    "Change sends your progress to Title a from now on. If Loud Butcher is on your AniList list, it stays there as it is, and you can remove it on AniList."
const CHANGED =
    "Now linked to Title a. If Loud Butcher is on your AniList list, it is still there, and you can remove it on AniList."
const KEPT = "The link to Loud Butcher stays. You will not be asked about it again on this device."

async function open(isDoubtful = true) {
    const page = await openApp({ rows: [titleRow("a", { anilistId: 7, lastReadChapterNumber: 9, lastReadAt: 5 })] })
    const aniList = new FakeAniList()
    const list = aniList.account("A", "reader")
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => aniList.answer(init))
    const { setAniListConfig } = await import("./features/anilist/anilist")
    const { updateLinkDoubts } = await import("./core/repositories/link-doubts")
    await setAniListConfig({ token: "A" })
    if (isDoubtful) {
        const doubt = { name: "Title a", from: { id: 7, title: "Loud Butcher" }, to: { id: 8, title: "Title a" } }
        await updateLinkDoubts(({ titles }) => void (titles[A] = doubt))
    }
    await page.openTitle(A)
    const section = () => page.target.querySelector("#detail-anilist")
    const text = () => section()?.textContent?.replace(/\s+/g, " ").trim()
    const click = async (name: string) => {
        await page.click(name, "#detail-anilist")
        await wait(500)
    }
    return { ...page, aniList, list, text, click }
}

describe("the AniList link on a title's page", () => {
    it("is not mentioned without a doubt", async () => {
        const page = await open(false)
        expect(page.text()).toBeUndefined()
        expect(page.sent.filter(({ type }) => type === "anilist:link")).toHaveLength(1)
    })

    it("asks which series it is, and opens both on AniList", async () => {
        const page = await open()
        expect(page.text()).toBe(`AniList link ${QUESTION} Change Keep ${HINT}`)
        for (const name of ["Loud Butcher", "Title a", "remove it"]) await page.click(name)
        expect(opened).toEqual([7, 8, 7].map(id => `https://anilist.co/manga/${id}`))
        expect((await page.stored(A))?.anilistId).toBe(7)
    })

    it("changes it, and takes that back", async () => {
        const page = await open()
        await page.click("Change")
        expect(page.text()).toBe(`AniList link ${CHANGED} Undo`)
        expect((await page.stored(A))?.anilistId).toBe(8)
        expect(page.list.get(8)?.progress).toBe(9)
        await page.click("Undo")
        expect(page.text()).toContain(QUESTION)
        expect((await page.stored(A))?.anilistId).toBe(7)
    })

    it("keeps it, does not ask again, and takes that back while the page is open", async () => {
        const page = await open()
        await page.click("Keep")
        expect(page.text()).toBe(`AniList link ${KEPT} Undo`)
        await page.click("Undo")
        expect(page.text()).toContain(QUESTION)
        await page.click("Keep")
        press(page.target.querySelector<HTMLElement>('[aria-label="Close"]')!)
        await wait(500)
        await page.openTitle(A)
        expect(page.text()).toBeUndefined()
    })

    it("says so when AniList does not answer, and still asks", async () => {
        const page = await open()
        page.aniList.before = () => new Response("", { status: 500 })
        await page.click("Change")
        expect(page.text()).toContain(
            "AniList did not accept this, so nothing was changed. Try again in a few minutes. If it keeps failing, connect AniList again under Data."
        )
        expect(page.text()).toContain(QUESTION)
        expect((await page.stored(A))?.anilistId).toBe(7)
        expect(page.button("Change", "#detail-anilist")).toHaveProperty("disabled", false)
    })
})
