import { describe, expect, it } from "vitest"
import { aniListSyncText, dataSafety, whenText, type SafetyInput } from "./data-safety"

const NOW = new Date(2026, 10, 28, 15, 0).getTime()
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

function input(over: Partial<SafetyInput> = {}): SafetyInput {
    return {
        titles: 342,
        snapshots: { count: 5, newestAt: NOW - 6 * HOUR },
        autoBackup: true,
        account: { linked: false },
        gist: { hasToken: false, autoSync: false },
        anilist: { hasToken: false, autoSync: false },
        syncBlocked: false,
        ...over
    }
}

describe("whenText", () => {
    it("names today and yesterday, then days, then a date", () => {
        expect(whenText(NOW - HOUR, NOW)).toMatch(/^today, /)
        expect(whenText(NOW - 20 * HOUR, NOW)).toMatch(/^yesterday, /)
        expect(whenText(NOW - 3 * DAY, NOW)).toBe("3 days ago")
        expect(whenText(NOW - 30 * DAY, NOW)).not.toMatch(/ago|today|yesterday/)
        expect(whenText(undefined, NOW)).toBe("never")
    })

    it("never says 1 day ago for a time two calendar days back", () => {
        const justAfterMidnight = new Date(2026, 10, 28, 0, 30).getTime()
        const twoNightsBack = new Date(2026, 10, 26, 23, 0).getTime()
        expect(whenText(twoNightsBack, justAfterMidnight)).toBe("2 days ago")
    })
})

describe("this device", () => {
    it("is ok with snapshots and daily backup on", () => {
        const r = dataSafety(input(), NOW)
        expect(r.device.tone).toBe("ok")
        expect(r.device.value).toBe("5 snapshots")
        expect(r.device.detail).toMatch(/^Daily backup on\. Newest today, /)
    })

    it("warns with no snapshot", () => {
        const r = dataSafety(input({ snapshots: { count: 0 } }), NOW)
        expect(r.device.tone).toBe("warn")
        expect(r.device.value).toBe("No snapshot yet")
    })

    it("warns when daily backup is off, even with snapshots", () => {
        const r = dataSafety(input({ autoBackup: false }), NOW)
        expect(r.device.tone).toBe("warn")
        expect(r.device.detail).toMatch(/^Daily backup is off\./)
    })

    it("does not treat an old newest snapshot as stale (idle days skip the snapshot)", () => {
        const r = dataSafety(input({ snapshots: { count: 1, newestAt: NOW - 40 * DAY } }), NOW)
        expect(r.device.tone).toBe("ok")
        expect(r.device.value).toBe("1 snapshot")
    })
})

describe("cloud copy", () => {
    it("warns and says so plainly when nothing is set up", () => {
        const r = dataSafety(input(), NOW)
        expect(r.cloud).toMatchObject({ tone: "warn", value: "Not set up" })
        expect(r.headline).toBe("342 titles, backed up on this device only.")
        expect(r.summary).toMatch(/No copy off this device yet/)
    })

    it("is ok with a recent weeb.ltd sync", () => {
        const r = dataSafety(input({ account: { linked: true, lastSyncAt: NOW - HOUR } }), NOW)
        expect(r.cloud.tone).toBe("ok")
        expect(r.cloud.value).toMatch(/^weeb\.ltd, today, /)
        expect(r.headline).toBe("342 titles, backed up here and in the cloud.")
    })

    it("warns when the weeb.ltd link was revoked", () => {
        const r = dataSafety(input({ account: { linked: true, invalid: true, lastSyncAt: NOW - HOUR } }), NOW)
        expect(r.cloud).toMatchObject({ tone: "warn", value: "Link revoked" })
        expect(r.headline).toMatch(/cloud copy needs a look/)
    })

    it("warns when the last account sync failed", () => {
        const r = dataSafety(input({ account: { linked: true, problem: "failed", lastSyncAt: NOW - HOUR } }), NOW)
        expect(r.cloud).toMatchObject({ tone: "warn", value: "Last sync failed" })
    })

    it("warns when the account has not synced for days", () => {
        const r = dataSafety(input({ account: { linked: true, lastSyncAt: NOW - 3 * DAY } }), NOW)
        expect(r.cloud).toMatchObject({ tone: "warn", value: "Last copy 3 days ago" })
    })

    it("counts a gist pushed this week, and falls back to it when the account is stale", () => {
        const r = dataSafety(
            input({
                account: { linked: true, lastSyncAt: NOW - 5 * DAY },
                gist: { hasToken: true, autoSync: false, lastPushedAt: NOW - 20 * HOUR }
            }),
            NOW
        )
        expect(r.cloud.tone).toBe("ok")
        expect(r.cloud.value).toMatch(/^Gist, yesterday, /)
        expect(r.cloud.detail).toMatch(/Pushed by hand/)
    })

    it("warns on a gist last pushed over a week ago", () => {
        const r = dataSafety(input({ gist: { hasToken: true, autoSync: true, lastPushedAt: NOW - 9 * DAY } }), NOW)
        expect(r.cloud.tone).toBe("warn")
        expect(r.cloud.value).toMatch(/^Last push /)
    })

    it("says that a push waits for the reader, however recent the last one", () => {
        const gist = { hasToken: true, autoSync: true, lastPushedAt: NOW - HOUR, heldBack: true }
        const r = dataSafety(input({ gist }), NOW)
        expect(r.cloud).toMatchObject({ tone: "warn", value: "Gist push on hold" })
        expect(r.cloud.detail).toMatch(/another device.*Pull .* or push/)
        expect(r.services.gist).toBe("warn")
    })

    it("warns while Firefox holds the data permission, however recent the last sync", () => {
        const r = dataSafety(input({ account: { linked: true, lastSyncAt: NOW - HOUR }, syncBlocked: true }), NOW)
        expect(r.cloud).toMatchObject({ tone: "warn", value: "Waiting for Firefox" })
    })
})

