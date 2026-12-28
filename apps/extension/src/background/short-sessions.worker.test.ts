import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { startFirefox } from "../test-support/fake-firefox"
import { moveClockTo } from "../test-support/skip-pauses"
import { rowsOf, type SavedDevice, type Web } from "../test-support/whole-worker"

// Firefox forgets every alarm when it closes. A job must still get its turn when no session is as long as its period,
// may not run again when it just did, and a start of the browser may not begin them all at once.

const load = () => import("../../entrypoints/background")
const MIN = 60_000
const DAY = 24 * 60 * MIN
const LONG = ["amr-daily-backup", "official-sites-refresh", "usage-analytics"]

type Alarm = { at: number; every?: number }
type Info = { delayInMinutes?: number; periodInMinutes?: number }
type Ring = { name: string; after: number }

const site = siteOf("plain", "short")
const web: Web = { page: webOf([site], () => site.before) }

beforeEach(() => vi.stubEnv("BROWSER", "firefox"))
afterEach(() => vi.unstubAllEnvs())

// One session of the browser, in which each alarm rings when it falls due.
async function session(device: SavedDevice, at: number, minutes: number, events = ["runtime.onStartup"], pages = web) {
    const alarms = new Map<string, Alarm>()
    const apis = {
        "alarms.get": async (name: string) => {
            const alarm = alarms.get(name)
            return alarm && { name, scheduledTime: alarm.at, periodInMinutes: alarm.every && alarm.every / MIN }
        },
        "alarms.create": async (name: string, { delayInMinutes, periodInMinutes }: Info) => {
            const every = periodInMinutes && periodInMinutes * MIN
            const rings = Date.now() + (delayInMinutes ?? periodInMinutes!) * MIN
            alarms.set(name, { at: rings, ...(every ? { every } : {}) })
        },
        "alarms.clear": async (name: string) => alarms.delete(name)
    }
    const told = events.map((event): [string] => [event])
    const worker = await startFirefox(load, pages, { device, at, apis }, ...told)
    const rings: Ring[] = []
    for (;;) {
        const [next] = [...alarms].sort(([, a], [, b]) => a.at - b.at)
        if (!next || next[1].at > at + minutes * MIN) break
        const [name, alarm] = next
        moveClockTo(Math.max(Date.now(), alarm.at))
        rings.push({ name, after: (alarm.at - at) / MIN })
        if (alarm.every) alarms.set(name, { at: Date.now() + alarm.every, every: alarm.every })
        else alarms.delete(name)
        await worker.tell("alarms.onAlarm", { name })
    }
    return { rings, device: await worker.save() }
}

async function withALibrary(): Promise<SavedDevice> {
    const worker = await startFirefox(load, web, {})
    const url = site.at(site.before[0]![0])
    await worker.visit(url)
    await worker.add(url)
    await worker.ask({ type: "settings:update", settings: { autoBackup: true } })
    return worker.save()
}

const times = (rings: Ring[], name: string) => rings.filter(ring => ring.name === name).length
const longOnes = (rings: Ring[]) => rings.filter(({ name }) => LONG.includes(name))

describe("Firefox sessions shorter than the period of a job", { timeout: 120_000 }, () => {
    it("run each long job every day, and make the safety copy", async () => {
        let device = await withALibrary()
        const start = device.at
        const rings: Ring[] = []
        for (let day = 1; day <= 5; day++) {
            // Not opened at the same minute every day.
            const run = await session(device, start + day * DAY + (day % 2) * 20 * MIN, 120)
            device = run.device
            rings.push(...run.rings)
        }
        for (const name of LONG) expect(times(rings, name), name).toBe(5)
        const reasons = rowsOf<{ reason: string }>(device, "backups").map(({ reason }) => reason)
        expect(reasons).toContain("auto")
    })

    it("of two minutes, a few times a day, run each long job once a day", async () => {
        const answered: Web = { ...web, api: () => ({ sites: [] }) }
        let device = await withALibrary()
        const start = device.at
        const rings: Ring[] = []
        for (let day = 1; day <= 3; day++) {
            for (const hour of [0, 1, 3]) {
                const run = await session(device, start + day * DAY + hour * 60 * MIN, 2, undefined, answered)
                device = run.device
                rings.push(...run.rings)
            }
        }
        for (const name of LONG) expect(times(rings, name), name).toBe(3)
    })

    it("do not begin all jobs at the start, and none again that just ran", async () => {
        const answered: Web = { ...web, api: () => ({ sites: [] }) }
        const device = await withALibrary()
        const first = await session(device, device.at + 2 * DAY, 10, undefined, answered)
        const late = longOnes(first.rings).map(({ after }) => after)
        expect(late).toHaveLength(LONG.length)
        expect(Math.min(...late)).toBeGreaterThanOrEqual(1)
        expect(Math.min(...late.slice(1).map((after, i) => after - late[i]!))).toBeGreaterThan(0.4)

        const again = await session(first.device, first.device.at + 20 * MIN, 10, undefined, answered)
        expect(longOnes(again.rings)).toEqual([])
    })

    it("try a job that failed again at the next start", async () => {
        const down: Web = { ...web, api: () => undefined }
        const device = await withALibrary()
        const first = await session(device, device.at + 2 * DAY, 10, undefined, down)
        const next = await session(first.device, first.device.at + 20 * MIN, 10, undefined, down)
        expect(longOnes(next.rings).map(({ name }) => name)).toEqual(["official-sites-refresh"])
    })

    it("check a title a minute after the start and then at every ring, hourly", async () => {
        const worker = await startFirefox(load, web, {})
        const url = site.at(site.before[0]![0])
        await worker.visit(url)
        await worker.add(url)
        await worker.ask({ type: "settings:update", settings: { updateIntervalMinutes: 60 } })
        const device = await worker.save()
        const asked = new Set<number>()
        const at = device.at + 2 * DAY
        const page = (address: string) => {
            asked.add(Math.round((Date.now() - at) / MIN))
            return web.page(address)
        }
        const first = await session(device, at, 5 * 60 + 5, undefined, { page })
        // At the start itself the genres are looked up.
        asked.delete(0)
        expect([...asked]).toEqual([1, 60, 120, 180, 240, 300])
        asked.clear()
        await session(first.device, at + 320 * MIN, 45, undefined, { page })
        // Opened again 20 minutes after a ring. Alarms are set in whole minutes, so it may be one later.
        expect(asked.size).toBe(1)
        expect([360, 361]).toContain([...asked][0])
    })
    it("arm the alarms of a background that starts without a word, as after being turned off and on", async () => {
        const device = await withALibrary()
        const { rings } = await session(device, device.at + 2 * DAY, 10, [])
        for (const name of LONG) expect(times(rings, name), name).toBe(1)
    })
})

