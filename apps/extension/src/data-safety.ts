// The Data page's "is my library safe?" band. Three places, each ok, warn or idle, built only
// from state the app already has: on-device snapshots, the weeb.ltd account and gist pushes,
// and AniList. Kept pure so the rules can be tested without the page.

export type SafetyTone = "ok" | "warn" | "idle"

export type SafetyPlace = { tone: SafetyTone; value: string; detail: string }

export type SafetyInput = {
    titles: number
    snapshots: { count: number; newestAt?: number | undefined }
    autoBackup: boolean
    account: {
        linked: boolean
        invalid?: boolean | undefined
        problem?: "suspended" | "failed" | "permission" | undefined
        lastSyncAt?: number | undefined
    }
    gist: { hasToken: boolean; autoSync: boolean; lastPushedAt?: number | undefined }
    anilist: { hasToken: boolean; autoSync: boolean; lastSyncAt?: number | undefined }
    // Firefox has not granted the data permission, so no sync sends anything yet.
    syncBlocked: boolean
}

export type SafetyReport = {
    device: SafetyPlace
    cloud: SafetyPlace
    sync: SafetyPlace
    headline: string
    summary: string
}

const DAY = 24 * 60 * 60 * 1000
// The account syncs every 30 minutes, so two days without one means it has stopped.
const ACCOUNT_STALE = 2 * DAY
// A gist pushed by hand counts as a cloud copy for a week.
const GIST_STALE = 7 * DAY
// AniList auto-sync runs every few hours.
const ANILIST_STALE = 2 * DAY