describe("sync", () => {
    it("is idle, not a warning, without AniList", () => {
        expect(dataSafety(input(), NOW).sync).toMatchObject({ tone: "idle", value: "Off" })
    })

    it("is ok with auto-sync on and a recent run", () => {
        const r = dataSafety(input({ anilist: { hasToken: true, autoSync: true, lastSyncAt: NOW - 2 * HOUR } }), NOW)
        expect(r.sync.tone).toBe("ok")
        expect(r.sync.value).toMatch(/^AniList, today, /)
    })

    it("warns when auto-sync has not run for days", () => {
        const r = dataSafety(input({ anilist: { hasToken: true, autoSync: true, lastSyncAt: NOW - 3 * DAY } }), NOW)
        expect(r.sync.tone).toBe("warn")
    })

    it("warns when connected but never synced", () => {
        const r = dataSafety(input({ anilist: { hasToken: true, autoSync: true } }), NOW)
        expect(r.sync).toMatchObject({ tone: "warn", value: "Not synced yet" })
    })

    it("is idle when auto-sync is off by choice", () => {
        const r = dataSafety(input({ anilist: { hasToken: true, autoSync: false, lastSyncAt: NOW - 9 * DAY } }), NOW)
        expect(r.sync.tone).toBe("idle")
    })
})

describe("an AniList sync that is not done", () => {
    const LONG_AGO = NOW - 90 * DAY
    const round = { done: 312, total: 540, at: NOW - HOUR }
    const says = (state: Parameters<typeof aniListSyncText>[0]) => ({
        card: aniListSyncText(state, NOW),
        band: dataSafety(input({ anilist: { hasToken: true, autoSync: true, ...state } }), NOW).sync
    })

    it("says how far it is and that it goes on, not when the one before it ended", () => {
        const { card, band } = says({ round, lastSyncAt: LONG_AGO })
        expect(card).toBe("312 of 540 titles, goes on by itself")
        expect(band).toMatchObject({ tone: "idle", value: "312 of 540 titles" })
        expect(says({ round, problem: "limit" }).card).toBe(card)
    })

    it("says what keeps it from going on", () => {
        expect(says({ round, problem: "token" }).card).toMatch(/^312 of 540 titles, .*Connect again\.$/)
        expect(says({ round, problem: "token" }).band.tone).toBe("warn")
        expect(says({ round, problem: "offline" }).card).toMatch(/does not answer/)
        expect(says({ round, problem: "offline" }).band.tone).toBe("warn")
        expect(says({ round: { ...round, at: NOW - 3 * DAY } }).band.tone).toBe("warn")
    })

    it("says that Firefox has not allowed it, whether or not one was under way", () => {
        for (const state of [{ lastSyncAt: LONG_AGO }, { round }, {}]) {
            const { card, band } = says({ ...state, problem: "permission" })
            expect(card).toBe("Waiting for Firefox to allow sending")
            expect(band).toMatchObject({ tone: "warn", value: "Waiting for Firefox" })
        }
    })

    it("counts the titles that did not go through beside the time of a whole one", () => {
        expect(says({ lastSyncAt: NOW - HOUR, missed: 2 }).card).toMatch(/^today, .* \(2 titles did not go through\)$/)
        expect(says({ lastSyncAt: NOW - HOUR }).card).toBe(whenText(NOW - HOUR, NOW))
        expect(says({}).card).toBe("Not yet")
        expect(says({ missed: 1 }).card).toBe("Not yet (1 title did not go through)")
    })

    it("is not all well when titles did not go through", () => {
        for (const autoSync of [true, false]) {
            const anilist = { hasToken: true, autoSync, lastSyncAt: NOW - HOUR, missed: 2 }
            expect(dataSafety(input({ anilist }), NOW).sync).toEqual({
                tone: "warn",
                value: `AniList, ${whenText(NOW - HOUR, NOW)}`,
                detail: "2 titles did not go through. The next sync tries again."
            })
        }
        expect(says({ missed: 540 }).band).toMatchObject({
            tone: "warn",
            value: "Not synced yet",
            detail: "540 titles did not go through. The next sync tries again."
        })
    })
})