describe("the first ring of a lost alarm", () => {
    const NOW = Date.UTC(2026, 11, 20, 12)
    const create = vi.fn(async (_name: string, _info: Info) => {})
    const at = (now: number) => void vi.spyOn(Date, "now").mockReturnValue(now)
    let alarms: typeof import("./alarms")

    beforeEach(async () => {
        at(NOW)
        fakeBrowser.reset()
        create.mockClear()
        const lost = { get: async () => undefined, create, clear: async () => true }
        vi.stubGlobal("browser", { ...fakeBrowser, alarms: lost })
        vi.resetModules()
        alarms = await import("./alarms")
        const { updateAccountProfile } = await import("../features/account-sync/account")
        const { updateCommunityProfile } = await import("../features/community/community")
        const { setSyncConfig } = await import("../features/data-sync/sync")
        await updateAccountProfile({ token: "t", autoSync: true })
        await updateCommunityProfile({ enabled: true, userId: "u" })
        await setSyncConfig({ token: "t", autoSync: true })
    })
    afterEach(() => vi.restoreAllMocks())

    const JOBS: [name: string, period: number, arm: () => Promise<void>][] = [
        ["account-sync", 30, () => alarms.configureAccountAlarm()],
        ["sync-push", 60, () => alarms.configureSyncAlarm()],
        ["community-sync", 60, () => alarms.configureCommunityAlarm()],
        ["usage-analytics", 360, () => alarms.configureAnalyticsAlarm()],
        ["amr-daily-backup", 1440, () => alarms.configureBackupAlarm(true)]
    ]
    const first = async (arm: () => Promise<void>) => {
        await arm()
        const { delayInMinutes, periodInMinutes } = create.mock.calls.at(-1)![1]
        return delayInMinutes ?? periodInMinutes!
    }

    it.each(JOBS)("%s", async (name, period, arm) => {
        expect(await first(arm), "never ran: a whole period").toBe(period)
        at(NOW + 10 * MIN)
        expect(await first(arm), "counts on over a restart").toBe(period - 10)
        at(NOW + 10 * DAY)
        const soon = await first(arm)
        expect(soon, "overdue").toBeGreaterThanOrEqual(1)
        expect(soon, "in a session of two minutes").toBeLessThan(2)
        await alarms.noteJobRun(name, NOW + 10 * DAY)
        expect(await first(arm), "just ran").toBe(period)
        await alarms.noteJobRun(name, NOW + 20 * DAY)
        expect(await first(arm), "noted by a clock that ran ahead").toBe(period)
    })

    it("counts from a sync by hand too", async () => {
        const { updateAccountProfile } = await import("../features/account-sync/account")
        await alarms.noteJobRun("account-sync", NOW - DAY)
        await updateAccountProfile({ lastSyncAt: NOW - 5 * MIN })
        expect(await first(() => alarms.configureAccountAlarm())).toBe(25)
    })

    it("counts from when a job is turned on again, not from its last run before that", async () => {
        const { setSyncConfig } = await import("../features/data-sync/sync")
        await alarms.noteJobRun("sync-push", NOW - 30 * DAY)
        await setSyncConfig({ autoSync: false, lastPushedAt: NOW - 30 * DAY })
        await alarms.configureSyncAlarm()
        await setSyncConfig({ autoSync: true })
        expect(await first(() => alarms.configureSyncAlarm())).toBe(60)
    })

    it("still sets the alarm when the disk is full", async () => {
        vi.spyOn(fakeBrowser.storage.local, "set").mockRejectedValue(new Error("QuotaExceeded"))
        expect(await first(() => alarms.configureBackupAlarm(true))).toBe(1440)
    })

    it("of the check for new chapters is when the next round is due", async () => {
        const settings = { updateIntervalMinutes: 720 }
        const begun = (start: number) => ({ settings, updateRounds: [{ from: start, start }] })
        await fakeBrowser.storage.local.set(begun(NOW - 700 * MIN))
        expect(await first(() => alarms.configureUpdateAlarm())).toBe(20)
        await fakeBrowser.storage.local.set(begun(NOW - DAY))
        expect(await first(() => alarms.configureUpdateAlarm()), "overdue: a check comes in a minute").toBe(720)
    })
})
