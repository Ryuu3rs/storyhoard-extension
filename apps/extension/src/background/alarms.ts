import { getAccountProfile } from "../features/account-sync/account"
import { getAniListConfig, type AniListConfig } from "../features/anilist/anilist"
import { waitLeft } from "../features/anilist/round"
import { getCommunityProfile } from "../features/community/community"
import { selfUpdateAllowed } from "../features/self-update/self-update"
import { getSettings } from "../settings"
import { getSyncConfig } from "../features/data-sync/sync"
import { ROUNDS_KEY, runningRound, type Rounds } from "../features/updates/update-schedule"

export const updateAlarmName = "check-manga-updates"
export const updateContinueAlarmName = "check-manga-updates-continue"
export const communityAlarmName = "community-sync"
export const syncAlarmName = "sync-push"
export const anilistAlarmName = "anilist-sync"
export const extensionUpdateAlarmName = "check-extension-update"
export const backupAlarmName = "amr-daily-backup"
export const accountAlarmName = "account-sync"
export const analyticsAlarmName = "usage-analytics"
export const officialSitesAlarmName = "official-sites-refresh"

export const EXTENSION_UPDATE_INTERVAL_HOURS = 24
export const GITHUB_RELEASES_URL = "https://api.github.com/repos/Ryuu3rs/storyhoard-extension/releases/latest"

// Create an alarm only when it is missing OR its period actually changed. Creating
// an alarm with an existing name resets its next-fire to now + period, so calling
// configure* on every onStartup/onInstalled (which fire far more often than a daily
// alarm's period) would let a browser restarted more often than the period run the
// long alarms forever without them ever firing. Skipping a healthy same-period alarm
// preserves its pending fire time, while still recovering a lost one and still
// re-applying a genuine interval change from a settings save. One planned while the
// clock was ahead lies more than a period away once the clock is right, and is made again. A new one first fires
// after `delayInMinutes`, or after a whole period.
async function ensureAlarm(name: string, periodInMinutes: number, delayInMinutes?: number): Promise<void> {
    // browser.alarms.get lets us avoid resetting a healthy same-period alarm's next
    // fire time on every startup. It's absent in some contexts (unit-test mock, older
    // polyfills); there we fall back to create (the prior always-recreate behaviour).
    const existing = await browser.alarms.get?.(name)
    const latest = Date.now() + (periodInMinutes + 1) * 60_000
    if (existing && existing.periodInMinutes === periodInMinutes && !(existing.scheduledTime > latest)) return
    await browser.alarms.create(name, {
        periodInMinutes,
        ...(delayInMinutes === undefined ? {} : { delayInMinutes })
    })
}

// When a job last ran. Firefox forgets every alarm when it closes, so one that starts over with a whole period at each
// start of the browser never rings for a reader whose sessions are shorter than that. A lost alarm therefore first rings
// a period after the last run, or `soonest` minutes from now when that is over. The jobs that wait for that lie nine
// seconds or more apart, so a start does not begin them all at once, and all within two minutes: some readers never have
// the browser open for longer.
const lastRunKey = (name: string) => `lastRun:${name}`

export async function noteJobRun(name: string, at: number): Promise<void> {
    await browser.storage.local.set({ [lastRunKey(name)]: at }).catch(() => {})
}

// `alsoAt`: when the reader last did the same by hand. A job that never ran counts from now, or is due when `atOnce`. A
// time that lies ahead was noted by a clock that was wrong.
async function ensureJob(
    name: string,
    periodInMinutes: number,
    soonest: number,
    { alsoAt = 0, atOnce = false }: { alsoAt?: number | undefined; atOnce?: boolean } = {}
): Promise<void> {
    const now = Date.now()
    const noted = (await browser.storage.local.get(lastRunKey(name)))[lastRunKey(name)]
    const known = typeof noted === "number" && noted <= now
    if (!known && !atOnce) await noteJobRun(name, now)
    const last = known ? Math.max(noted, alsoAt <= now ? alsoAt : 0) : atOnce ? 0 : now
    const left = Math.max(soonest, Math.ceil(periodInMinutes - (now - last) / 60_000))
    await ensureAlarm(name, periodInMinutes, left < periodInMinutes ? left : undefined)
}

// Turned on again later, the job counts from then.
async function stopJob(name: string): Promise<void> {
    await browser.alarms.clear(name)
    await browser.storage.local.remove(lastRunKey(name))
}

// Whether the browser lost the alarms. The one asked for is always on.
export const alarmsLost = async () => !(await browser.alarms.get?.(officialSitesAlarmName))

