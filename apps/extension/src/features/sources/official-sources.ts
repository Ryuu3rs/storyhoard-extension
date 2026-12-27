import { z } from "zod"
import { SITE_BASE } from "../../core/config"

// Shared official/partner-site allowlist. A single source of truth consumed by the on-site panel
// (overlay-only treatment), the library/search surfacing, and the best-version ranker. The baked
// default is the floor; weeb.ltd may ADD sites or fix a label via the public feed, but can never
// REMOVE a baked site, and a site the feed introduces that is not baked is overlay-eligible but
// NOT eligible for the user-facing "Read on <name>" credit until it is baked/reviewed (verified).
export type OfficialSite = {
    domain: string
    // true = an official site: labelled Official, ranked as official and offered as a destination.
    // false = overlay treatment only, never called official: a baked site that is not a publisher's own,
    // or one introduced only by the remote feed.
    verified?: boolean
}

// Domains only. These sites are never named in the product or its copy, the UI says "the official site".
export const OFFICIAL_SITES_DEFAULT: readonly OfficialSite[] = [
    { domain: "webtoons.com", verified: true },
    // Mostly fan translations, so it keeps the overlay-only panel but is not labelled or offered as official.
    { domain: "mangadex.org", verified: false },
    { domain: "mangaplus.shueisha.co.jp", verified: true },
    { domain: "tapas.io", verified: true },
    { domain: "comikey.com", verified: true },
    { domain: "inkr.com", verified: true }
]

const CACHE_KEY = "officialSitesCache"
const FEED_PATH = "/api/public/official-sites"
const MAX_REMOTE_SITES = 200

const officialSiteSchema = z.object({ domain: z.string().min(1).max(255) })
const feedSchema = z.object({ sites: z.array(officialSiteSchema).max(MAX_REMOTE_SITES) })

type OfficialSitesCache = { sites: OfficialSite[]; fetchedAt: number }

function normalizeDomain(d: string): string {
    return d
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/^www\./, "")
        .replace(/\/.*$/, "")
}

// Host match: exact domain or any subdomain. www is stripped on both sides.
export function isOfficialHost(host: string, sites: readonly OfficialSite[]): boolean {
    return officialSiteForHost(host, sites) !== undefined
}

// The matching entry (carries domain + verified), or undefined. Callers that render the named credit
// line must additionally check `verified`; overlay treatment applies to any match.
export function officialSiteForHost(host: string, sites: readonly OfficialSite[]): OfficialSite | undefined {
    // Strip a trailing dot (absolute FQDN form, e.g. "webtoons.com.") and a leading www before matching.
    const h = host
        .replace(/\.$/, "")
        .replace(/^www\./, "")
        .toLowerCase()
    for (const s of sites) {
        const d = normalizeDomain(s.domain)
        if (d && (h === d || h.endsWith("." + d))) return s
    }
    return undefined
}

// True only for a verified match (R4: the feed cannot make an arbitrary domain a destination we offer).
export function isVerifiedOfficialHost(host: string, sites: readonly OfficialSite[]): boolean {
    return officialSiteForHost(host, sites)?.verified === true
}

// Labels a verified official site, never by name. Uses the baked allowlist - fine for labeling, and
// avoids pulling the background's merged list into the app.
export function isOfficialUrl(url: string): boolean {
    try {
        return isVerifiedOfficialHost(new URL(url).hostname, OFFICIAL_SITES_DEFAULT)
    } catch {
        return false
    }
}

// Union by normalized domain. Baked is the floor and is never dropped. A feed entry whose domain
// matches a baked one keeps the baked flag; a feed entry with a new domain is added as unverified
// (overlay yes, offered as a destination no). The feed can never verify a site.
export function mergeOfficialSites(baked: readonly OfficialSite[], remote: readonly OfficialSite[]): OfficialSite[] {
    const byDomain = new Map<string, OfficialSite>()
    for (const s of baked) {
        const d = normalizeDomain(s.domain)
        if (d) byDomain.set(d, { domain: d, verified: s.verified === true })
    }
    for (const s of remote) {
        const d = normalizeDomain(s.domain)
        if (!d) continue
        const existing = byDomain.get(d)
        byDomain.set(d, { domain: d, verified: existing?.verified === true })
    }
    return [...byDomain.values()]
}

// The effective list: baked merged with the last-cached remote feed. Pure read; never fetches.
// Falls back to the baked default on any storage/parse trouble, so officialness never breaks.
export async function getCachedOfficialSites(): Promise<OfficialSite[]> {
    try {
        const stored = await browser.storage.local.get(CACHE_KEY)
        const cache = stored[CACHE_KEY] as OfficialSitesCache | undefined
        if (cache?.sites?.length) return mergeOfficialSites(OFFICIAL_SITES_DEFAULT, cache.sites)
    } catch {
        // fall through to baked default
    }
    return [...OFFICIAL_SITES_DEFAULT]
}

// Fetch the public feed and cache it. Zod-validated and size-capped (R4/R5); a non-OK status, a
// validation failure, or a network error all leave the existing cache untouched so a bad or hostile
// response can only ever fall back to known-good data, never corrupt it. No ETag is kept or sent back:
// the feed is small and read daily, and a stored server-chosen value would work like a cookie. Answers false when it got
// no list.
export async function refreshOfficialSites(): Promise<void | false> {
    try {
        const res = await fetch(`${SITE_BASE}${FEED_PATH}`, { credentials: "omit" })
        if (!res.ok) return false
        const parsed = feedSchema.safeParse(await res.json())
        if (!parsed.success) return false
        const cache: OfficialSitesCache = { sites: parsed.data.sites, fetchedAt: Date.now() }
        await browser.storage.local.set({ [CACHE_KEY]: cache })
    } catch {
        // keep the existing cache
        return false
    }
}
