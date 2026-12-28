import { fakeBrowser } from "wxt/testing"
import { SourceError, SourceRequestError } from "@amr/source-sdk"
import { beforeEach, describe, expect, it, vi } from "vitest"

const resolveCoverFor = vi.fn<(title: unknown) => Promise<string | undefined>>()
vi.mock("../sources", () => ({ resolveCoverFor }))
// How far apart a site is asked is tested in added-site-covers.test.ts.
vi.mock("../updates", () => ({ askSite: (_title: unknown, ask: (check: object) => Promise<unknown>) => ask({}) }))
const added = ["reader", "other"]
vi.mock("@amr/sources", () => ({
    sourceRegistry: { get: (id: string) => (added.includes(id) ? { resolveCover: resolveCoverFor } : undefined) }
}))
vi.stubGlobal("browser", fakeBrowser)

const lookups = () => import("./cover-lookup")
const {
    COVER_ANSWER_MS,
    COVER_RETRY_MS,
    isRefusedSiteCover,
    noteSiteCover,
    pruneSiteCovers,
    refuseSiteCover,
    siteCoverOf
} = await lookups()
const { forgetCoverLookups, readCoverLookups, updateCoverLookups } = await import("../../core/repositories/covers")

const title = (n = 1, sourceId = "reader") => ({ sourceId, sourceMangaId: `t-${n}` })
const down = () => new SourceError("request-failed", "blocked")
const COVER = "https://reader.example/covers/a.jpg"

beforeEach(() => {
    fakeBrowser.reset()
    resolveCoverFor.mockReset()
    vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 })
})