describe("headline", () => {
    it("handles an empty library", () => {
        expect(dataSafety(input({ titles: 0 }), NOW).headline).toBe("Your library is empty.")
    })

    it("uses the singular for one title", () => {
        expect(dataSafety(input({ titles: 1 }), NOW).headline).toBe("1 title, backed up on this device only.")
    })

    it("says no backup yet when neither place has one", () => {
        const r = dataSafety(input({ snapshots: { count: 0 } }), NOW)
        expect(r.headline).toBe("342 titles, with no backup yet.")
    })
})

describe("bad timestamps", () => {
    it("treats Infinity and NaN as never, not as fresh", () => {
        expect(whenText(Infinity, NOW)).toBe("never")
        expect(whenText(Number.NaN, NOW)).toBe("never")
        const r = dataSafety(
            input({
                account: { linked: true, lastSyncAt: Infinity },
                gist: { hasToken: true, autoSync: true, lastPushedAt: Infinity },
                anilist: { hasToken: true, autoSync: true, lastSyncAt: Infinity }
            }),
            NOW
        )
        expect(r.cloud.tone).toBe("warn")
        expect(r.sync.tone).toBe("warn")
        expect(`${r.cloud.value} ${r.cloud.detail} ${r.sync.value}`).not.toMatch(/Invalid Date/)
    })
})

describe("cloud set-up state", () => {
    it("is a field, so the headline does not depend on the label text", () => {
        expect(dataSafety(input(), NOW).cloud.setUp).toBe(false)
        const stale = dataSafety(input({ gist: { hasToken: true, autoSync: false } }), NOW)
        expect(stale.cloud.setUp).toBe(true)
        expect(stale.headline).toMatch(/cloud copy needs a look/)
    })
})

describe("service tones", () => {
    it("is off for a service that is not set up", () => {
        const r = dataSafety(input(), NOW)
        expect(r.services).toEqual({ account: "off", gist: "off", anilist: "off" })
    })

    it("flags a stale account even when a fresh gist keeps the cloud ok", () => {
        const r = dataSafety(
            input({
                account: { linked: true, lastSyncAt: NOW - 3 * DAY },
                gist: { hasToken: true, autoSync: false, lastPushedAt: NOW - HOUR }
            }),
            NOW
        )
        expect(r.cloud.tone).toBe("ok")
        expect(r.services.account).toBe("warn")
        expect(r.services.gist).toBe("ok")
    })

    it("flags every connected service while Firefox holds sync", () => {
        const r = dataSafety(
            input({
                account: { linked: true, lastSyncAt: NOW - HOUR },
                gist: { hasToken: true, autoSync: true, lastPushedAt: NOW - HOUR },
                anilist: { hasToken: true, autoSync: true, lastSyncAt: NOW - HOUR },
                syncBlocked: true
            }),
            NOW
        )
        expect(r.services).toEqual({ account: "warn", gist: "warn", anilist: "warn" })
    })

    it("is ok for a fresh account and a revoked one warns", () => {
        expect(dataSafety(input({ account: { linked: true, lastSyncAt: NOW - HOUR } }), NOW).services.account).toBe(
            "ok"
        )
        expect(
            dataSafety(input({ account: { linked: true, invalid: true, lastSyncAt: NOW - HOUR } }), NOW).services
                .account
        ).toBe("warn")
    })

    it("follows the sync place for AniList", () => {
        const r = dataSafety(input({ anilist: { hasToken: true, autoSync: false, lastSyncAt: NOW - 9 * DAY } }), NOW)
        expect(r.services.anilist).toBe("idle")
    })
})
