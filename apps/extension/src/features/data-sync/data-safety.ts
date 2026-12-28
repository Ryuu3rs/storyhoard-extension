// The Data page's "is my library safe?" band. Three places, each ok, warn or idle, built only
// from state the app already has: on-device snapshots, the weeb.ltd account and gist pushes,
// and AniList. Kept pure so the rules can be tested without the page.

export type SafetyTone = "ok" | "warn" | "idle"

export type SafetyPlace = { tone: SafetyTone; value: string; detail: string }

// setUp: an account or gist is configured, whatever its state. The headline branches on it.
export type CloudPlace = SafetyPlace & { setUp: boolean }

// Per service card: "off" when the service is not set up.
export type ServiceTone = SafetyTone | "off"

// How far AniList list sync is. `round`: a sync that still has titles to do, `at` when it last finished one.
// `missed`: titles AniList refused in the last whole one, or gave no answer about.
export type AniListSyncState = {
    lastSyncAt?: number | undefined
    round?: { done: number; total: number; at: number } | undefined
    missed?: number | undefined
    problem?: "limit" | "offline" | "token" | "permission" | undefined
}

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
    gist: {
        hasToken: boolean
        autoSync: boolean
        lastPushedAt?: number | undefined
        heldBack?: boolean | undefined
    }
    anilist: { hasToken: boolean; autoSync: boolean } & AniListSyncState
    // Firefox has not granted the data permission, so no sync sends anything yet.
    syncBlocked: boolean
}

export type SafetyReport = {
    device: SafetyPlace
    cloud: CloudPlace
    sync: SafetyPlace
    services: { account: ServiceTone; gist: ServiceTone; anilist: ServiceTone }
    headline: string
    summary: string
}

export const GIST_HELD_BACK =
    "Your gist may hold a newer copy from another device, so auto-sync did not write over it. " +
    "Pull to add that copy here, or push to replace it."

const DAY = 24 * 60 * 60 * 1000
// The account syncs every 30 minutes, so two days without one means it has stopped.
const ACCOUNT_STALE = 2 * DAY
// A gist pushed by hand counts as a cloud copy for a week.
const GIST_STALE = 7 * DAY
// AniList auto-sync runs every few hours.
const ANILIST_STALE = 2 * DAY

// A stored time is usable only when it is a real, positive number (not 0, NaN or Infinity).
function valid(ts: number | undefined): ts is number {
    return typeof ts === "number" && Number.isFinite(ts) && ts > 0
}

function fresh(ts: number | undefined, now: number, limit: number): boolean {
    return valid(ts) && now - ts < limit
}