function sameDay(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

// "today, 09:00", "yesterday, 22:15", "3 days ago", then a short date.
export function whenText(ts: number | undefined, now: number): string {
    if (!ts) return "never"
    const at = new Date(ts)
    const today = new Date(now)
    const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    if (sameDay(at, today)) return `today, ${time}`
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
    if (sameDay(at, yesterday)) return `yesterday, ${time}`
    const days = Math.floor((now - ts) / DAY)
    if (days >= 0 && days < 7) return `${Math.max(days, 2)} days ago`
    return at.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" })
}

function plural(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`
}

function devicePlace(input: SafetyInput, now: number): SafetyPlace {
    const { count, newestAt } = input.snapshots
    if (count === 0) {
        return {
            tone: "warn",
            value: "No snapshot yet",
            detail: input.autoBackup
                ? "Daily backup is on and takes one the next time your library changes."
                : "Daily backup is off. Back up to a file, or turn it on in Settings."
        }
    }
    const newest = `Newest ${whenText(newestAt, now)}.`
    if (!input.autoBackup) {
        return { tone: "warn", value: plural(count, "snapshot", "snapshots"), detail: `Daily backup is off. ${newest}` }
    }
    return { tone: "ok", value: plural(count, "snapshot", "snapshots"), detail: `Daily backup on. ${newest}` }
}

function cloudPlace(input: SafetyInput, now: number): SafetyPlace {
    const { account, gist } = input
    const accountFresh =
        account.linked &&
        !account.invalid &&
        !account.problem &&
        !input.syncBlocked &&
        account.lastSyncAt !== undefined &&
        account.lastSyncAt > 0 &&
        now - account.lastSyncAt < ACCOUNT_STALE
    const gistFresh =
        gist.hasToken &&
        !input.syncBlocked &&
        gist.lastPushedAt !== undefined &&
        gist.lastPushedAt > 0 &&
        now - gist.lastPushedAt < GIST_STALE
    if (accountFresh) {
        const also = gistFresh ? ` Gist pushed ${whenText(gist.lastPushedAt, now)}.` : ""
        return {
            tone: "ok",
            value: `weeb.ltd, ${whenText(account.lastSyncAt, now)}`,
            detail: `Your account keeps a copy and syncs it every 30 minutes.${also}`
        }
    }
    if (gistFresh) {
        return {
            tone: "ok",
            value: `Gist, ${whenText(gist.lastPushedAt, now)}`,
            detail: gist.autoSync
                ? "Pushed to your private gist every hour."
                : "Pushed by hand. Turn on auto-sync to keep it fresh."
        }
    }
    if (input.syncBlocked && (account.linked || gist.hasToken)) {
        return {
            tone: "warn",
            value: "Waiting for Firefox",
            detail: "Firefox has not allowed sending yet, so no cloud copy is kept."
        }
    }
    if (account.linked) {
        if (account.invalid) {
            return { tone: "warn", value: "Link revoked", detail: "Link this device to weeb.ltd again in Settings." }
        }
        if (account.problem === "suspended") {
            return { tone: "warn", value: "Account suspended", detail: "Sync to weeb.ltd is paused." }
        }
        if (account.problem === "failed") {
            return {
                tone: "warn",
                value: "Last sync failed",
                detail: `The weeb.ltd copy is from ${whenText(account.lastSyncAt, now)}. Try Sync now.`
            }
        }
        return {
            tone: "warn",
            value: account.lastSyncAt ? `Last copy ${whenText(account.lastSyncAt, now)}` : "Not synced yet",
            detail: "Your weeb.ltd account has not synced lately. Try Sync now."
        }
    }
    if (gist.hasToken) {
        return {
            tone: "warn",
            value: gist.lastPushedAt ? `Last push ${whenText(gist.lastPushedAt, now)}` : "Not pushed yet",
            detail: gist.autoSync ? "Auto-sync is on but has not pushed lately." : "Push to your gist to keep a copy."
        }
    }
    return {
        tone: "warn",
        value: "Not set up",
        detail: "A free weeb.ltd account keeps one for you, or push to a private gist."
    }
}

function syncPlace(input: SafetyInput, now: number): SafetyPlace {
    const { anilist } = input
    if (!anilist.hasToken) {
        return { tone: "idle", value: "Off", detail: "Connect AniList to keep your progress there too." }
    }
    if (input.syncBlocked) {
        return { tone: "warn", value: "Waiting for Firefox", detail: "Nothing is sent to AniList until you allow it." }
    }
    const last = anilist.lastSyncAt
    if (!last) {
        return { tone: "warn", value: "Not synced yet", detail: "Sync now to push your progress to AniList." }
    }
    const when = `AniList, ${whenText(last, now)}`
    if (!anilist.autoSync) {
        return { tone: "idle", value: when, detail: "Auto-sync is off. Progress goes over when you sync." }
    }
    if (now - last >= ANILIST_STALE) {
        return { tone: "warn", value: when, detail: "Auto-sync is on but has not run lately. Try Sync now." }
    }
    return { tone: "ok", value: when, detail: "Progress pushed every few hours." }
}

export function dataSafety(input: SafetyInput, now: number): SafetyReport {
    const device = devicePlace(input, now)
    const cloud = cloudPlace(input, now)
    const sync = syncPlace(input, now)
    const n = plural(input.titles, "title", "titles")
    let headline: string
    let summary: string
    if (input.titles === 0) {
        headline = "Your library is empty."
        summary = "Restore a backup or move from another reader to start."
    } else if (cloud.tone === "ok") {
        headline = device.tone === "ok" ? `${n}, backed up here and in the cloud.` : `${n}, with a copy in the cloud.`
        summary =
            device.tone === "ok"
                ? sync.tone === "warn"
                    ? "Your library is safe. AniList needs a look."
                    : "Everything is backed up. Nothing to do."
                : device.detail
    } else if (cloud.value === "Not set up") {
        headline = device.tone === "ok" ? `${n}, backed up on this device only.` : `${n}, with no backup yet.`
        summary = "No copy off this device yet. If this browser profile goes, so does the library."
    } else {
        headline = `${n}, but the cloud copy needs a look.`
        summary = cloud.detail
    }
    return { device, cloud, sync, headline, summary }
}
