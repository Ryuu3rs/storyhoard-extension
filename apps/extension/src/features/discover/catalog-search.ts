// Title search for the search popover: "which title do you mean", before "where can I read it".
// The shared weeb.ltd catalog search answers first; while it is unavailable (not deployed yet, offline,
// rate limited) AniList answers instead, mapped to the same shape. Neither ever returns a reader site:
// where to read is worked out afterwards on the user's own sites.

import { publicCoverOrNull } from "../../core/cover-url"
import { sanitizePageText, sanitizeTextList } from "../../core/page-text"
import { isWorkId } from "../../core/work-identity"

export type CatalogMediaType = "manga" | "manhwa" | "manhua" | "webtoon" | "novel" | "book"
export type CatalogStatus = "releasing" | "finished" | "hiatus" | "cancelled" | "upcoming"

export type CatalogTitle = {
    workId: string | null
    anilistId: number | null
    title: string
    altTitles: string[]
    cover: string | null
    mediaType: CatalogMediaType | null
    status: CatalogStatus | null
    year: number | null
    genres: string[]
    isAdult: boolean
    readers: number
}

// `unavailable` when neither service could answer, so the popover says so instead of "No titles found".
export type CatalogSearchResult = {
    results: CatalogTitle[]
    source: "weeb" | "anilist" | "none"
    unavailable?: boolean
}

const MEDIA_TYPES = new Set<string>(["manga", "manhwa", "manhua", "webtoon", "novel", "book"])
const STATUSES = new Set<string>(["releasing", "finished", "hiatus", "cancelled", "upcoming"])
const MAX_ALT_TITLES = 10
const WEEB_TIMEOUT_MS = 6000
// A longer address is refused, not cut: a cut address is another address.
const MAX_URL_LENGTH = 2048
// A first lookup asks several catalogs in turn on the server; it runs in the background, so wait longer.
const WEEB_COVER_TIMEOUT_MS = 15_000

const anilistIdOrNull = (value: unknown): number | null =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null
const yearOrNull = (value: unknown): number | null =>
    typeof value === "number" && Number.isInteger(value) && value >= 1800 && value <= 2200 ? value : null
// A flag that is not plainly false or missing hides the title, the same rule as Discover.
const adultFlag = (value: unknown): boolean => value !== undefined && value !== null && value !== false

// Capped by whole characters, never mid-emoji: half a surrogate pair breaks encodeURIComponent later.
const text = (value: unknown, max: number): string | null => {
    if (typeof value !== "string") return null
    const trimmed = value.trim()
    if (trimmed.length === 0) return null
    return trimmed.length <= max ? trimmed : Array.from(trimmed).slice(0, max).join("")
}

const httpsUrl = (value: unknown): string | null => {
    const raw = typeof value === "string" ? value.trim() : ""
    if (!raw || raw.length > MAX_URL_LENGTH) return null
    try {
        return new URL(raw).protocol === "https:" ? raw : null
    } catch {
        return null
    }
}

// Names and genres shown in the app and stored by Add to library: the page-text rules, as Discover uses.
const name = (value: unknown, max: number): string | null => sanitizePageText(value, max) || null

// One key per title, unique once a result list has been through uniqueTitles.
export const catalogKey = (title: Pick<CatalogTitle, "workId" | "anilistId" | "title">): string =>
    title.workId !== null
        ? `w:${title.workId}`
        : title.anilistId !== null
          ? `al:${title.anilistId}`
          : `t:${title.title}`

// Drops a repeat of a title already listed under the same Work id or AniList id (or, with neither, the same
// name), so a list never shows one work twice and its keys stay unique.
export function uniqueTitles(titles: readonly CatalogTitle[]): CatalogTitle[] {
    const seen = new Set<string>()
    const out: CatalogTitle[] = []
    for (const title of titles) {
        const keys = [
            ...(title.workId !== null ? [`w:${title.workId}`] : []),
            ...(title.anilistId !== null ? [`al:${title.anilistId}`] : []),
            ...(title.workId === null && title.anilistId === null ? [`t:${title.title}`] : [])
        ]
        if (keys.some(key => seen.has(key))) continue
        for (const key of keys) seen.add(key)
        out.push(title)
    }
    return out
}