function sameDay(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

// "today, 09:00", "yesterday, 22:15", "3 days ago", then a short date.
export function whenText(ts: number | undefined, now: number): string {
    if (!valid(ts)) return "never"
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

export function plural(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`
}

function accountFresh(input: SafetyInput, now: number): boolean {
    const { account } = input
    return (
        account.linked &&
        !account.invalid &&
        !account.problem &&
        !input.syncBlocked &&
        fresh(account.lastSyncAt, now, ACCOUNT_STALE)
    )
}

function gistFresh(input: SafetyInput, now: number): boolean {
    const { hasToken, heldBack, lastPushedAt } = input.gist
    return hasToken && !heldBack && !input.syncBlocked && fresh(lastPushedAt, now, GIST_STALE)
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

function cloudPlace(input: SafetyInput, now: number): CloudPlace {
    const { account, gist } = input
    const setUp = account.linked || gist.hasToken
    if (accountFresh(input, now)) {
        const also = gistFresh(input, now) ? ` Gist pushed ${whenText(gist.lastPushedAt, now)}.` : ""
        return {
            setUp,
            tone: "ok",
            value: `weeb.ltd, ${whenText(account.lastSyncAt, now)}`,
            detail: `Your account keeps a copy and syncs it every 30 minutes.${also}`
        }
    }
    if (gistFresh(input, now)) {
        return {
            setUp,
            tone: "ok",
            value: `Gist, ${whenText(gist.lastPushedAt, now)}`,
            detail: gist.autoSync
                ? "Pushed to your private gist every hour."
                : "Pushed by hand. Turn on auto-sync to keep it fresh."
        }
    }
    if (input.syncBlocked && setUp) {
        return {
            setUp,
            tone: "warn",
            value: "Waiting for Firefox",
            detail: "Firefox has not allowed sending yet, so no cloud copy is kept."
        }
    }
    if (account.linked) {
        if (account.invalid) {
            return {
                setUp,
                tone: "warn",
                value: "Link revoked",
                detail: "Link this device to weeb.ltd again in Settings."
            }
        }
        if (account.problem === "suspended") {
            return { setUp, tone: "warn", value: "Account suspended", detail: "Sync to weeb.ltd is paused." }
        }
        if (account.problem === "failed") {
            return {
                setUp,
                tone: "warn",
                value: "Last sync failed",
                detail: `The weeb.ltd copy is from ${whenText(account.lastSyncAt, now)}. Try Sync now.`
            }
        }
        return {
            setUp,
            tone: "warn",
            value: valid(account.lastSyncAt) ? `Last copy ${whenText(account.lastSyncAt, now)}` : "Not synced yet",
            detail: "Your weeb.ltd account has not synced lately. Try Sync now."
        }
    }
    if (gist.hasToken && gist.heldBack) {
        return { setUp, tone: "warn", value: "Gist push on hold", detail: GIST_HELD_BACK }
    }
    if (gist.hasToken) {
        return {
            setUp,
            tone: "warn",
            value: valid(gist.lastPushedAt) ? `Last push ${whenText(gist.lastPushedAt, now)}` : "Not pushed yet",
            detail: gist.autoSync ? "Auto-sync is on but has not pushed lately." : "Push to your gist to keep a copy."
        }
    }
    return {
        setUp,
        tone: "warn",
        value: "Not set up",
        detail: "A free weeb.ltd account keeps one for you, or push to a private gist."
    }
}

// What the AniList card says of the last sync. One with titles left says how far it is, never that it is done.
export function aniListSyncText(state: AniListSyncState, now: number): string {
    const { round, missed, problem, lastSyncAt } = state
    if (problem === "permission") return "Waiting for Firefox to allow sending"
    if (round) {
        const far = `${round.done} of ${plural(round.total, "title", "titles")}`
        if (problem === "token") return `${far}, then AniList refused the sign-in. Connect again.`
        if (problem === "offline") return `${far}. AniList does not answer, so it tries again by itself.`
        return `${far}, goes on by itself`
    }
    const last = valid(lastSyncAt) ? whenText(lastSyncAt, now) : "Not yet"
    return missed ? `${last} (${plural(missed, "title", "titles")} did not go through)` : last
}

function syncPlace(input: SafetyInput, now: number): SafetyPlace {
    const { anilist } = input
    if (!anilist.hasToken) {
        return { tone: "idle", value: "Off", detail: "Connect AniList to keep your progress there too." }
    }
    if (input.syncBlocked || anilist.problem === "permission") {
        return { tone: "warn", value: "Waiting for Firefox", detail: "Nothing is sent to AniList until you allow it." }
    }
    const last = anilist.lastSyncAt
    const { round, problem, missed } = anilist
    if (round) {
        const value = `${round.done} of ${plural(round.total, "title", "titles")}`
        if (problem === "token") {
            return { tone: "warn", value, detail: "AniList refused the sign-in. Connect it again below." }
        }
        if (problem === "offline") {
            return { tone: "warn", value, detail: "AniList does not answer. The sync tries again by itself." }
        }
        if (!fresh(round.at, now, ANILIST_STALE)) {
            return { tone: "warn", value, detail: "The sync has not gone on lately. Try Sync now." }
        }
        return { tone: "idle", value, detail: "Syncing with AniList in parts. It goes on by itself." }
    }
    const when = valid(last) ? `AniList, ${whenText(last, now)}` : "Not synced yet"
    if (missed) {
        const detail = `${plural(missed, "title", "titles")} did not go through. The next sync tries again.`
        return { tone: "warn", value: when, detail }
    }
    if (!valid(last)) {
        return { tone: "warn", value: when, detail: "Sync now to push your progress to AniList." }
    }
    if (!anilist.autoSync) {
        return { tone: "idle", value: when, detail: "Auto-sync is off. Progress goes over when you sync." }
    }
    if (!fresh(last, now, ANILIST_STALE)) {
        return { tone: "warn", value: when, detail: "Auto-sync is on but has not run lately. Try Sync now." }
    }
    return { tone: "ok", value: when, detail: "Progress pushed every few hours." }
}

export function dataSafety(input: SafetyInput, now: number): SafetyReport {
    const device = devicePlace(input, now)
    const cloud = cloudPlace(input, now)
    const sync = syncPlace(input, now)
    const services = {
        account: !input.account.linked ? "off" : accountFresh(input, now) ? "ok" : "warn",
        gist: !input.gist.hasToken ? "off" : gistFresh(input, now) ? "ok" : "warn",
        anilist: input.anilist.hasToken ? sync.tone : "off"
    } satisfies SafetyReport["services"]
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
    } else if (!cloud.setUp) {
        headline = device.tone === "ok" ? `${n}, backed up on this device only.` : `${n}, with no backup yet.`
        summary = "No copy off this device yet. If this browser profile goes, so does the library."
    } else {
        headline = `${n}, but the cloud copy needs a look.`
        summary = cloud.detail
    }
    return { device, cloud, sync, services, headline, summary }
}
