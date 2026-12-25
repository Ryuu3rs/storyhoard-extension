import { afterEach, describe, expect, it, vi } from "vitest"
import { openApp, titleRow, wait } from "./test-support/mounted-app"
import { press } from "./test-support/mounted-page"

// The community server changes a rating but has no way yet to take one back, so a rating that is cleared goes only
// from this device and the reader's own devices, and the page says so.

afterEach(() => void vi.useRealTimers())

const A = titleRow("a").id
const NOTE = "The community score may still count your earlier rating."

describe("taking a rating back", () => {
    async function clearRating(community: boolean) {
        const page = await openApp({ rows: [titleRow("a", { rating: 4 })] })
        const { updateCommunityProfile } = await import("./features/community/community")
        if (community) await updateCommunityProfile({ enabled: true, userId: "u1", secret: "s", consentVersion: 99 })
        await page.openTitle(A)
        press(page.target.querySelector<HTMLElement>('[aria-label="4 star"]')!)
        await wait(500)
        expect((await page.stored(A))?.rating).toBeUndefined()
        expect(page.sent.filter(request => request.type === "community:rate")).toEqual([])
        return page.text()
    }

    it("says that the community score may keep the earlier one, and sends the server nothing it would refuse", async () => {
        expect(await clearRating(true)).toContain(NOTE)
    })

    it("says nothing of a community the reader is not part of", async () => {
        expect(await clearRating(false)).not.toContain(NOTE)
    })
})
