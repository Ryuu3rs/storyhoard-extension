import { fakeBrowser } from "wxt/testing"
import { SourceError, SourceRequestError } from "@amr/source-sdk"
import { beforeEach, describe, expect, it, vi } from "vitest"

const resolveCoverFor = vi.fn<(title: unknown) => Promise<string | undefined>>()
vi.mock("../sources", () => ({ resolveCoverFor }))
vi.stubGlobal("browser", fakeBrowser)

const lookups = () => import("./cover-lookup")
const { COVER_ANSWER_MS, COVER_RETRY_MS, noteSiteCover, siteCoverOf } = await lookups()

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
        expect((await siteCoverOf(title()))?.url).toBe(url)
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
        await siteCoverOf(title(0), { ask: true })
        expect(resolveCoverFor).toHaveBeenCalledTimes(4)
    })

    it("asks again when the cover it was told does not load", async () => {
        resolveCoverFor.mockResolvedValue(COVER)
        await siteCoverOf(title())
        await siteCoverOf(title(), { broken: "https://reader.example/covers/older.jpg" })
        expect(resolveCoverFor).toHaveBeenCalledTimes(1)
        await siteCoverOf(title(), { broken: COVER })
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

    it("keeps the newest thousand answers", async () => {
        for (let n = 0; n < 1005; n++) {
            vi.setSystemTime(Date.now() + 1)
            await noteSiteCover(title(n), COVER)
        }
        await siteCoverOf(title(1004))
        expect(resolveCoverFor).not.toHaveBeenCalled()
        await siteCoverOf(title(0))
        expect(resolveCoverFor).toHaveBeenCalledTimes(1)
    })
})
