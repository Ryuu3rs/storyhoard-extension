import { describe, expect, it } from "vitest"
import { liveFollowAllIntent, shouldOfferFollowAll } from "./follow-all-offer"

const base = { allSitesHeld: false, dismissed: false, badge: "" }
const found = { status: "found" as const, matchOk: true, upgrade: false }

describe("the popup's offer to track every reader site", () => {
    it("shows on a reader page the popup can add", () => {
        expect(shouldOfferFollowAll({ ...base, detected: found })).toBe(true)
    })

    it("shows on a page carrying the add badge that the popup could not name", () => {
        expect(shouldOfferFollowAll({ ...base, detected: { status: "none" }, badge: "+" })).toBe(true)
    })

    it("stays hidden once all-sites access is held, or after Not now", () => {
        expect(shouldOfferFollowAll({ ...base, allSitesHeld: true, detected: found })).toBe(false)
        expect(shouldOfferFollowAll({ ...base, dismissed: true, detected: found })).toBe(false)
    })

    it("stays hidden on pages that are not a new reader site", () => {
        expect(shouldOfferFollowAll({ ...base, detected: { status: "none" } })).toBe(false)
        expect(shouldOfferFollowAll({ ...base, detected: { status: "known" }, badge: "+" })).toBe(false)
        expect(shouldOfferFollowAll({ ...base, detected: { status: "off" } })).toBe(false)
        expect(shouldOfferFollowAll({ ...base, detected: { ...found, matchOk: false } })).toBe(false)
        expect(shouldOfferFollowAll({ ...base, detected: { ...found, upgrade: true } })).toBe(false)
    })
})

describe("the stored intent", () => {
    const now = 1_000_000_000

    it("is kept for a recent click", () => {
        expect(liveFollowAllIntent({ tabId: 3, at: now - 1000 }, now)).toEqual({ tabId: 3, at: now - 1000 })
    })

    it("is refused when old, from the future, or malformed", () => {
        expect(liveFollowAllIntent({ tabId: 3, at: now - 6 * 60_000 }, now)).toBeUndefined()
        expect(liveFollowAllIntent({ tabId: 3, at: now + 1000 }, now)).toBeUndefined()
        expect(liveFollowAllIntent({ tabId: "3", at: now }, now)).toBeUndefined()
        expect(liveFollowAllIntent(null, now)).toBeUndefined()
    })
})
