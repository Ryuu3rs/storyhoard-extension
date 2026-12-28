import { getProtected, setProtected } from "../../core/protected-store"

const INSTALL_KEY = "installId"

// The privacy-policy / consent version this build asks users to agree to. Bump it when the
// policy materially changes so the client re-prompts and the server re-stamps. Must match
// CURRENT_CONSENT_VERSION on the community server.
export const CONSENT_VERSION = 1

// Injected at build time from .env locally and from the VITE_COMMUNITY_API_URL repo
// variable in CI (see .github/workflows/release-please.yml) - never hardcoded in source.
const COMMUNITY_API_BASE = (import.meta.env.VITE_COMMUNITY_API_URL as string | undefined) ?? ""

// True only when a base URL was baked into this build. When false, every network call
// would resolve against the extension's own origin and fail with an opaque
// "NetworkError when attempting to fetch resource"; callers should surface a clear
// "not configured in this build" state instead of letting the raw fetch throw.
export const communityConfigured = COMMUNITY_API_BASE.length > 0

// The community server identifies a member by the id and secret in the request, never by a cookie.
const send = (url: string, init: RequestInit = {}) => fetch(url, { ...init, credentials: "omit" })

function assertCommunityConfigured() {
    if (!COMMUNITY_API_BASE) {
        throw new Error("The community server is not configured in this build.")
    }
}

export type CommunityRecommendation = {
    title: string
    sourceId: string
}

export type LeaderboardEntry = {
    rank: number
    username: string
    chaptersWeek: number
}

export type CommunityStats = {
    leaderboard: LeaderboardEntry[]
    trendingManga: Array<{ title: string; sourceId: string; count: number }>
    topGenres: Array<{ genre: string; count: number }>
    topRated: Array<{ title: string; avgRating: number; ratingCount: number }>
    totalUsers: number
}

export type CommunityMangaStats = {
    avgRating: number | null
    ratingCount: number
    readerCount: number
}

export type CommunityProfile = {
    enabled: boolean
    username: string
    userId: string
    // Proves this device owns userId. Empty until the server has issued one.
    secret: string
    lastSyncAt: number
    communityRank: number | null
    recommendations: CommunityRecommendation[]
    newAchievements: string[]
    communityStats: CommunityStats | null
    // The consent-card version the user agreed to (0 = never agreed). When this is below
    // CONSENT_VERSION the client re-prompts before sending anything.
    consentVersion: number
    // When they agreed, epoch ms. 0 if never.
    consentAt: number
    // True once the user has explicitly tapped "Disable" on the consent card, so it is not
    // shown again (they re-enable from Settings). Distinct from "never seen it" (both leave
    // enabled false), so a first-run user still gets the card exactly once.
    declined: boolean
}

const defaultProfile: CommunityProfile = {
    // Opt-IN: reading activity (titles/genres/dates) must not leave the device until the
    // user explicitly enables community features. Was opt-out, which auto-registered and
    // uploaded history with no consent. Existing users keep their stored setting.
    enabled: false,
    username: "",
    userId: "",
    secret: "",
    lastSyncAt: 0,
    communityRank: null,
    recommendations: [],
    newAchievements: [],
    communityStats: null,
    consentVersion: 0,
    consentAt: 0,
    declined: false
}

// What community features send, in Firefox's data-collection categories (all optional in the manifest):
// reading activity (browsingActivity), the install id and version (technicalAndInteraction) and the
// username (personallyIdentifyingInfo). The opt-in asks Firefox for them, and nothing is sent without them.
export const COMMUNITY_DATA_CATEGORIES = ["browsingActivity", "technicalAndInteraction", "personallyIdentifyingInfo"]
export const COMMUNITY_DATA_PERMISSION = { data_collection: COMMUNITY_DATA_CATEGORIES } as never
// Shared with usage analytics; the other two categories only community features use.
const USAGE_CATEGORY = "technicalAndInteraction"
const SYNC_CATEGORY = "browsingActivity"

