import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { startWorker } from "../test-support/whole-worker"

// The daily look for a new version of StoryHoard, begun by its alarm. Nobody asked for it, so it may not put away what
// an earlier look found before it has an answer, nor ask again too soon.

const load = () => import("../../entrypoints/background")
const MINUTE = 60_000
const HOUR = 60 * MINUTE

beforeEach(() => vi.stubEnv("BROWSER", "chrome"))
afterEach(() => vi.unstubAllEnvs())

describe("the daily look for a new version", { timeout: 60_000 }, () => {
    it.each([
        ["asks a day later, and keeps what an earlier look found when the network is away", 25 * HOUR, undefined, 1],
        ["asks at the next alarm, a day after the one that began the last look", 24 * HOUR - MINUTE, undefined, 1],
        ["asks nobody within a day", HOUR, undefined, 0],
        ["asks nobody within the hour after a look that failed", 25 * HOUR, MINUTE, 0]
    ])("%s", async (_name, foundAgo, failedAgo, asks) => {
        const worker = await startWorker(load, { page: () => undefined })
        const extensionUpdate = {
            available: true,
            latestVersion: "9.9.9",
            releaseUrl: "https://releases.example/9.9.9",
            checkedAt: Date.now() - foundAgo
        }
        const failed = failedAgo === undefined ? {} : { extensionUpdateFailedAt: Date.now() - failedAgo }
        await fakeBrowser.storage.local.set({ extensionUpdate, ...failed })
        const fetched = vi.fn(async () => Promise.reject(new TypeError("Failed to fetch")))
        vi.stubGlobal("fetch", fetched)

        await worker.tell("alarms.onAlarm", { name: "check-extension-update" })
        expect(fetched).toHaveBeenCalledTimes(asks)
        expect(await fakeBrowser.storage.local.get("extensionUpdate")).toEqual({ extensionUpdate })
    })
})
