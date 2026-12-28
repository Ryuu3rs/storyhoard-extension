import type { AccountProfile } from "../../features/account-sync/account"
import { plural, type AniListSyncState } from "../../features/data-sync/data-safety"
import {
    INVALID_REQUEST,
    readableError,
    RuntimeRequestError,
    safeParseRuntimeRequest,
    sendRuntimeMessage
} from "../../runtime"
import { leftOutText, strayText } from "../../features/data-sync/left-out"
import { requestSyncData, syncDataSupported } from "../../features/account-sync/sync-data-permission"

export const MALFORMED_LINK_TOKEN = "That doesn't look like a full link token. Copy it again from weeb.ltd/account."

// What the Link button says when linking fails: a token cut short when copied, one the site refused, or no
// answer from the site.
export function linkErrorMessage(cause: unknown): string {
    if (cause instanceof RuntimeRequestError && cause.code === INVALID_REQUEST) return MALFORMED_LINK_TOKEN
    return readableError(cause, "Could not link this device. Try again in a moment.")
}

// What a finished sync has to say when it did not carry the library over; undefined when it did.
function syncProblem(profile: AccountProfile): string | undefined {
    if (!profile.token) return "This device is not linked to a weeb.ltd account, so nothing was synced."
    if (profile.invalid) return "This link token was revoked on the site. Create a new one to re-link."
    if (profile.syncProblem === "permission")
        return "Firefox has not allowed StoryHoard to send your reading history, so nothing was synced."
    if (profile.syncProblem === "suspended")
        return "Your weeb.ltd account is suspended, so sync is paused. Your library here is safe."
    if (profile.syncProblem === "failed") return "Sync failed. It will try again on its own."
    return undefined
}

const FIELD_NAMES: Record<string, string> = {
    title: "name",
    normalizedTitle: "name",
    notes: "note",
    categories: "tags",
    genres: "genres",
    coverUrl: "cover"
}

// Names each value the account refused, so the reader knows what to shorten.
export function notTakenText(profile: AccountProfile | undefined): string {
    const refused = profile?.notTaken ?? []
    if (refused.length === 0) return ""
    const named = refused.map(({ title, field }) => {
        const signs = [...title]
        const short = signs.length > 60 ? `${signs.slice(0, 60).join("")}...` : title
        return `the ${FIELD_NAMES[field] ?? "address"} of "${short}"`
    })
    const more = profile?.notTakenMore ? ` and ${profile.notTakenMore} more` : ""
    return `Only on this device, because your account finds it too long or not valid: ${[...new Set(named)].join(", ")}${more}.`
}

export type SyncStatus = {
    hasToken: boolean
    gistId?: string
    autoSync: boolean
    lastPushedAt?: number
    lastPulledAt?: number
    heldBack?: boolean
}

export type AniListStatus = AniListSyncState & {
    hasToken: boolean
    autoSync: boolean
    syncMembership: boolean
    statusPush?: boolean
    statusPull?: boolean
    viewerName?: string
}

// The weeb.ltd account link, the GitHub Gist backup and AniList status, and the Scales wallet. The page loads them
// at start because the sidebar, the wallet chip and the Firefox sync banner show them everywhere.
class AccountStore {
    profile = $state<AccountProfile | undefined>()
    // The device token pasted on the account page, not the stored one.
    linkToken = $state("")
    busy = $state(false)
    message = $state("")
    nudgeDismissed = $state(false)
    syncStatus = $state<SyncStatus | undefined>()
    gistIdInput = $state("")
    gistBusy = $state(false)
    gistMessage = $state("")
    anilistStatus = $state<AniListStatus | undefined>()
    // On Firefox, account sync, the GitHub backup and AniList list sync send nothing until Firefox's
    // browsingActivity data permission is granted. Every click that turns one on asks for it first.
    syncDataGranted = $state(!import.meta.env.FIREFOX)
    // Firefox is too old to be asked, which is not the user saying no.
    syncDataUnsupported = $state(false)
    walletBalance = $state(0)

    readonly linked = $derived(Boolean(this.profile?.token))
    readonly syncInUse = $derived(
        this.linked || Boolean(this.syncStatus?.hasToken) || Boolean(this.anilistStatus?.hasToken)
    )
    readonly showSyncDataPrompt = $derived(Boolean(import.meta.env.FIREFOX) && this.syncInUse && !this.syncDataGranted)
    readonly notTaken = $derived(notTakenText(this.profile))
    // The Settings sign-in nudge is shown until the user links an account or dismisses it.
    readonly showNudge = $derived(!this.linked && !this.nudgeDismissed)

    async loadAccount(): Promise<void> {
        try {
            this.profile = await sendRuntimeMessage<AccountProfile>({ type: "account:status" })
        } catch {
            // account link optional
        }
        try {
            const stored = await browser.storage.local.get("accountNudgeDismissed")
            this.nudgeDismissed = stored["accountNudgeDismissed"] === true
        } catch {
            // default to showing the nudge
        }
    }

    // keepGistId: leave the Gist ID field alone (a background refresh while the user may be typing in it).
    async loadSync(keepGistId = false): Promise<void> {
        try {
            const status = await sendRuntimeMessage<SyncStatus>({ type: "sync:status" })
            this.syncStatus = status
            if (!keepGistId) this.gistIdInput = status.gistId ?? ""
        } catch {
            // sync optional
        }
    }

