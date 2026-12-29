import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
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

describe("the title page of a title with half chapters", () => {
    it.each([
        [10.5, 11, "1 new", "Next: Ch 11 of 11"],
        [5.5, 7, "2 new", "Next: Ch 6 of 7"],
        [13, 13.5, "1 new", "Next: Ch 13.5 of 13.5"]
    ])("read to %d of %d says %s, %s", async (lastReadChapterNumber, latestChapterNumber, count, next) => {
        const row = titleRow("a", { lastReadChapterNumber, latestChapterNumber })
        const page = await openApp({ rows: [row] })
        await page.openTitle(row.id)
        const card = page.target.querySelector(".detail-card")!.textContent!.replace(/\s+/g, " ")
        expect(card).toContain(count)
        expect(card).not.toContain(".5 new")
        expect(card).toContain(next)
    })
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

describe("a change to a title that could not be saved is told, and the page shows what is stored", () => {
    const NOT_SAVED = "That change was not saved. Try again in a moment."
    const row = titleRow("a", { categories: ["old"], rating: 2, lastReadChapterNumber: 3, latestChapterNumber: 9 })
    type Page = Awaited<ReturnType<typeof openApp>>
    const pressOn = async (page: Page, selector: string) => {
        press(page.target.querySelector<HTMLElement>(`.detail-card ${selector}`)!)
        await wait(200)
    }
    const tags = (page: Page) =>
        [...page.target.querySelectorAll(".detail-stack .tag-chip-label")].map(chip => chip.textContent)
    const box = (page: Page) => page.target.querySelector<HTMLInputElement>(".detail-stack .tag-add input")!.value

    const CHANGES: [string, string, (page: Page) => Promise<void>][] = [
        ["a tag taken away", "library:categories", page => pressOn(page, ".tag-x")],
        ["a rating", "library:rate", page => pressOn(page, '[aria-label="5 star"]')],
        ["a status", "library:hold", page => page.click("On Hold", ".detail-status")],
        ["read up to the latest chapter", "library:numbers", page => page.click("✓ Read up to latest")]
    ]
    it.each(CHANGES)("%s", async (_name, type, change) => {
        const page = await openApp({ rows: [row], answers: { [type]: fullDisk } })
        await page.openTitle(row.id)
        await change(page)
        await wait(500)
        expect(page.text()).toContain(NOT_SAVED)
        expect(tags(page)).toEqual(["old"])
        expect(page.button("Reading", ".detail-status").getAttribute("aria-pressed")).toBe("true")
        const { categories, rating, onHold, lastReadChapterNumber } = (await page.stored(row.id))!
        expect({ categories, rating, onHold, lastReadChapterNumber }).toEqual({
            categories: ["old"],
            rating: 2,
            onHold: undefined,
            lastReadChapterNumber: 3
        })
        const { libraryStore } = await import("./ui/stores/library.svelte")
        expect(libraryStore.rows[0]).toMatchObject({ categories: ["old"], rating: 2 })
        expect(libraryStore.rows[0]!.onHold).toBeFalsy()
    })

    it("a title that could not be removed, which stays in the Library", async () => {
        const page = await openApp({ rows: [row], answers: { "library:remove": fullDisk } })
        await page.openTitle(row.id)
        await page.click("Remove", ".detail-card")
        await wait(500)
        expect(page.text()).toContain(NOT_SAVED)
        const { libraryStore } = await import("./ui/stores/library.svelte")
        expect(libraryStore.rows.map(({ id }) => id)).toEqual([row.id])
    })

    it("an added tag, whose text goes back into the box with what was typed since", async () => {
        const page = await openApp({ rows: [row] })
        await page.openTitle(row.id)
        page.answers["library:categories"] = async () => {
            await new Promise(resolve => setTimeout(resolve, 600))
            return fullDisk()
        }
        await page.type(".detail-stack .tag-add input", "one, two")
        await page.click("Add", ".detail-stack .tag-add")
        await page.type(".detail-stack .tag-add input", "thr")
        await wait(1_000)
        expect(page.text()).toContain(NOT_SAVED)
        expect(box(page)).toBe("one, two, thr")
        expect(tags(page)).toEqual(["old"])
    })

    it("a tag too many, with the number a title can have", async () => {
        const full = Array.from({ length: 100 }, (_, n) => `tag ${n}`)
        const page = await openApp({ rows: [{ ...row, categories: full }] })
        await page.openTitle(row.id)
        await page.type(".detail-stack .tag-add input", "mine")
        await page.click("Add", ".detail-stack .tag-add")
        await wait(500)
        expect(page.text()).toContain("A title can have up to 100 tags.")
        expect(box(page)).toBe("mine")
        expect(tags(page)).toEqual(full)
    })

    it("a tag renamed on every title, which stops there and keeps the Library on the old name", async () => {
        const other = titleRow("b", { categories: ["old"], updatedAt: 2 })
        const page = await openApp({ rows: [row, other] })
        const { libraryPage } = await import("./ui/stores/library-page.svelte")
        libraryPage.categoryFilter = "old"
        page.answers["library:categories"] = async (request, real) =>
            request["mangaId"] === row.id ? fullDisk() : real()
        press(page.target.querySelector<HTMLElement>('[aria-label="Library tools"]')!)
        await wait(0)
        await page.click("Manage tags")
        await page.type('[aria-label="Rename old"]', "new", "change")
        await wait(500)
        expect(page.text()).toContain(NOT_SAVED)
        expect([(await page.stored(row.id))?.categories, (await page.stored(other.id))?.categories]).toEqual([
            ["old"],
            ["new"]
        ])
        expect(libraryPage.categoryFilter).toBe("old")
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

describe("a GitHub token", () => {
    async function save(answers = {}) {
        const page = await openApp({ section: "Data", answers })
        access.allow = true
        await page.click("Set up", '[data-service="gist"]')
        const field = '[aria-label="GitHub personal access token"]'
        await page.type(field, "made-up-token")
        const input = page.target.querySelector<HTMLInputElement>(field)!
        press(input.parentElement!.querySelector("button")!)
        await wait(500)
        return { ...page, input }
    }

    it("that could not be saved is told, and stays in its field", async () => {
        const page = await save({ "sync:config": fullDisk })
        expect(page.sent.filter(({ type }) => type === "sync:config")).toHaveLength(1)
        expect(page.target.querySelector("p.notice")?.textContent).toMatch(/full|space|could not be saved/i)
        expect(page.text()).not.toContain("Token saved.")
        expect(page.input.value).toBe("made-up-token")
    })

    it("that was saved is told too, and leaves its field", async () => {
        const page = await save()
        expect(page.text()).toContain("Token saved.")
        expect(page.input.value).toBe("")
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

describe("the Data page in Firefox, with AniList connected", () => {
    const WAITS = ["Nothing is sent to AniList until you allow it", "Waiting for Firefox to allow sending"]
    let allowed = false
    // Firefox tells every page of a change, whoever made it.
    let told: (() => void)[] = []
    const change = async (to: boolean) => {
        allowed = to
        for (const tell of told) tell()
    }
    beforeEach(() => {
        allowed = false
        told = []
        vi.stubEnv("BROWSER", "firefox")
        vi.stubEnv("FIREFOX", "true")
        vi.spyOn(browser.permissions, "contains").mockImplementation(async () => allowed)
        vi.spyOn(browser.permissions, "request").mockImplementation(async () => (allowed = true))
        vi.spyOn(browser.permissions.onAdded, "addListener").mockImplementation(tell => void told.push(tell as never))
    })
    afterEach(() => {
        vi.unstubAllEnvs()
        vi.restoreAllMocks()
    })

    it.each([
        ["with its button", (page: Awaited<ReturnType<typeof openApp>>) => page.click("Allow sending")],
        ["in Firefox's own settings", () => change(true)]
    ])("no longer says that sending waits once it is allowed %s", async (_where, allow) => {
        const page = await openApp({ rows: [titleRow("a", { lastReadChapterNumber: 1 })] })
        const { sendRuntimeMessage } = await import("./runtime")
        await sendRuntimeMessage({ type: "anilist:config", config: { token: "made-up", autoSync: true } })
        const { account } = await import("./ui/stores/account.svelte")
        await account.loadAniList()
        await page.goTo("Data")
        const said = () => WAITS.filter(text => page.text().includes(text))
        expect(said()).toEqual(WAITS)

        await allow(page)
        await wait(1_000)
        expect(said()).toEqual([])

        await change(false)
        await wait(1_000)
        expect(said()).toEqual(WAITS)
    })
})
