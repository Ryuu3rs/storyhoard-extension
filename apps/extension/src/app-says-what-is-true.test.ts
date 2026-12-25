import { afterEach, describe, expect, it, vi } from "vitest"
import { access, openApp, openPopup, titleRow, wait } from "./test-support/mounted-app"
import { press } from "./test-support/mounted-page"
import Dexie from "dexie"

// A page never says that something is done, or that there is nothing, when it does not know.

afterEach(() => void vi.useRealTimers())

const minute = 60_000
const fullDisk = async () => {
    const { failure } = await import("./background/handler-types")
    return failure(new Dexie.QuotaExceededError("Encountered full disk while committing transaction."))
}

describe("a check of the site access that failed once while the page opened", () => {
    it("does not keep the page from reading the account, and is made again", async () => {
        let failures = 1
        const page = await openApp({
            answers: {
                "source:permission:check": async (_, real) => (failures-- > 0 ? fullDisk() : real())
            }
        })
        await wait(minute)
        const asked = (type: string) => page.sent.filter(request => request.type === type).length
        expect(asked("account:status")).toBe(1)
        expect(asked("sync:status")).toBe(1)
        expect(asked("source:permission:check")).toBe(2)
    })
})

describe("a file that was imported while the page could not read the library again", () => {
    it("is told as imported, and its titles show as soon as the library can be read", async () => {
        const { createBackup } = await backupOf([titleRow("a"), titleRow("b")])
        const page = await openApp({ section: "Data" })
        page.answers["data:import"] = async (_, real) => {
            const answer = await real()
            page.answers["library:list"] = fullDisk
            return answer
        }
        const input = page.target.querySelector<HTMLElement>('input[type="file"][accept*="json"]')!
        Object.assign(input, { files: [{ name: "backup.json", size: 10, text: async () => createBackup }] })
        press(input, "change")
        await wait(2_000)
        expect(page.text()).toContain("Imported 2 manga")
        expect(page.text()).not.toContain("could not be imported")

        delete page.answers["library:list"]
        await wait(minute)
        const { libraryStore } = await import("./ui/stores/library.svelte")
        expect(libraryStore.rows).toHaveLength(2)
    })

    async function backupOf(rows: ReturnType<typeof titleRow>[]) {
        const page = await openApp({ rows })
        const { sendRuntimeMessage } = await import("./runtime")
        return { page, createBackup: JSON.stringify(await sendRuntimeMessage({ type: "data:export" })) }
    }
})

describe("a setting that could not be saved", () => {
    const days = 'input[aria-label="Auto-pause after days of no reading"]'
    const shown = (page: Awaited<ReturnType<typeof openApp>>) =>
        page.target.querySelector<HTMLInputElement>(days)!.value

    it("goes back to what is stored, and says that it was not saved", async () => {
        const page = await openApp({ section: "Settings", settings: { autoPauseDays: 14 } })
        page.answers["settings:update"] = fullDisk
        await page.type(days, "30", "change")
        await wait(200)
        expect(shown(page)).toBe("14")
        expect(page.text()).toContain("That change was not saved.")
    })

    it("shows the number that was stored for one that cannot be", async () => {
        const page = await openApp({ section: "Settings", settings: { autoPauseDays: 0 } })
        await page.type(days, "-5", "change")
        await wait(200)
        expect(shown(page)).toBe("0")
    })
})

describe("a list that could not be read is never shown as an empty one", () => {
    it("for the reading activity", async () => {
        const page = await openApp({ section: "Activity", answers: { "history:list": fullDisk } })
        await page.click("History", ".activity-tabs")
        await wait(500)
        expect(page.text()).not.toContain("No reading activity yet")
        expect(page.text()).toContain("Your reading activity could not be read.")

        delete page.answers["history:list"]
        await page.click("Refresh")
        await wait(500)
        expect(page.text()).toContain("No reading activity yet")
    })

    it("for the numbers on the Stats page", async () => {
        const page = await openApp({ section: "Stats", answers: { "stats:get": fullDisk, "activity:get": fullDisk } })
        expect(page.text()).toContain("Your reading numbers could not all be read")
        expect(page.text()).not.toContain("No reading activity yet")

        delete page.answers["stats:get"]
        delete page.answers["activity:get"]
        await page.click("Try again")
        await wait(500)
        expect(page.text()).not.toContain("Your reading numbers could not all be read")
    })

    it("for the backups", async () => {
        const page = await openApp({ section: "Data", answers: { "data:backup:list": fullDisk } })
        await page.click("View (")
        expect(page.text()).toContain("Your backups could not be read.")
        expect(page.text()).not.toContain("No backups yet")
    })
})

describe("following every reader site from the popup", () => {
    const DONE = "Done. Reader sites are now followed"
    const detected = {
        "source:detect": async () => ({
            ok: true,
            data: {
                status: "found",
                name: "reader.example",
                domain: "reader.example",
                origin: "https://reader.example",
                matchOk: true,
                upgrade: false,
                permissionOrigins: ["https://reader.example/*"]
            }
        })
    }
    async function turnOn(fails: boolean) {
        const popup = await openPopup({ answers: detected })
        access.allow = true
        const { onPermissionsAdded } = await import("./features/on-page/follow-all")
        const store = browser.storage.local.set.bind(browser.storage.local)
        if (fails)
            vi.spyOn(browser.storage.local, "set").mockImplementation(async items => {
                if ("settings" in items || JSON.stringify(items).includes("autoFollowDetected"))
                    throw new Error("QuotaBytes quota exceeded")
                return store(items)
            })
        const request = browser.permissions.request.bind(browser.permissions)
        // The browser tells the background of the new access before the popup's own message gets there.
        vi.spyOn(browser.permissions, "request").mockImplementation(async wanted => {
            const granted = await request(wanted)
            onPermissionsAdded(wanted as { origins?: string[] })
            return granted
        })
        await popup.click("Turn on", ".follow-all")
        await wait(500)
        vi.restoreAllMocks()
        return popup.text()
    }

    it("says Done when it is on, whichever message finished it", async () => {
        expect(await turnOn(false)).toContain(DONE)
    })

    it("says that following is not on when it could not be stored", async () => {
        const text = await turnOn(true)
        expect(text).not.toContain(DONE)
        expect(text).toContain("following was not turned on")
    })
})
