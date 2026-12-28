import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../../core/db/database"

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), autoAdd: true }))
const ORIGIN = "https://reader.example"
const source = {
    manifest: { id: "reader", name: "Reader", origins: [`${ORIGIN}/*`] },
    match: () => "chapter",
    parseMangaUrl: () => undefined
}
vi.mock("../sources/sources", () => ({
    findSource: () => source,
    resolveChapterUrl: mocks.resolve,
    resolveMangaMetadata: vi.fn(),
    resolveCoverFor: vi.fn()
}))
vi.mock("../sources/arch-sources", () => ({ isProfileSource: () => false }))
vi.mock("../../settings", () => ({ getSettings: async () => ({ autoAdd: mocks.autoAdd, markReadOnVisit: true }) }))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("../library/covers", () => ({ fetchCoverBlob: vi.fn() }))

const { captureChapter } = await import("./capture")

const ID = "d4de9439-f8b7-44f2-9d50-8dc6ecc5"
const page = (chapter: string, n: number) => `${ORIGIN}/chapter/${ID}${chapter}/${n}`
const turn = (chapter: string, n: number) => captureChapter(page(chapter, n)).catch((error: Error) => error.name)

let now = 1_800_000_000_000
beforeEach(async () => {
    vi.spyOn(Date, "now").mockImplementation(() => now)
    for (const level of ["debug", "info", "warn", "error"] as const) {
        vi.spyOn(console, level).mockImplementation(() => undefined)
    }
    mocks.resolve.mockReset()
    mocks.resolve.mockRejectedValue(new TypeError("Failed to fetch"))
    await db.open()
    const full = new DOMException("The disk is full", "QuotaExceededError")
    vi.spyOn(db, "transaction").mockRejectedValue(full)
})
afterEach(() => vi.restoreAllMocks())

describe("a chapter that storage would not take, in a reader with the page in its address", () => {
    it.each([
        ["0001", true],
        ["0002", false]
    ])("is not asked for again with every page turned (chapter %s, adding %s)", async (chapter, autoAdd) => {
        mocks.autoAdd = autoAdd
        const isTold = await turn(chapter, 1)
        expect(isTold, "the first one says that it was not saved").toBe("QuotaExceededError")
        for (let n = 2; n <= 10; n++) {
            now += 5_000
            await turn(chapter, n)
        }
        expect(mocks.resolve).toHaveBeenCalledTimes(1)

        now += 60_000
        await turn(chapter, 11)
        expect(mocks.resolve, "tried again after the wait").toHaveBeenCalledTimes(2)
    })
})
