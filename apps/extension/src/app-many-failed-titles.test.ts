import { afterEach, describe, expect, it, vi } from "vitest"
import type { SupportFacts } from "./features/support/facts"
import { supportLog } from "./features/support/support-text"
import { openApp, openPopup, titleRow, wait, type OpenApp } from "./test-support/mounted-app"

// A report keeps rows for the first 200 failed titles, and the ids of all of them.

afterEach(() => void vi.useRealTimers())

const SITES = ["one.example", "two.example", "three.example"]
const rows = SITES.flatMap(sourceId =>
    Array.from({ length: 200 }, (_, i) =>
        titleRow(`${sourceId}-${i}`, { sourceId, sourceUrl: `https://${sourceId}/manga/${i}` })
    )
)
const idsOf = (sourceId: string) => rows.filter(row => row.sourceId === sourceId).map(row => row.id)
const each = <T>(value: (sourceId: string) => T) => Object.fromEntries(SITES.map(id => [id, value(id)]))
const updateStatus = {
    checked: 600,
    updated: 0,
    failed: 600,
    checkedAt: 1,
    errors: rows.slice(0, 200).map(({ id, title, sourceId }) => ({
        mangaId: id,
        title,
        message: "Request failed with status 503",
        sourceId,
        cause: "http-503"
    })),
    failedTitleIds: each(idsOf),
    failuresBySource: each(() => 200),
    causesBySource: each(() => ({ "http-503": 200 }))
}
const text = (page: { target: HTMLElement }) => page.target.textContent!.replace(/\s+/g, " ")

describe("600 failed titles on three sites, of which 0.35.3 kept 200 rows", () => {
    it("are all counted by the app", { timeout: 60_000 }, async () => {
        const page: OpenApp = await openApp({ section: "Sources", rows })
        await browser.storage.local.set({ updateStatus })
        await wait(0)
        expect.soft(page.target.querySelector(".rail-count")?.textContent).toBe("600")
        await page.click("Fix updates")
        expect.soft(text(page)).toContain("Will retry on their own · 600 titles")
        await page.click("Library")
        expect.soft(page.target.querySelector('[title="600 titles need a fix"]')).not.toBeNull()
        await page.click("Activity")
        await vi.dynamicImportSettled()
        await wait(0)
        expect.soft(text(page)).toContain("600 titles couldn't update.")
    })

    it("are no business of the popup", { timeout: 60_000 }, async () => {
        const page = await openPopup({ rows })
        const before = text(page)
        await browser.storage.local.set({ updateStatus })
        await wait(0)
        expect(text(page)).toBe(before)
    })

    it("are all counted by the support log", () => {
        const facts = {
            at: 2,
            app: "0.35.4",
            browser: "",
            system: "",
            account: { on: false },
            gist: { on: false },
            anilist: { on: false },
            library: rows,
            status: updateStatus,
            lastChecked: {},
            backoff: {},
            titles: {},
            sites: {},
            labels: [],
            sessions: [],
            access: {},
            secrets: [],
            logs: [],
            latest: {},
            stored: {},
            rules: {},
            waits: {},
            pages: { used: {}, perSite: 24, all: 0, perDay: 48 },
            rests: {}
        } as unknown as SupportFacts
        expect(supportLog(facts)).toMatch(/failed: 600\b/)
    })
})