// Validates one weeb.ltd result. Page-controlled text is capped; an entry without a title, or with neither
// a Work id nor an AniList id to add it under, is dropped.
export function parseCatalogTitle(raw: unknown): CatalogTitle | null {
    if (!raw || typeof raw !== "object") return null
    const r = raw as Record<string, unknown>
    const title = name(r.title, 300)
    if (!title) return null
    const workId = isWorkId(r.workId) ? r.workId : null
    const anilistId = anilistIdOrNull(r.anilistId)
    if (workId === null && anilistId === null) return null
    return {
        workId,
        anilistId,
        title,
        altTitles: sanitizeTextList(r.altTitles, MAX_ALT_TITLES, 300, [title]),
        cover: publicCoverOrNull(r.cover),
        mediaType:
            typeof r.mediaType === "string" && MEDIA_TYPES.has(r.mediaType) ? (r.mediaType as CatalogMediaType) : null,
        status: typeof r.status === "string" && STATUSES.has(r.status) ? (r.status as CatalogStatus) : null,
        year: yearOrNull(r.year),
        genres: sanitizeTextList(r.genres, 12, 40),
        isAdult: adultFlag(r.isAdult),
        readers:
            typeof r.readers === "number" && Number.isFinite(r.readers) && r.readers > 0 ? Math.floor(r.readers) : 0
    }
}

export type AniListSearchMedia = {
    id: number
    title?: { romaji?: string | null; english?: string | null; native?: string | null } | null
    synonyms?: (string | null)[] | null
    status?: string | null
    format?: string | null
    countryOfOrigin?: string | null
    startDate?: { year?: number | null } | null
    genres?: (string | null)[] | null
    coverImage?: { extraLarge?: string | null; large?: string | null } | null
    isAdult?: boolean | null
}

function aniListMediaType(media: AniListSearchMedia): CatalogMediaType {
    if (media.format === "NOVEL") return "novel"
    if (media.countryOfOrigin === "KR") return "manhwa"
    if (media.countryOfOrigin === "CN" || media.countryOfOrigin === "TW") return "manhua"
    return "manga"
}

function aniListStatus(status: string | null | undefined): CatalogStatus | null {
    switch (status) {
        case "RELEASING":
            return "releasing"
        case "FINISHED":
            return "finished"
        case "HIATUS":
            return "hiatus"
        case "CANCELLED":
            return "cancelled"
        case "NOT_YET_RELEASED":
            return "upcoming"
        default:
            return null
    }
}

export function mapAniListSearchMedia(media: AniListSearchMedia): CatalogTitle | null {
    const names = sanitizeTextList(
        [media.title?.english, media.title?.romaji, media.title?.native, ...(media.synonyms ?? [])],
        MAX_ALT_TITLES + 1,
        300
    )
    const title = names[0]
    const anilistId = anilistIdOrNull(media.id)
    if (!title || anilistId === null) return null
    return {
        workId: null,
        anilistId,
        title,
        altTitles: names.slice(1),
        cover: publicCoverOrNull(media.coverImage?.large ?? media.coverImage?.extraLarge),
        mediaType: aniListMediaType(media),
        status: aniListStatus(media.status),
        year: yearOrNull(media.startDate?.year),
        genres: sanitizeTextList(media.genres, 12, 40),
        isAdult: adultFlag(media.isAdult),
        readers: 0
    }
}

export const ANILIST_SEARCH_QUERY = `query ($search: String, $perPage: Int, $adult: Boolean) {
  Page(perPage: $perPage) {
    media(search: $search, type: MANGA, isAdult: $adult, sort: [SEARCH_MATCH, POPULARITY_DESC]) {
      id title { romaji english native } synonyms status format countryOfOrigin
      startDate { year } genres coverImage { extraLarge large } isAdult
    }
  }
}`

export type CatalogSearchDeps = {
    siteBase: string
    fetch: typeof fetch
    aniList: (
        gql: string,
        variables: Record<string, unknown>
    ) => Promise<{ Page?: { media?: AniListSearchMedia[] } | null } | null>
}

async function searchWeeb(
    deps: CatalogSearchDeps,
    term: string,
    limit: number,
    adult: boolean,
    countStats: boolean
): Promise<CatalogTitle[] | null> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), WEEB_TIMEOUT_MS)
    try {
        const params = new URLSearchParams({ q: term, limit: String(limit), adult: adult ? "1" : "0" })
        if (!countStats) params.set("stats", "0")
        const res = await deps.fetch(`${deps.siteBase}/api/public/search?${params}`, {
            headers: { Accept: "application/json" },
            credentials: "omit",
            signal: controller.signal
        })
        if (!res.ok) return null
        const body = (await res.json()) as { results?: unknown }
        if (!Array.isArray(body.results)) return null
        return uniqueTitles(
            body.results.map(parseCatalogTitle).filter((t): t is CatalogTitle => t !== null && (adult || !t.isAdult))
        )
    } catch {
        return null
    } finally {
        clearTimeout(timer)
    }
}