// Firefox: the community categories that turning community on added (the user did not hold them before),
// so turning it off gives back exactly those.
const COMMUNITY_ADDED_KEY = "communityAddedData"
// Firefox: set when the user chose usage analytics themselves (granted at install, or switched on in
// Settings). Only then does technicalAndInteraction count as theirs rather than community's.
const USAGE_DATA_CHOSEN_KEY = "usageDataChosen"

async function storedList(key: string): Promise<string[] | undefined> {
    const value = (await browser.storage.local.get(key))[key]
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined
}

export async function communityAddedData(): Promise<string[] | undefined> {
    return storedList(COMMUNITY_ADDED_KEY)
}

export async function usageDataChosen(): Promise<boolean> {
    return (await browser.storage.local.get(USAGE_DATA_CHOSEN_KEY))[USAGE_DATA_CHOSEN_KEY] === true
}

// The community categories Firefox holds right now. Read ahead of a click, because the permission request
// has to be the first call in the click handler.
export async function heldCommunityData(): Promise<string[]> {
    const held: string[] = []
    for (const category of COMMUNITY_DATA_CATEGORIES) {
        try {
            if (await browser.permissions.contains({ data_collection: [category] } as never)) held.push(category)
        } catch {
            // not held
        }
    }
    return held
}

// After Firefox granted the community categories: record the ones community added. A category the user held
// before, or usage data they chose themselves, is theirs and is never given back by community. olderOptIn: the
// user had turned community on in an older build, which asked for the categories it held then, so those are
// community's too.
export async function noteCommunityDataAdded(heldBefore: readonly string[], olderOptIn = false): Promise<void> {
    const chosen = await usageDataChosen()
    const theirs = olderOptIn ? [] : heldBefore
    const added = COMMUNITY_DATA_CATEGORIES.filter(
        category => !theirs.includes(category) && !(chosen && category === USAGE_CATEGORY)
    )
    const recorded = (await communityAddedData()) ?? []
    await browser.storage.local.set({ [COMMUNITY_ADDED_KEY]: [...new Set([...recorded, ...added])] })
}

// Turning community off on Firefox: give back what community added. With no record (community was turned on
// by an older build), every community category goes, technicalAndInteraction included unless the user chose
// usage analytics themselves, so analytics never keeps running on a grant they did not give for it.
// browsingActivity stays while account sync, the GitHub backup or AniList list sync still sends with it.
export async function releaseCommunityData(syncInUse = false): Promise<void> {
    const recorded = await communityAddedData()
    const release = (
        recorded ??
        ((await usageDataChosen())
            ? COMMUNITY_DATA_CATEGORIES.filter(category => category !== USAGE_CATEGORY)
            : COMMUNITY_DATA_CATEGORIES)
    ).filter(category => !(syncInUse && category === SYNC_CATEGORY))
    if (release.length > 0) {
        try {
            await browser.permissions.remove({ data_collection: release } as never)
        } catch {
            // best effort: Firefox keeps the grant, and the checks below still read it
        }
    }
    await browser.storage.local.remove(COMMUNITY_ADDED_KEY)
}

// The user switched usage analytics on (granted) or off in Settings. On: technicalAndInteraction is now
// theirs, so community no longer gives it back. Off while community still needs it: the grant stays for
// community, and goes with it. Returns whether the grant should be removed now.
export async function noteUsageDataChoice(chosen: boolean, communityOn: boolean): Promise<boolean> {
    const recorded = (await communityAddedData()) ?? []
    if (chosen) {
        await browser.storage.local.set({
            [USAGE_DATA_CHOSEN_KEY]: true,
            [COMMUNITY_ADDED_KEY]: recorded.filter(category => category !== USAGE_CATEGORY)
        })
        return false
    }
    await browser.storage.local.set({ [USAGE_DATA_CHOSEN_KEY]: false })
    if (!communityOn) return true
    await browser.storage.local.set({ [COMMUNITY_ADDED_KEY]: [...new Set([...recorded, USAGE_CATEGORY])] })
    return false
}