    async pushGist(): Promise<void> {
        const replace =
            "Your gist may hold a newer copy from another device. Push anyway and replace it? Pull first to keep what it holds."
        if (this.syncStatus?.heldBack && !confirm(replace)) return
        this.syncDataGranted = await requestSyncData()
        this.gistBusy = true
        this.gistMessage = ""
        try {
            const res = await sendRuntimeMessage<{ gistId: string }>({ type: "sync:push" })
            this.gistMessage = `Pushed to gist ${res.gistId}.`
            await this.loadSync()
        } catch (cause) {
            this.gistMessage = readableError(cause, "Push failed.")
        } finally {
            this.gistBusy = false
        }
    }

    // afterPull reloads what the pull changed (the library and its snapshots) while the gist still reads as busy.
    async pullGist(afterPull: () => Promise<void>): Promise<void> {
        this.gistBusy = true
        this.gistMessage = ""
        try {
            const res = await sendRuntimeMessage<{
                manga: number
                chapters: number
                skipped?: unknown[]
                leftOut?: number
                strays?: number
            }>({
                type: "sync:pull"
            })
            const skipped = res.skipped?.length ? ` ${res.skipped.length} skipped (invalid records).` : ""
            this.gistMessage = `Pulled ${res.manga} manga and ${res.chapters} chapters.${skipped}${leftOutText(res.leftOut)}${strayText(res.strays)}`
            await afterPull()
            await this.loadSync()
            if (this.syncStatus?.heldBack)
                this.gistMessage +=
                    " Auto-sync stays on hold, because not all of the gist could be read. Push to replace it."
        } catch (cause) {
            this.gistMessage = readableError(cause, "Pull failed.")
        } finally {
            this.gistBusy = false
        }
    }

    async loadAniList(): Promise<void> {
        try {
            this.anilistStatus = await sendRuntimeMessage<AniListStatus>({ type: "anilist:status" })
        } catch {
            // AniList sync optional
        }
    }

    // Scales = weeb.ltd reward coins: the live balance when an account is linked, and a plain 0 otherwise.
    async refreshWallet(): Promise<void> {
        if (!this.linked) {
            this.walletBalance = 0
            return
        }
        try {
            const res = await sendRuntimeMessage<{ linked: boolean; balance: number }>({ type: "account:wallet" })
            this.walletBalance = res.balance ?? 0
        } catch {
            this.walletBalance = 0
        }
    }

    // Dismissal persists so it never nags on every visit; the sidebar Sign-in button stays.
    dismissNudge(): void {
        this.nudgeDismissed = true
        void browser.storage.local.set({ accountNudgeDismissed: true })
    }

    async allowSyncData(): Promise<void> {
        this.syncDataGranted = await requestSyncData()
        this.syncDataUnsupported = !this.syncDataGranted && !(await syncDataSupported())
        if (!this.syncDataGranted) return
        if (this.linked) {
            this.profile = await sendRuntimeMessage<AccountProfile>({ type: "account:sync" }).catch(() => this.profile)
        }
    }

    async link(): Promise<void> {
        const token = this.linkToken.trim()
        if (!token) return
        if (!safeParseRuntimeRequest({ type: "account:link", token }).success) {
            this.message = MALFORMED_LINK_TOKEN
            return
        }
        this.syncDataGranted = await requestSyncData()
        this.busy = true
        this.message = ""
        try {
            const profile = await sendRuntimeMessage<AccountProfile>({ type: "account:link", token })
            this.profile = profile
            this.linkToken = ""
            // Another sync can still be on its way when the link is made, and the first one follows it.
            const first = profile.lastSyncAt ? "First sync done." : "The first sync is still running."
            const problem = syncProblem(profile)
            const next = profile.syncProblem === "permission" ? "Sync waits until Firefox allows it." : problem
            this.message =
                problem && (profile.invalid || !profile.token)
                    ? problem
                    : `Linked as ${profile.name ?? "your account"}. ${next ?? first}`
        } catch (cause) {
            this.message = linkErrorMessage(cause)
        } finally {
            this.busy = false
        }
    }

    async unlink(): Promise<void> {
        if (!confirm("Unlink this device from your weeb.ltd account? Your local library stays as it is.")) return
        try {
            this.profile = await sendRuntimeMessage<AccountProfile>({ type: "account:unlink" })
            this.message = "Unlinked."
        } catch (cause) {
            this.message = readableError(cause, "This device could not be unlinked. Try again in a moment.")
        }
    }

    // afterSync reloads what the sync changed (the library) while the account still reads as busy.
    async syncNow(afterSync: () => Promise<void>): Promise<void> {
        this.syncDataGranted = await requestSyncData()
        this.busy = true
        this.message = ""
        try {
            const profile = await sendRuntimeMessage<AccountProfile>({ type: "account:sync" })
            this.profile = profile
            this.message = syncProblem(profile) ?? `Synced ${plural(profile.itemCount ?? 0, "title", "titles")}.`
            await afterSync()
        } catch (cause) {
            this.message = readableError(cause, "Sync failed.")
        } finally {
            this.busy = false
        }
    }
}

export const account = new AccountStore()