export type OfficialOffer = { name: string; format: string | null; outUrl: string }

// The best legal place to read or buy a title, from weeb.ltd's offers for a work (by workId or AniList
// id). Undefined when there is none, the title is unknown or adult (404), or the lookup fails. Only the
// tracked outUrl is ever opened.
export async function fetchOfficialOffer(
    deps: Pick<CatalogSearchDeps, "siteBase" | "fetch">,
    id: string | number
): Promise<OfficialOffer | undefined> {
    try {
        const res = await deps.fetch(`${deps.siteBase}/api/work/${encodeURIComponent(String(id))}/offers`, {
            headers: { Accept: "application/json" },
            credentials: "omit"
        })
        if (!res.ok) return undefined
        const body = (await res.json()) as { best?: Record<string, unknown> | null }
        const best = body.best
        if (!best) return undefined
        const outUrl = httpsUrl(best.outUrl)
        const store = name(best.name, 80) ?? name(best.store, 80)
        if (!outUrl || !store) return undefined
        return { name: store, format: name(best.format, 30), outUrl }
    } catch {
        return undefined
    }
}

// A cover for a title nothing else could find one for, from weeb.ltd (its cover cache, then AniList,
// MangaDex, Jikan and MangaUpdates, all looked up on its server). Only a URL on weeb.ltd itself is accepted, so the
// extension never fetches a third party through this.
export async function findWeebCover(
    deps: Pick<CatalogSearchDeps, "siteBase" | "fetch">,
    query: { title: string; anilistId?: number }
): Promise<string | undefined> {
    const title = text(query.title, 200)
    if (!title) return undefined
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), WEEB_COVER_TIMEOUT_MS)
    try {
        const params = new URLSearchParams({ title })
        if (Number.isSafeInteger(query.anilistId) && (query.anilistId as number) > 0) {
            params.set("anilistId", String(query.anilistId))
        }
        const res = await deps.fetch(`${deps.siteBase}/api/cover/find?${params}`, {
            headers: { Accept: "application/json" },
            credentials: "omit",
            signal: controller.signal
        })
        if (!res.ok) return undefined
        const body = (await res.json()) as { coverUrl?: unknown }
        const raw = text(body?.coverUrl, 2048)
        if (!raw) return undefined
        const url = new URL(raw, deps.siteBase)
        return url.origin === new URL(deps.siteBase).origin ? url.href : undefined
    } catch {
        return undefined
    } finally {
        clearTimeout(timer)
    }
}

export async function searchCatalog(
    deps: CatalogSearchDeps,
    rawTerm: string,
    options: { limit?: number; adult?: boolean; countStats?: boolean } = {}
): Promise<CatalogSearchResult> {
    const term = rawTerm.trim().slice(0, 200)
    if (!term) return { results: [], source: "weeb" }
    const limit = Math.min(30, Math.max(1, options.limit ?? 20))
    const adult = options.adult === true
    // With usage stats off, weeb.ltd is asked not to count the search (stats=0).
    const countStats = options.countStats !== false
    // An answer from weeb.ltd is final, even an empty one: it already tops up from AniList itself.
    const fromWeeb = await searchWeeb(deps, term, limit, adult, countStats)
    if (fromWeeb) return { results: fromWeeb.slice(0, limit), source: "weeb" }
    try {
        const data = await deps.aniList(ANILIST_SEARCH_QUERY, {
            search: term,
            perPage: limit,
            ...(adult ? {} : { adult: false })
        })
        // A rate-limited or failed AniList request answers null: that is "unavailable", not "no match".
        if (!data) return { results: [], source: "none", unavailable: true }
        const results = uniqueTitles(
            (data.Page?.media ?? [])
                .map(mapAniListSearchMedia)
                .filter((t): t is CatalogTitle => t !== null && (adult || !t.isAdult))
        )
        return { results, source: "anilist" }
    } catch {
        return { results: [], source: "none", unavailable: true }
    }
}
