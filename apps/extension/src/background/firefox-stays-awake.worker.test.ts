import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { FIREFOX_STOPS_AFTER_MS, startFirefox, watchSilence } from "../test-support/fake-firefox"
import { quiet, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"
import type { LibraryManga } from "../core/db/database"

// Firefox stops the background 30 seconds after the last event or call to the browser, whatever it is doing. Every
// long piece of work is run here on the real background with nobody using the browser: it may never be that quiet
// before its last title, and it must be quiet once it has ended.

const load = () => import("../../entrypoints/background")
const DAY = 24 * 60 * 60_000
const TITLES = 40
const TITLE_CHAPTER = 10

// All on one host, which is asked every two seconds at most.
const sites = Array.from({ length: TITLES }, (_, n) => siteOf("plain", `awake-${n}`, "awake.example"))
const web = { page: webOf(sites, () => sites[0]!.before) }

const until = async (over: () => unknown): Promise<void> => {
    for (let looks = 0; !(await over()); looks++) {
        if (looks > 400) throw new Error("the work never ended")
        await quiet()
    }
}
const stored = async <T>(key: string) => (await fakeBrowser.storage.local.get(key))[key] as T | undefined

// AniList knows every title and has none on the reader's list, unless `listed`.
let pushed = 0
let listed = false
function anilist(): void {
    const others = globalThis.fetch
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
        const { hostname } = new URL(input instanceof Request ? input.url : String(input))
        if (hostname !== "graphql.anilist.co") return others(input as string, init)
        const { query } = JSON.parse(String(init?.body)) as { query: string }
        if (query.includes("mutation")) pushed++
        const data = query.includes("mutation")
            ? { SaveMediaListEntry: { id: 1 }, DeleteMediaListEntry: { deleted: true } }
            : { Media: { mediaListEntry: listed ? { id: 1 } : null }, Page: { media: [] }, Viewer: { name: "made-up" } }
        return new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } })
    })
}
const linkAniList = async (syncMembership = false) => {
    const { setAniListConfig } = await import("../features/anilist/anilist")
    await setAniListConfig({ token: "made-up", autoSync: true, syncMembership })
}
const finishedCheck = async () => {
    const progress = await stored<{ running: boolean; done: number; startedAt: number }>("updateProgress")
    return progress?.running === false && progress.done === TITLES
}
const allPushed = () => pushed === TITLES

let library: Promise<SavedDevice> | undefined
async function followed(): Promise<SavedDevice> {
    const worker = await startFirefox(load, web, {})
    for (const site of sites) {
        const url = site.at(site.before[0]![0])
        await worker.visit(url)
        await worker.add(url)
    }
    await worker.ask({ type: "settings:update", settings: { updateIntervalMinutes: 24 * 60 } })
    const device = await worker.save()
    // Known to AniList, and without the genres the pass after a start looks for.
    for (const { stores } of device.databases)
        for (const { name, rows } of stores)
            if (name === "manga")
                rows.forEach((row, n) =>
                    Object.assign(row as LibraryManga, { anilistId: n + 1, lastReadChapterNumber: TITLE_CHAPTER })
                )
    delete device.storage["updateProgress"]
    return device
}

beforeEach(() => {
    vi.stubEnv("BROWSER", "firefox")
    vi.spyOn(console, "error").mockImplementation(() => {})
    pushed = 0
    listed = false
})
afterEach(() => vi.unstubAllEnvs())

const started = async () => {
    const device = await (library ??= followed())
    const worker = await startFirefox(load, web, { device, at: device.at + 2 * DAY })
    anilist()
    return worker
}

const work: [string, (worker: WholeWorker) => Promise<unknown>, () => unknown][] = [
    ["a check that is due", worker => worker.tell("alarms.onAlarm", { name: "check-manga-updates" }), finishedCheck],
    ["a check started by hand", worker => worker.ask({ type: "updates:check" }), finishedCheck],
    [
        "an AniList sync that is due",
        async worker => {
            await linkAniList()
            await worker.tell("alarms.onAlarm", { name: "anilist-sync" })
        },
        allPushed
    ],
    [
        "an AniList sync started by hand",
        async worker => {
            await linkAniList()
            await worker.ask({ type: "anilist:sync" })
        },
        allPushed
    ],
    [
        "taking many removed titles off the AniList list",
        async worker => {
            listed = true
            await linkAniList(true)
            const { db } = await import("../core/db/database")
            for (const mangaId of await db.manga.toCollection().primaryKeys())
                await worker.ask({ type: "library:remove", mangaId })
        },
        allPushed
    ],
    [
        "the search for missing genres and covers",
        worker => worker.tell("runtime.onStartup"),
        async () => {
            const { db } = await import("../core/db/database")
            const looked = (row: LibraryManga) => (row.metadataUpdatedAt ?? 0) > Date.now() - DAY
            return (await db.manga.filter(looked).count()) === TITLES
        }
    ]
]

describe("in Firefox, with nobody using the browser", { timeout: 120_000 }, () => {
    it.each(work)("%s gets to its last title", async (_name, begin, over) => {
        const worker = await started()
        const from = Date.now()
        const silence = watchSilence()
        await begin(worker)
        await until(over)
        expect(Date.now() - from, "long enough to be stopped").toBeGreaterThan(FIREFOX_STOPS_AFTER_MS)
        expect(silence()).toBeLessThan(FIREFOX_STOPS_AFTER_MS)

        // Two minutes with nothing to do.
        for (let looks = 0; looks < 5; looks++) await quiet()
        const after = watchSilence()
        for (let looks = 0; looks < 25; looks++) await quiet()
        expect(after(), "kept awake for nothing").toBeGreaterThan(FIREFOX_STOPS_AFTER_MS)
    })

    it("work that hangs keeps the background awake for five minutes only, and then no update waiting", async () => {
        const reload = vi.fn()
        const worker = await startFirefox(load, web, { apis: { "runtime.reload": reload } })
        await worker.tell("runtime.onUpdateAvailable", { version: "9.9.9" })
        vi.stubGlobal("fetch", () => new Promise<Response>(() => {}))
        await worker.tell("alarms.onAlarm", { name: "official-sites-refresh" })

        const silence = watchSilence()
        for (let looks = 0; looks < 50; looks++) await quiet()
        expect(silence(), "it may still be answered").toBeLessThan(FIREFOX_STOPS_AFTER_MS)
        expect(await worker.ask({ type: "extension-update:install" })).toEqual({ started: false })

        for (let looks = 0; looks < 30; looks++) await quiet()
        const after = watchSilence()
        for (let looks = 0; looks < 25; looks++) await quiet()
        expect(after()).toBeGreaterThan(FIREFOX_STOPS_AFTER_MS)
        expect(await worker.ask({ type: "extension-update:install" })).toEqual({ started: true })
        expect(reload).toHaveBeenCalledTimes(1)
    })
})

describe("in Chromium", { timeout: 120_000 }, () => {
    it("nothing is called just to stay awake", async () => {
        vi.stubEnv("BROWSER", "chrome")
        const called = vi.fn(async () => ({ os: "win" }))
        const device = await (library ??= followed())
        const worker = await startFirefox(load, web, {
            device,
            at: device.at + 2 * DAY,
            apis: { "runtime.getPlatformInfo": called }
        })
        await worker.ask({ type: "updates:check" })
        await until(finishedCheck)
        expect(called).not.toHaveBeenCalled()
    })
})