describe("siteCoverOf", () => {
    it.each([COVER, undefined])("asks once a day, and repeats the answer in between (%s)", async url => {
        resolveCoverFor.mockResolvedValue(url)
        const answer = url === undefined ? {} : { url }
        expect(await siteCoverOf(title())).toEqual(answer)
        const again = await siteCoverOf(title())
        expect(again !== "paused" && again?.url).toBe(url)
        expect(resolveCoverFor).toHaveBeenCalledTimes(1)
        vi.setSystemTime(Date.now() + COVER_ANSWER_MS)
        await siteCoverOf(title())
        expect(resolveCoverFor).toHaveBeenCalledTimes(2)
    })

    it("remembers across a restart of the background worker", async () => {
        resolveCoverFor.mockResolvedValue(undefined)
        await siteCoverOf(title())
        vi.resetModules()
        await (await lookups()).siteCoverOf(title())
        expect(resolveCoverFor).toHaveBeenCalledTimes(1)
    })

    it("asks a title that got no answer again after an hour", async () => {
        resolveCoverFor.mockRejectedValue(new SourceError("not-found", "gone"))
        expect(await siteCoverOf(title())).toBeUndefined()
        expect(await siteCoverOf(title())).toBeUndefined()
        expect(resolveCoverFor).toHaveBeenCalledTimes(1)
        vi.setSystemTime(Date.now() + COVER_RETRY_MS)
        await siteCoverOf(title())
        expect(resolveCoverFor).toHaveBeenCalledTimes(2)
    })

    it("leaves a source alone for an hour after three failures in a row, and no other source", async () => {
        resolveCoverFor.mockRejectedValue(down())
        for (let n = 0; n < 6; n++) await siteCoverOf(title(n))
        expect(resolveCoverFor).toHaveBeenCalledTimes(3)
        await siteCoverOf(title(1, "other"))
        expect(resolveCoverFor).toHaveBeenCalledTimes(4)
        vi.setSystemTime(Date.now() + COVER_RETRY_MS)
        await siteCoverOf(title(9))
        expect(resolveCoverFor).toHaveBeenCalledTimes(5)
    })

    it("counts failures from zero after an answer", async () => {
        resolveCoverFor.mockRejectedValueOnce(down()).mockRejectedValueOnce(down()).mockResolvedValueOnce(undefined)
        resolveCoverFor.mockRejectedValue(down())
        for (let n = 0; n < 5; n++) await siteCoverOf(title(n))
        expect(resolveCoverFor).toHaveBeenCalledTimes(5)
    })

    it("leaves a source alone at once when it asks to slow down", async () => {
        resolveCoverFor.mockRejectedValue(new SourceRequestError("slow down", 429))
        await siteCoverOf(title(1))
        await siteCoverOf(title(2))
        expect(resolveCoverFor).toHaveBeenCalledTimes(1)
    })

    it("asks regardless for a title the reader is waiting on", async () => {
        resolveCoverFor.mockRejectedValue(down())
        for (let n = 0; n < 4; n++) await siteCoverOf(title(n))
        await siteCoverOf(title(0), { ask: "insist" })
        expect(resolveCoverFor).toHaveBeenCalledTimes(4)
    })

    it("asks again when the cover it was told is gone", async () => {
        resolveCoverFor.mockResolvedValue(COVER)
        await siteCoverOf(title())
        await siteCoverOf(title(), { gone: "https://reader.example/covers/older.jpg" })
        expect(resolveCoverFor).toHaveBeenCalledTimes(1)
        await siteCoverOf(title(), { gone: COVER })
        expect(resolveCoverFor).toHaveBeenCalledTimes(2)
    })

    it("does not wait for a time that a corrected clock put in the future", async () => {
        resolveCoverFor.mockRejectedValue(down())
        for (let n = 0; n < 3; n++) await siteCoverOf(title(n))
        vi.setSystemTime(Date.now() - 10 * COVER_ANSWER_MS)
        await siteCoverOf(title(0))
        expect(resolveCoverFor).toHaveBeenCalledTimes(4)
    })

    it("asks every time a title without an id or address, and keeps nothing for it", async () => {
        resolveCoverFor.mockResolvedValue(COVER)
        await siteCoverOf({ sourceId: "reader" })
        await siteCoverOf({ sourceId: "reader" })
        expect(resolveCoverFor).toHaveBeenCalledTimes(2)
    })

    it("works without storage", async () => {
        vi.spyOn(fakeBrowser.storage.local, "get").mockRejectedValue(new Error("no storage"))
        vi.spyOn(fakeBrowser.storage.local, "set").mockRejectedValue(new Error("no storage"))
        resolveCoverFor.mockResolvedValue(COVER)
        expect(await siteCoverOf(title())).toEqual({ url: COVER })
        vi.restoreAllMocks()
    })

    it("remembers nothing for a title whose source is not here", async () => {
        resolveCoverFor.mockResolvedValue(undefined)
        expect(await siteCoverOf(title(1, "not-added"))).toEqual({})
        resolveCoverFor.mockRejectedValue(down())
        await siteCoverOf(title(2, "not-added"))
        expect(await readCoverLookups()).toEqual({ answers: {}, sources: {} })
    })

    it("asks again at once when the reader refreshes the covers, but never a source that is paused", async () => {
        resolveCoverFor.mockResolvedValue(undefined)
        await siteCoverOf(title())
        await siteCoverOf(title(), { ask: "refresh" })
        expect(resolveCoverFor).toHaveBeenCalledTimes(2)
        resolveCoverFor.mockRejectedValue(new SourceRequestError("slow down", 429))
        await siteCoverOf(title(2))
        await siteCoverOf(title(), { ask: "refresh" })
        expect(resolveCoverFor).toHaveBeenCalledTimes(3)
    })

    it("forgets the answers of a source that changed, and no other's", async () => {
        resolveCoverFor.mockRejectedValue(down())
        for (let n = 0; n < 3; n++) await siteCoverOf(title(n))
        await noteSiteCover(title(1, "other"), COVER)
        await forgetCoverLookups("reader")
        expect(await readCoverLookups()).toMatchObject({ answers: { "other:t-1": { url: COVER } }, sources: {} })
        expect(Object.keys((await readCoverLookups()).answers)).toEqual(["other:t-1"])
    })

    it("remembers a refused picture as long as the answer that named it", async () => {
        await noteSiteCover(title(), COVER)
        await refuseSiteCover(title(), "https://reader.example/covers/other.jpg")
        expect(await isRefusedSiteCover(title(), COVER)).toBe(false)
        await refuseSiteCover(title(), COVER)
        expect(await siteCoverOf(title())).toMatchObject({ url: COVER, refused: true })
        vi.setSystemTime(Date.now() + COVER_ANSWER_MS)
        expect(await isRefusedSiteCover(title(), COVER)).toBe(false)
    })

    it("keeps the answers of every title in the library, however many, and forgets the others", async () => {
        const library = Array.from({ length: 1300 }, (_, n) => title(n))
        await updateCoverLookups(({ answers }) => {
            for (const row of [...library, title(9999)]) answers[`reader:${row.sourceMangaId}`] = { at: Date.now() }
        })
        await pruneSiteCovers(library)
        expect(Object.keys((await readCoverLookups()).answers)).toHaveLength(1300)
        for (const row of library.slice(0, 50)) await siteCoverOf(row)
        expect(resolveCoverFor).not.toHaveBeenCalled()
        await siteCoverOf(title(9999))
        expect(resolveCoverFor).toHaveBeenCalledTimes(1)
    })
})