export async function configureUpdateAlarm(): Promise<void> {
    const { updateIntervalMinutes: minutes } = await getSettings()
    if (minutes > 0) {
        const rounds = (await browser.storage.local.get(ROUNDS_KEY))[ROUNDS_KEY] as Rounds | undefined
        const start = runningRound(rounds ?? [], Date.now(), minutes)
        const left = start && Math.max(1, Math.ceil(minutes - (Date.now() - start) / 60_000))
        await ensureAlarm(updateAlarmName, minutes, left)
    } else {
        await browser.alarms.clear(updateAlarmName)
        await browser.alarms.clear(updateContinueAlarmName)
    }
}

// A scheduled run that ran out of budget with titles still due asks for another run soon,
// instead of leaving them for the next full period.
export async function scheduleUpdateContinuation(): Promise<void> {
    await browser.alarms.create(updateContinueAlarmName, { delayInMinutes: 1 })
}

export async function configureSyncAlarm(): Promise<void> {
    const config = await getSyncConfig()
    if (config.autoSync && config.token) {
        await ensureJob(syncAlarmName, 60, 1.3, { alsoAt: config.lastPushedAt })
    } else {
        await stopJob(syncAlarmName)
    }
}

const ANILIST_PERIOD_MINUTES = 180

// How many minutes ago the last AniList sync went through the library. One that lies ahead was stamped by a clock
// that was wrong, and says nothing.
export function minutesSinceAniListSync({ lastSyncAt = 0, syncedFrom = 0 }: AniListConfig): number {
    const minutes = (Date.now() - Math.max(lastSyncAt, syncedFrom)) / 60_000
    return minutes < 0 ? Infinity : minutes
}

// A sync that still has titles to do goes on every minute, one started by hand too: the browser stops the background
// long before a big library is done. It waits longer when AniList asked for it or does not answer. `starting`: one is
// about to begin, and its alarm is there before its place is stored, so it is never left without one. Firefox forgets
// alarms when it is closed, so an automatic sync goes by the time of the last one, not by a period that starts over
// with every start of the browser.
export async function configureAniListAlarm(starting = false): Promise<void> {
    const config = await getAniListConfig()
    const { autoSync, token, round } = config
    if (token && (round || starting)) {
        const wait = round && !starting ? waitLeft(round) : 0
        const delayInMinutes = Math.max(1, Math.ceil(wait / 60_000))
        await browser.alarms.create(anilistAlarmName, { delayInMinutes, periodInMinutes: 1 })
    } else if (token && autoSync) {
        const left = Math.ceil(ANILIST_PERIOD_MINUTES - minutesSinceAniListSync(config))
        await ensureAlarm(anilistAlarmName, ANILIST_PERIOD_MINUTES, Math.max(1, left))
    } else {
        await browser.alarms.clear(anilistAlarmName)
    }
}

export async function configureBackupAlarm(enabled: boolean): Promise<void> {
    if (enabled) {
        await ensureJob(backupAlarmName, 24 * 60, 1)
    } else {
        await stopJob(backupAlarmName)
    }
}

export async function configureCommunityAlarm(): Promise<void> {
    const profile = await getCommunityProfile()
    if (profile.enabled && profile.userId) {
        await ensureJob(communityAlarmName, 60, 1.6, { alsoAt: profile.lastSyncAt })
    } else {
        await stopJob(communityAlarmName)
    }
}

export async function configureAccountAlarm(): Promise<void> {
    const profile = await getAccountProfile()
    if (profile.token && profile.autoSync && !profile.invalid) {
        await ensureJob(accountAlarmName, 30, 1.15, { alsoAt: profile.lastSyncAt })
    } else {
        await stopJob(accountAlarmName)
    }
}

// Those that read the accounts, which cannot be set while the protected store does not open. A healthy one is left as
// it is.
export async function configureAccountAlarms(): Promise<void> {
    await Promise.allSettled([
        configureSyncAlarm(),
        configureAniListAlarm(),
        configureCommunityAlarm(),
        configureAccountAlarm()
    ])
}

export async function configureExtensionUpdateAlarm(): Promise<void> {
    if (selfUpdateAllowed()) {
        await ensureJob(extensionUpdateAlarmName, EXTENSION_UPDATE_INTERVAL_HOURS * 60, 1.75)
    } else {
        await stopJob(extensionUpdateAlarmName)
    }
}

// The official/partner-site allowlist feed refreshes daily. Always on (no gate): the list is
// public and the panel + ranker depend on it being current. The baked default covers any gap.
export async function configureOfficialSitesAlarm(): Promise<void> {
    await ensureJob(officialSitesAlarmName, 24 * 60, 1.45, { atOnce: true })
}

// Every 6h the alarm prunes the local events table, which every build keeps for the Stats page. The
// flush it also runs gates itself on the endpoint, the Settings toggle and, on Firefox, the browser's
// data permission.
export async function configureAnalyticsAlarm(): Promise<void> {
    await ensureJob(analyticsAlarmName, 6 * 60, 1.9)
}