// A fresh Firefox install: the optional data the user ticked at install is their own choice.
export async function noteInstallDataChoice(): Promise<void> {
    try {
        if (await browser.permissions.contains({ data_collection: [USAGE_CATEGORY] } as never)) {
            await browser.storage.local.set({ [USAGE_DATA_CHOSEN_KEY]: true })
        }
    } catch {
        // nothing chosen
    }
}

// True while technicalAndInteraction is held only because community features asked for it. With no record,
// a community opt-in from an older build (which asked for it) counts as the reason, unless the user chose
// usage analytics themselves.
export async function usageDataHeldForCommunityOnly(): Promise<boolean> {
    const recorded = await communityAddedData()
    if (recorded) return recorded.includes(USAGE_CATEGORY)
    if (await usageDataChosen()) return false
    return (await getCommunityProfile()).enabled
}

function consentCurrent(profile: Pick<CommunityProfile, "consentVersion">): boolean {
    return profile.consentVersion >= CONSENT_VERSION
}

// True when the user opted in on the current consent card and, on Firefox, the browser's data permission
// allows the upload too. An opt-in from before the card sends nothing until the card is accepted.
export async function communityAllowed(
    profile: Pick<CommunityProfile, "enabled" | "consentVersion">
): Promise<boolean> {
    if (!profile.enabled || !consentCurrent(profile)) return false
    if (import.meta.env.BROWSER !== "firefox") return true
    try {
        return await browser.permissions.contains(COMMUNITY_DATA_PERMISSION)
    } catch {
        return false
    }
}

// What Settings shows. `enabled` is whether community data is actually sent: on Firefox a user who opted in
// on an older build may lack a category this build needs, and then the toggle reads off and
// `needsPermission` offers to ask Firefox again, instead of showing on while nothing is sent. An opt-in from
// before the current consent card reads off with `needsConsent`, and the card asks again.
export type CommunityStatus = CommunityProfile & { allowed: boolean; needsPermission: boolean; needsConsent: boolean }

// The stored opt-in behind a status: on while sending, and also while paused for Firefox's permission or the
// consent card.
export function communityOptedIn(
    status: Partial<Pick<CommunityStatus, "allowed" | "needsPermission" | "needsConsent">> | null | undefined
) {
    return status?.allowed === true || status?.needsPermission === true || status?.needsConsent === true
}

export async function communityStatusOf(profile: CommunityProfile): Promise<CommunityStatus> {
    const allowed = await communityAllowed(profile)
    const needsConsent = profile.enabled && !consentCurrent(profile)
    return {
        ...profile,
        enabled: allowed,
        allowed,
        needsPermission: profile.enabled && !needsConsent && !allowed,
        needsConsent
    }
}

export async function getCommunityProfile(): Promise<CommunityProfile> {
    return { ...defaultProfile, ...(await getProtected<Partial<CommunityProfile>>("community")) }
}

export async function updateCommunityProfile(patch: Partial<CommunityProfile>): Promise<CommunityProfile> {
    const profile = { ...(await getCommunityProfile()), ...patch }
    await setProtected("community", profile)
    return profile
}

export type CommunityEvent = {
    type: "chapter_read"
    sourceId: string
    mangaTitle: string
    genres: string[]
    date: string
    // Chapter number, or a short hash of the chapter id when the source has no numbering.
    chapter?: string
}

// Silent auto-registration uses a generic, clearly-anonymous handle - never
// anything that could pass for a real username someone chose deliberately.
export function generateAnonymousUsername(): string {
    return `Reader${1000 + Math.floor(Math.random() * 9000)}`
}

export class CommunityAuthError extends Error {}

function withSecret(secret: string): Record<string, string> {
    return { "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }
}

// Swaps an id from before secrets existed for a secret, once.
export async function apiClaim(userId: string): Promise<{ secret: string }> {
    assertCommunityConfigured()
    const res = await send(`${COMMUNITY_API_BASE}/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId })
    })
    if (!res.ok) throw new Error(`Claim failed: ${res.status}`)
    return res.json() as Promise<{ secret: string }>
}

export async function apiRegister(username: string): Promise<{ userId: string; secret?: string }> {
    assertCommunityConfigured()
    const res = await send(`${COMMUNITY_API_BASE}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Consent is declared to the server, which refuses to register (and so to collect
        // anything) without the current version. installId links this install to the account
        // for the install dashboard.
        body: JSON.stringify({ username, consentVersion: CONSENT_VERSION, installId: await getInstallId() })
    })
    if (!res.ok) {
        const body = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string }
        throw new Error(body.error ?? `Registration failed: ${res.status}`)
    }
    return res.json() as Promise<{ userId: string; secret?: string }>
}

