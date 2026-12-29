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
    "Change sends your progress to Title a from now on, and you can undo it here for 30 days. If Loud Butcher is on your AniList list, it stays there as it is, and you can remove it on AniList once your other devices have synced."
const dayOf = (at: number) => new Date(at).toLocaleDateString([], { day: "numeric", month: "long" })
const changed = () =>
    `Now linked to Title a. If Loud Butcher is on your AniList list, it is still there, and you can remove it on AniList once your other devices have synced. You can undo this here until ${dayOf(Date.now() + 30 * 86_400_000)}, unless the title moves to another site.`
const UNDONE = "Linked to Loud Butcher again."
const NOT_UNDONE = "Nothing was changed. The link could not be changed back."
const STAYS =
    "Title a stays on your AniList list, where Change put it, and you can remove it on AniList once your other devices have synced."
const KEPT = "The link to Loud Butcher stays. You will not be asked about it again on this device."

async function open(isDoubtful = true, to = "Title a") {
    const page = await openApp({ rows: [titleRow("a", { anilistId: 7, lastReadChapterNumber: 9, lastReadAt: 5 })] })
    const aniList = new FakeAniList()
    const list = aniList.account("A", "reader")
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => aniList.answer(init))
    const { setAniListConfig } = await import("./features/anilist/anilist")
    const { updateLinkDoubts } = await import("./core/repositories/link-doubts")
    await setAniListConfig({ token: "A" })
    if (isDoubtful) {
        const doubt = { name: "Title a", from: { id: 7, title: "Loud Butcher" }, to: { id: 8, title: to } }
        await updateLinkDoubts(({ titles }) => void (titles[A] = doubt))
    }
    await page.openTitle(A)
    const section = () => page.target.querySelector("#detail-anilist")
    const status = () => section()?.querySelector('[role="status"]')
    const text = () => section()?.textContent?.replace(/\s+/g, " ").trim()
    const click = async (name: string) => {
        await page.click(name, "#detail-anilist")
        await wait(500)
    }
    return { ...page, aniList, list, status, text, click }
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
        page.aniList.change(page.list, 7, { progress: 9 })
        await page.click("Change")
        expect(page.text()).toBe(`AniList link ${changed()} Undo`)
        expect((await page.stored(A))?.anilistId).toBe(8)
        expect(page.list.get(8)?.progress).toBe(9)
        await page.click("Undo")
        expect(page.text()).toBe(`AniList link ${UNDONE} ${STAYS} ${QUESTION} Change Keep ${HINT}`)
        expect((await page.stored(A))?.anilistId).toBe(7)
    })

    it("does not say that Change put a series on the list that was there before", async () => {
        const page = await open()
        page.aniList.change(page.list, 7, { progress: 9 })
        page.aniList.change(page.list, 8, { progress: 2 })
        await page.click("Change")
        await page.click("Undo")
        expect(page.text()).toBe(`AniList link ${UNDONE} ${QUESTION} Change Keep ${HINT}`)
    })

    it("says so when Undo puts the first series back on the list", async () => {
        const page = await open()
        await page.click("Change")
        await page.click("Undo")
        expect(page.list.get(7)?.progress).toBe(9)
        expect(page.text()).toContain("Linked to Loud Butcher again, and it is back on your AniList list. Title a")
    })

    it("says so when Undo changed nothing", async () => {
        const page = await open()
        await page.click("Change")
        const { db } = await import("./core/db/database")
        await db.manga.update(A, { anilistId: 12 })
        await page.click("Undo")
        expect(page.text()).toBe(`AniList link ${NOT_UNDONE}`)
        expect((await page.stored(A))?.anilistId).toBe(12)
    })

    it("names a series that only has the title's name as another one by its first name", async () => {
        const page = await open(true, "Shizuka na Panya")
        expect(page.text()).toContain(
            "AniList also has Shizuka na Panya, also known as Title a. Which one is it? Change Keep"
        )
        expect(page.text()).not.toContain("exactly")
    })

    it("has what an answer did read out", async () => {
        const page = await open()
        const status = page.status()
        expect(status?.textContent?.trim()).toBe("")
        for (const [name, says] of [
            ["Change", "Now linked to Title a."],
            ["Undo", "Linked to Loud Butcher again"],
            ["Keep", KEPT]
        ] as const) {
            await page.click(name)
            // The same element as before: one that comes with its text is not read out.
            expect(page.status()).toBe(status)
            expect(status!.textContent!.replace(/\s+/g, " ").trim()).toContain(says)
        }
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

    it("says what may have happened when AniList does not answer clearly", async () => {
        const page = await open()
        page.aniList.before = ({ kind }) => (kind === "save" ? new Response("", { status: 504 }) : undefined)
        await page.click("Change")
        expect(page.text()).toContain(
            "AniList did not answer clearly, so the link was not changed. Title a may be on your AniList list now all the same. Try again in a few minutes."
        )
        expect((await page.stored(A))?.anilistId).toBe(7)
    })
})
