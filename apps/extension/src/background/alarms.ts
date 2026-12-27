import { getAccountProfile } from "../features/account-sync/account"
import { getAniListConfig, type AniListConfig } from "../features/anilist/anilist"
import { waitLeft } from "../features/anilist/round"
import { getCommunityProfile } from "../features/community/community"
import { selfUpdateAllowed } from "../features/self-update/self-update"
import { getSettings } from "../settings"
import { getSyncConfig } from "../features/data-sync/sync"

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

export async function configureUpdateAlarm(): Promise<void> {
    const settings = await getSettings()
    if (settings.updateIntervalMinutes > 0) {
        await ensureAlarm(updateAlarmName, settings.updateIntervalMinutes)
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
        await ensureAlarm(syncAlarmName, 60)
    } else {
        await browser.alarms.clear(syncAlarmName)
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
        await ensureAlarm(backupAlarmName, 24 * 60)
    } else {
        await browser.alarms.clear(backupAlarmName)
    }
}

export async function configureCommunityAlarm(): Promise<void> {
    const profile = await getCommunityProfile()
    if (profile.enabled && profile.userId) {
        await ensureAlarm(communityAlarmName, 60)
    } else {
        await browser.alarms.clear(communityAlarmName)
    }
}

export async function configureAccountAlarm(): Promise<void> {
    const profile = await getAccountProfile()
    if (profile.token && profile.autoSync && !profile.invalid) {
        await ensureAlarm(accountAlarmName, 30)
    } else {
        await browser.alarms.clear(accountAlarmName)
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
        await ensureAlarm(extensionUpdateAlarmName, EXTENSION_UPDATE_INTERVAL_HOURS * 60)
    } else {
        await browser.alarms.clear(extensionUpdateAlarmName)
    }
}

// The official/partner-site allowlist feed refreshes daily. Always on (no gate): the list is
// public and the panel + ranker depend on it being current. The baked default covers any gap.
export async function configureOfficialSitesAlarm(): Promise<void> {
    await ensureAlarm(officialSitesAlarmName, 24 * 60)
}

// Every 6h the alarm prunes the local events table, which every build keeps for the Stats page. The
// flush it also runs gates itself on the endpoint, the Settings toggle and, on Firefox, the browser's
// data permission.
export async function configureAnalyticsAlarm(): Promise<void> {
    await ensureAlarm(analyticsAlarmName, 6 * 60)
}
