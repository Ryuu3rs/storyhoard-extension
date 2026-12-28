import { describe, expect, it } from "vitest"
import { titleCheckLine, type TitleCheckFacts, type TitleCheckStatus } from "./title-check-line"

const title: TitleCheckFacts = {
    mangaId: "a",
    sourceId: "site-a",
    manual: false,
    onHold: false,
    visitsOnly: false,
    lastCheckedAt: 5
}
const line = (status: TitleCheckStatus | null, facts: Partial<TitleCheckFacts> = {}) =>
    titleCheckLine(status, { ...title, ...facts })

describe("titleCheckLine", () => {
    it("says nothing when the last check worked, or is still being asked for", () => {
        expect(line(null)).toBeUndefined()
        expect(line({ errors: [{ mangaId: "b", title: "B", message: "x" }] })).toBeUndefined()
        expect(line(null, { lastCheckedAt: undefined })).toBeUndefined()
    })

    it("says a title was never checked", () => {
        expect(line(null, { lastCheckedAt: null })).toBe("Not checked for new chapters yet")
    })

    it("says that its site is off, also for a title that has no row of its own", () => {
        const relinkTitles = [{ mangaId: "b", title: "B", sourceId: "site-a", reason: "site-off" as const }]
        expect(line({ relinkTitles, relinkTitleIds: { "site-a": ["b", "a"] } })).toBe(
            "Site not connected. Your progress is kept."
        )
    })

    it("says why the last check failed, in the words of the Fix updates page", () => {
        const row = { mangaId: "a", title: "A", message: "Request failed with status 404" }
        expect(line({ errors: [{ ...row, cause: "http-404" }] })).toBe("Last check failed: Page gone")
        expect(line({ errors: [row] })).toBe("Last check failed: Page gone")
        expect(line({ errors: [{ ...row, cause: "timeout" }] })).toBe("Last check failed: Site too slow")
        const inTrouble = { ...row, message: "Request failed with status 503" }
        for (const error of [inTrouble, { ...inTrouble, cause: "http-503" }])
            expect(line({ errors: [error] })).toBe("Last check failed: Site had a problem")
        expect(line({ failedTitleIds: { "site-a": ["a"] } })).toBe("Last check failed")
    })

    it("says the site did not let the check through", () => {
        const visit = { origin: "https://site-a.example", count: 1, openUrl: "", sampleTitle: "B" }
        expect(line({ needsVerify: [{ ...visit, sourceId: "site-a" }] })).toBe(
            "Not checked: the site wants a quick browser check"
        )
        expect(line({ needsVerify: [{ ...visit, sourceId: "site-b" }] })).toBeUndefined()
        expect(line({ skippedSources: { "site-a": 3 } })).toBe("Not checked: the site blocks automated checks")
    })

    it("says so only of the titles that were stopped, once the check names them", () => {
        const visit = { origin: "https://site-a.example", sourceId: "site-a", openUrl: "", sampleTitle: "B" }
        const titleIds = { "site-a": ["b"] }
        const verify = { needsVerify: [{ ...visit, count: 1, titleIds }] }
        const skipped = { skippedSources: { "site-a": 1 }, skippedTitleIds: titleIds }
        for (const status of [verify, skipped]) {
            expect(line(status)).toBeUndefined()
            expect(line(status, { mangaId: "b" })).toMatch(/^Not checked: /)
        }
        // Six more counted by an older version, which named none.
        expect(line({ needsVerify: [{ ...visit, count: 7, titleIds }] })).toMatch(/^Not checked: /)
    })

    it("does not say so of a title that was read after the status was written", () => {
        const ids = { "site-a": ["a"] }
        for (const status of [{ notReachedIds: ids }, { skippedSources: { "site-a": 1 }, skippedTitleIds: ids }]) {
            expect(line({ ...status, checkedAt: 5 })).toMatch(/^Not checked/)
            expect(line({ ...status, checkedAt: 4 })).toBeUndefined()
        }
    })

    it("tells a list that came back empty or short apart, for that title only", () => {
        const listTitles = [
            { mangaId: "a", sourceId: "site-a", kind: "short" as const },
            { mangaId: "b", sourceId: "site-a", kind: "empty" as const }
        ]
        expect(line({ listTitles })).toBe("Chapter list stops short")
        expect(line({ listTitles }, { mangaId: "b" })).toBe("Last check found no chapter list")
        expect(line({ listTitles, shortLists: { "site-a": 1 } }, { mangaId: "c" })).toBeUndefined()
    })

    it("says a title is not checked by choice, or only when visited", () => {
        expect(line(null, { manual: true })).toBe("Manual tracking")
        expect(line(null, { onHold: true })).toBe("On hold, not checked for new chapters")
        expect(line(null, { visitsOnly: true, lastCheckedAt: 5 })).toBe("Updates when you visit")
        expect(line(null, { sourceId: "detected:site-a.example", lastCheckedAt: null })).toBe("Updates when you visit")
    })

    it("says a title this device only updates on a visit does, for that title only", () => {
        const listTitles = [{ mangaId: "a", sourceId: "site-a", kind: "visit" as const }]
        expect(line({ listTitles })).toBe("Updates when you visit")
        expect(line({ listTitles }, { mangaId: "b" })).toBeUndefined()
    })

    it("says what its site asked for since instead, a pause or a browser check", () => {
        const status = { listTitles: [{ mangaId: "a", sourceId: "site-a", kind: "visit" as const }] }
        const check = { origin: "https://site-a.example", sourceId: "site-a", count: 1, openUrl: "", sampleTitle: "B" }
        expect(line({ ...status, needsVerify: [check] })).toBe("Not checked: the site wants a quick browser check")
        expect(line({ ...status, notReachedIds: { "site-a": ["a"] } })).toBe(
            "Not checked yet: the site asked for a pause"
        )
        expect(line({ ...status, needsVerify: [{ ...check, sourceId: "site-b" }] })).toBe("Updates when you visit")
    })

    it("says what went wrong with a detected title that its added site checks", () => {
        const detected = { sourceId: "detected:site-a" }
        expect(line(null, detected)).toBeUndefined()
        expect(line({ failedTitleIds: { "site-a": ["a"] } }, detected)).toBe("Last check failed")
        expect(line({ skippedSources: { "site-a": 3 } }, detected)).toBe(
            "Not checked: the site blocks automated checks"
        )
    })

    it("says what is wrong with the title's link", () => {
        const row = { mangaId: "a", title: "A", sourceId: "site-a" }
        expect(line({ relinkTitles: [{ ...row, reason: "site-off" }] })).toBe(
            "Site not connected. Your progress is kept."
        )
        expect(line({ relinkTitles: [{ ...row, reason: "no-link" }] })).toBe("No link saved. Your progress is kept.")
    })
})
