import { describe, expect, it } from "vitest"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { rowsOf, startWorker, type SavedDevice } from "../test-support/whole-worker"

// Every update drops the alarms, and Firefox drops them whenever the browser closes. A new alarm waits a whole period,
// so a check that was due would come that much later, and never for a reader who closes Firefox sooner.

const load = () => import("../../entrypoints/background")
const DAY_MINUTES = 24 * 60
const CONTINUE = "check-manga-updates-continue"

type Alarm = { delayInMinutes?: number; periodInMinutes?: number }

function alarmClock() {
    const alarms = new Map<string, Alarm>()
    return {
        alarms,
        apis: {
            "alarms.get": async (name: string) => alarms.get(name),
            "alarms.create": async (name: string, info: Alarm) => void alarms.set(name, info),
            "alarms.clear": async (name: string) => alarms.delete(name)
        }
    }
}

async function openedAgain(starts: "update" | "browser start", interval: number, minutesLater: number) {
    const site = siteOf("plain", `due-${interval}-${minutesLater}`)
    const url = site.at(site.before[0]![0])
    const web = { page: webOf([site], () => site.before) }
    const old = await startWorker(load, web)
    await old.visit(url)
    await old.add(url)
    await old.ask({ type: "settings:update", settings: { updateIntervalMinutes: interval } })
    await old.check()
    const device = await old.save()
    const [{ id }] = rowsOf<{ id: string }>(device, "manga") as [{ id: string }]
    const checkedAt = (from: SavedDevice) => (from.storage["updateLastChecked"] as Record<string, number>)[id]!

    const { alarms, apis } = alarmClock()
    const later = { ...device, at: device.at + minutesLater * 60_000 }
    const worker = await startWorker(load, web, later, apis)
    if (starts === "update") await worker.updated()
    else await worker.tell("runtime.onStartup")
    const ring = async () => {
        await worker.tell("alarms.onAlarm", { name: CONTINUE })
        return checkedAt(await worker.save())
    }
    return { alarms, before: checkedAt(device), ring }
}

describe("a check that was due when the alarms were dropped", { timeout: 60_000 }, () => {
    it.each(["update", "browser start"] as const)("comes a minute after the %s, and only once", async starts => {
        const { alarms, before, ring } = await openedAgain(starts, DAY_MINUTES, DAY_MINUTES)
        expect(alarms.get(CONTINUE)).toEqual({ delayInMinutes: 1 })
        expect(alarms.get("check-manga-updates")).toEqual({ periodInMinutes: DAY_MINUTES })

        const first = await ring()
        expect(first).toBeGreaterThan(before)
        expect(await ring(), "the title is checked again at once").toBe(first)
    })

    it("asks for no title that is not due yet", async () => {
        const { before, ring } = await openedAgain("update", DAY_MINUTES, 60)
        expect(await ring()).toBe(before)
    })

    it("checks nothing when checks are off", async () => {
        const { alarms, before, ring } = await openedAgain("update", 0, 30 * DAY_MINUTES)
        expect(alarms.has("check-manga-updates")).toBe(false)
        expect(alarms.has(CONTINUE)).toBe(false)
        expect(await ring()).toBe(before)
    })
})