// A random, anonymous per-install id (not a user identifier). Generated once and kept in
// storage.local; a reinstall/clear makes a new one, which is the honest way to count installs.
// Deliberately NOT included in the export/backup envelope so restoring a backup on a new
// machine does not carry the old install's id (that would undercount installs).
export async function getInstallId(): Promise<string> {
    const stored = await browser.storage.local.get(INSTALL_KEY)
    const existing = stored[INSTALL_KEY] as string | undefined
    if (existing) return existing
    const id = crypto.randomUUID()
    await browser.storage.local.set({ [INSTALL_KEY]: id })
    return id
}

// Anonymous install/active ping. Fire-and-forget from the background; caller gates on consent.
export async function apiPing(browserName: string, version: string): Promise<void> {
    assertCommunityConfigured()
    await send(`${COMMUNITY_API_BASE}/ping`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ installId: await getInstallId(), browser: browserName, version })
    })
}

export type Announcement = {
    id: string
    title: string
    body: string
    level: string
    startsAt: number
    endsAt: number | null
    createdAt: number
}

// Owner broadcast messages for this build's browser/version. A read-only fetch (like an
// update check) - it sends no user data beyond the anonymous browser/version filter, so it
// runs regardless of the community consent toggle, only gated on the server being configured.
export async function apiGetAnnouncements(browserName: string, version: string): Promise<Announcement[]> {
    if (!communityConfigured) return []
    const url = `${COMMUNITY_API_BASE}/announcements?browser=${encodeURIComponent(browserName)}&version=${encodeURIComponent(version)}`
    const res = await send(url)
    if (!res.ok) throw new Error(`Announcements fetch failed: ${res.status}`)
    const data = (await res.json()) as { announcements?: unknown } | null
    return parseAnnouncements(data?.announcements)
}

const finiteOr = <T>(v: unknown, fallback: T): number | T =>
    typeof v === "number" && Number.isFinite(v) ? v : fallback
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

// The app keys its announcement list by id, so a non-list, an entry without a string id or text,
// or a repeated id is dropped here rather than breaking the page render.
export function parseAnnouncements(raw: unknown): Announcement[] {
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const out: Announcement[] = []
    for (const a of raw) {
        if (!isRecord(a)) continue
        const { id, title, body, level } = a
        if (typeof id !== "string" || !id || seen.has(id)) continue
        if (typeof title !== "string" || typeof body !== "string") continue
        seen.add(id)
        out.push({
            id,
            title,
            body,
            level: typeof level === "string" ? level : "info",
            startsAt: finiteOr(a["startsAt"], 0),
            endsAt: finiteOr(a["endsAt"], null),
            createdAt: finiteOr(a["createdAt"], 0)
        })
    }
    return out
}

function parseCommunityStats(raw: unknown): CommunityStats {
    const r = isRecord(raw) ? raw : {}
    const records = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : [])
    return {
        leaderboard: records(r["leaderboard"]) as LeaderboardEntry[],
        trendingManga: records(r["trendingManga"]).flatMap(t =>
            typeof t["title"] === "string" && t["title"]
                ? [{ title: t["title"], sourceId: String(t["sourceId"] ?? ""), count: finiteOr(t["count"], 0) }]
                : []
        ),
        topGenres: records(r["topGenres"]).flatMap(g =>
            typeof g["genre"] === "string" ? [{ genre: g["genre"], count: finiteOr(g["count"], 0) }] : []
        ),
        topRated: records(r["topRated"]).flatMap(t =>
            typeof t["title"] === "string"
                ? [
                      {
                          title: t["title"],
                          avgRating: finiteOr(t["avgRating"], 0),
                          ratingCount: finiteOr(t["ratingCount"], 0)
                      }
                  ]
                : []
        ),
        totalUsers: finiteOr(r["totalUsers"], 0)
    }
}

