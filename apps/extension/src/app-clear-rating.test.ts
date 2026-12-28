import { afterEach, describe, expect, it, vi } from "vitest"
import { openApp, titleRow, wait } from "./test-support/mounted-app"
import { press } from "./test-support/mounted-page"

// A rating that is cleared is taken back from the community server too. A server that cannot be reached, or an older
// one that only knows 1 to 5, keeps the earlier rating, and then the page says so.

afterEach(() => void vi.useRealTimers())

const A = titleRow("a").id
const REFUSED = { ok: false, error: { code: "request-failed", message: "Rating sync failed: 400" } }
const NOTE = "The community score may still count your earlier rating."

describe("taking a rating back", () => {
    async function clearRating(answer: object) {
        const row = titleRow("a", { rating: 4 })
        const page = await openApp({ rows: [row], answers: { "community:rate": async () => answer } })
        await page.openTitle(A)
        press(page.target.querySelector<HTMLElement>('[aria-label="4 star"]')!)
        await wait(500)
        expect((await page.stored(A))?.rating).toBeUndefined()
        expect(page.sent.filter(request => request.type === "community:rate")).toEqual([
            { type: "community:rate", mangaTitle: row.title, rating: 0 }
        ])
        return page.text()
    }

    it("takes it back from the community server and says nothing more", async () => {
        expect(await clearRating({ ok: true, data: { mayStillCount: false } })).not.toContain(NOTE)
    })

    it("says nothing of a community the reader is not part of", async () => {
        expect(await clearRating({ ok: true, data: null })).not.toContain(NOTE)
    })

    it("says so when nothing was taken back, such as for a member who turned community off", async () => {
        expect(await clearRating({ ok: true, data: { mayStillCount: true } })).toContain(NOTE)
    })

    it("says that the community score may keep it when the server did not take it back", async () => {
        expect(await clearRating(REFUSED)).toContain(NOTE)
    })
})