// GDPR erasure: delete all of this user's community data from the server.
export async function apiDeleteMe(userId: string, secret = ""): Promise<void> {
    assertCommunityConfigured()
    const res = await send(`${COMMUNITY_API_BASE}/me`, {
        method: "DELETE",
        headers: withSecret(secret),
        body: JSON.stringify({ userId })
    })
    if (!res.ok) throw new Error(`Data deletion failed: ${res.status}`)
}

// The server stores at most 500 events per POST (index.ts .slice(0, 500)). Sending more in
// one request silently dropped the overflow while the caller still advanced its sync
// watermark - permanently losing events 501+ on the first sync of an established library.
// Chunk at the same size so every event is stored; the final chunk's response carries the
// up-to-date rank/achievements/recommendations. A mid-run failure throws before the caller
// advances the watermark, so the next sync re-sends everything (the server dedups).
const EVENT_CHUNK = 500

export async function apiSyncEvents(
    userId: string,
    events: CommunityEvent[],
    secret = ""
): Promise<{
    rank: number | null
    newAchievements: string[]
    recommendations: CommunityRecommendation[]
}> {
    assertCommunityConfigured()
    type SyncResult = { rank: number | null; newAchievements: string[]; recommendations: CommunityRecommendation[] }
    // At least one request even with no events, so the caller still gets the current rank.
    const batches: CommunityEvent[][] = []
    for (let i = 0; i < events.length; i += EVENT_CHUNK) batches.push(events.slice(i, i + EVENT_CHUNK))
    if (batches.length === 0) batches.push([])

    let last: SyncResult = { rank: null, newAchievements: [], recommendations: [] }
    const achievements = new Set<string>()
    for (const batch of batches) {
        const res = await send(`${COMMUNITY_API_BASE}/events`, {
            method: "POST",
            headers: withSecret(secret),
            body: JSON.stringify({ userId, events: batch })
        })
        if (res.status === 401) throw new CommunityAuthError("The community server refused this device.")
        if (!res.ok) throw new Error(`Event sync failed: ${res.status}`)
        last = (await res.json()) as SyncResult
        for (const a of last.newAchievements) achievements.add(a)
    }
    // newAchievements can unlock on any chunk - union them so none is lost across batches.
    return { ...last, newAchievements: [...achievements] }
}

export async function apiFetchCommunityStats(): Promise<CommunityStats> {
    assertCommunityConfigured()
    const res = await send(`${COMMUNITY_API_BASE}/community`)
    if (!res.ok) throw new Error(`Community stats fetch failed: ${res.status}`)
    return parseCommunityStats(await res.json())
}

// A rating of 0 takes the earlier one back; `removed` is true only when the server had one under this title.
export async function apiRate(
    userId: string,
    mangaTitle: string,
    rating: number,
    secret = ""
): Promise<{ removed?: boolean }> {
    assertCommunityConfigured()
    const res = await send(`${COMMUNITY_API_BASE}/rate`, {
        method: "POST",
        headers: withSecret(secret),
        body: JSON.stringify({ userId, mangaTitle, rating }),
        // Ratings wait for each other, so one that hangs may not hold up the rest.
        signal: AbortSignal.timeout(15_000)
    })
    if (!res.ok) throw new Error(`Rating sync failed: ${res.status}`)
    return (await res.json().catch(() => ({}))) as { removed?: boolean }
}

export async function apiFetchMangaStats(mangaTitle: string): Promise<CommunityMangaStats> {
    assertCommunityConfigured()
    const res = await send(`${COMMUNITY_API_BASE}/manga?title=${encodeURIComponent(mangaTitle)}`)
    if (!res.ok) throw new Error(`Manga stats fetch failed: ${res.status}`)
    return res.json() as Promise<CommunityMangaStats>
}
