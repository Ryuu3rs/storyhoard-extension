import { normalizeTitle } from "@amr/normalize"
import type { LibraryManga } from "../../core/db/database"
import type { MangaStatus, MetadataProvider, MetadataQuery, MetadataResult } from "./provider"
import {
    buildSearchTitles,
    mapRecommendations,
    RECOMMENDATIONS_QUERY,
    type RecCandidate,
    type RecommendationsResponse
} from "./recommendations"
import { mapSequels, RELATIONS_QUERY, type RelationsResponse } from "./relations"
import { mapBrowse, BROWSE_QUERY, type BrowseResponse } from "./browse"

const ANILIST_GRAPHQL = "https://graphql.anilist.co"
const MIN_INTERVAL_MS = 700 // ~85 req/min, under AniList's 90/min limit

let lastRequest = 0
let requestChain: Promise<unknown> = Promise.resolve()

// Serializes every AniList query behind a single promise chain with a minimum gap
// between requests. The covers backfill runs four concurrent source groups whose
// metadata fallbacks all land here; without this they burst past AniList's rate
// limit and the 429s silently degrade to "no cover". `mayAsk` throws when the turn comes and AniList is not to be asked.
function rateLimited<T>(fn: () => Promise<T>, mayAsk: () => Promise<void>): Promise<T> {
    const run = requestChain.then(async () => {
        await mayAsk()
        // A clock that was put back makes the last request look like one that is still to come.
        const wait = Math.min(MIN_INTERVAL_MS, MIN_INTERVAL_MS - (Date.now() - lastRequest))
        if (wait > 0) await new Promise(r => setTimeout(r, wait))
        lastRequest = Date.now()
        return fn()
    })
    requestChain = run.then(
        () => undefined,
        () => undefined
    )
    return run
}

// AniList Media.status (MANGA) -> our publication-status enum.
function mapStatus(status: string | null | undefined): MangaStatus {
    switch (status) {
        case "RELEASING":
            return "ongoing"
        case "FINISHED":
            return "completed"
        case "HIATUS":
            return "hiatus"
        case "CANCELLED":
            return "cancelled"
        default:
            // NOT_YET_RELEASED / null / anything unexpected
            return "unknown"
    }
}

type AniListMedia = {
    id: number
    title?: { romaji?: string | null; english?: string | null; native?: string | null } | null
    synonyms?: (string | null)[] | null
    popularity?: number | null
    status?: string | null
    format?: string | null
    genres?: (string | null)[] | null
    tags?: ({ name?: string | null } | null)[] | null
    coverImage?: { extraLarge?: string | null; large?: string | null } | null
    isAdult?: boolean | null
}

// Pure mapping - exported for tests, no network.
export function mapAniListMedia(media: AniListMedia): MetadataResult {
    const genres = (media.genres ?? []).filter((g): g is string => typeof g === "string" && g.length > 0)
    const tags = (media.tags ?? []).map(t => t?.name).filter((n): n is string => typeof n === "string" && n.length > 0)
    const coverUrl = media.coverImage?.extraLarge ?? media.coverImage?.large ?? undefined
    const title = media.title?.english ?? media.title?.romaji ?? media.title?.native ?? undefined
    return {
        anilistId: media.id,
        ...(title ? { title } : {}),
        status: mapStatus(media.status),
        ...(coverUrl ? { coverUrl } : {}),
        isAdult: media.isAdult,
        ...(genres.length > 0 ? { genres } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        isOneshot: media.format === "ONE_SHOT"
    }
}

const MEDIA_FIELDS = `
    id
    title { romaji english native }
    synonyms
    status
    format
    genres
    tags { name }
    coverImage { extraLarge large }
    isAdult
`

// Every AniList request waits in one queue, so one that never answers would stall all the rest (and the
// search popover with them). It is abandoned after this long.
export const ANILIST_TIMEOUT_MS = 10_000

// After too many requests AniList is left alone, also by a browser that was started again meanwhile: for as long as it
// asks for, a minute when it does not say, and an hour at most. A pause that looks longer was set before the clock was
// put back, and is over.
const PAUSED_UNTIL_KEY = "aniListPausedUntil"
const MINUTE = 60_000
const LONGEST_PAUSE_MS = 60 * MINUTE

async function pauseLeft(): Promise<number> {
    try {
        const until = (await browser.storage.local.get(PAUSED_UNTIL_KEY))[PAUSED_UNTIL_KEY]
        const left = typeof until === "number" ? until - Date.now() : 0
        return left > LONGEST_PAUSE_MS ? 0 : Math.max(0, left)
    } catch {
        return 0
    }
}

async function pauseFor(ms: number): Promise<void> {
    try {
        const pauseMs = Math.max(await pauseLeft(), Math.min(ms, LONGEST_PAUSE_MS))
        await browser.storage.local.set({ [PAUSED_UNTIL_KEY]: Date.now() + pauseMs })
    } catch {
        // Without storage the next request finds out again.
    }
}

const refusal = (status: number, why?: string, retryAfterMs?: number): Error =>
    Object.assign(new Error(`AniList API ${status}${why ? `: ${why}` : ""}`), retryAfterMs ? { retryAfterMs } : {})

// The error for a request AniList refused, with how long it asks to be left alone after too many (it says seconds).
// The lookups nobody asked for keep to that, whichever request it was.
export async function aniListRefusal(res: Response, why?: string): Promise<Error> {
    const seconds = Number(res.headers?.get("Retry-After"))
    const retryAfterMs = seconds > 0 ? seconds * 1000 : undefined
    if (res.status === 429) await pauseFor(retryAfterMs ?? MINUTE)
    return refusal(res.status, why, retryAfterMs)
}

async function throwWhilePaused(): Promise<void> {
    const left = await pauseLeft()
    if (left > 0) throw refusal(429, undefined, left)
}

// null when AniList knows nothing by that id. Throws when it gave no answer, or is not asked because it wants a pause.
function query<T>(gql: string, variables: Record<string, unknown>, mayAsk = throwWhilePaused): Promise<T | null> {
    return rateLimited(async () => {
        const res = await fetch(ANILIST_GRAPHQL, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ query: gql, variables }),
            credentials: "omit",
            signal: AbortSignal.timeout(ANILIST_TIMEOUT_MS)
        })
        if (res.status === 404) return null
        if (!res.ok) throw await aniListRefusal(res)
        const json = (await res.json()) as { data?: T }
        return json.data ?? null
    }, mayAsk)
}

// The rate-limited query for what the reader typed into the search popover. AniList is asked even while it wants a
// pause: its own answer decides whether the search says that it cannot be reached.
export function aniListQuery<T>(gql: string, variables: Record<string, unknown>): Promise<T | null> {
    return query<T>(gql, variables, async () => {})
}

// All the names a result goes by.
function namesOf(media: Pick<AniListMedia, "title" | "synonyms">): string[] {
    return [media.title?.english, media.title?.romaji, media.title?.native, ...(media.synonyms ?? [])].filter(
        (name): name is string => typeof name === "string" && name.trim().length > 0
    )
}

// "Name: Subtitle" and "Name - Subtitle" in their parts.
const partsOf = (name: string): string[] => name.split(/:|\s-\s/)

// The other names a typed search term goes by, or [] when no result really is that title. AniList's search
// is fuzzy and its top hit can be another series that merely contains the words ("Demon Slayer Mother"), so
// sharing words is not enough: the term has to be one of the names, or a whole part of one ("Demon Slayer"
// for "Demon Slayer: Kimetsu no Yaiba"). A part can fit a spin-off too, so the most read series wins it.
// Pure, exported for tests.
export function otherNamesFrom(results: readonly AniListMedia[], term: string): string[] {
    const wanted = normalizeTitle(term)
    const exact = results.find(media => namesOf(media).some(name => normalizeTitle(name) === wanted))
    const partly = results
        .filter(media => namesOf(media).some(name => partsOf(name).some(part => normalizeTitle(part) === wanted)))
        .sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0))[0]
    const match = exact ?? partly
    return match ? buildSearchTitles(match).filter(name => normalizeTitle(name) !== wanted) : []
}

export async function findOtherNames(term: string): Promise<string[]> {
    try {
        const data = await aniListQuery<{ Page: { media: AniListMedia[] } | null }>(
            `query ($search: String) { Page(perPage: 8) { media(search: $search, type: MANGA) { id popularity title { romaji english native } synonyms } } }`,
            { search: term }
        )
        return otherNamesFrom(data?.Page?.media ?? [], term)
    } catch {
        return []
    }
}

// Letters and digits only, with accents and full-width forms folded, so punctuation, spacing and "é" against
// "e" do not decide a match. A subtitle written with other separators still matches ("Name ~Sub~", "Name: Sub").
const nameKey = (name: string): string =>
    normalizeTitle(name.normalize("NFKD").replace(/\p{M}/gu, "")).replace(/[^\p{L}\p{N}]+/gu, "")

export const isSameName = (a: string, b: string): boolean => nameKey(a) === nameKey(b)

// Tells whether a title is one of the names of the series.
export function namedLike(media: Pick<AniListMedia, "title" | "synonyms">): (title: string) => boolean {
    const names = new Set(namesOf(media).map(nameKey).filter(Boolean))
    return title => names.has(nameKey(title))
}

// The result that really is the title searched for, or undefined. AniList's search is fuzzy and answers a
// title it does not hold with whichever series it ranks first, which put another series' cover, genres and
// AniList id on the title. A result counts only when one of its names is the title: a parent series or a
// spin-off sharing its first words is a different entry, and linking it would send progress to the wrong
// AniList entry. Comics win over novels of the same name, then for a title that the reader did not mark adult those that
// are not, then the most read. Pure, exported for tests.
export function namedMatch(results: readonly AniListMedia[], term: string, nsfw = false): AniListMedia | undefined {
    return results
        .filter(media => namedLike(media)(term))
        .sort(
            (a, b) =>
                Number(a.format === "NOVEL") - Number(b.format === "NOVEL") ||
                (nsfw ? 0 : Number(a.isAdult ?? 0) - Number(b.isAdult ?? 0)) ||
                (b.popularity ?? 0) - (a.popularity ?? 0)
        )[0]
}

// Two names written nearly alike, or one inside the other: another spelling, a word more or less. A name `b` of one
// character is in many others, so there only one that begins with it counts. Says that they may be one series, not that
// they are.
function isNearName(a: string, b: string): boolean {
    if (b.length < 2) return a.startsWith(b)
    if (a.length < 2) return false
    if (a.includes(b) || b.includes(a)) return true
    const pairsOf = (key: string) => Array.from({ length: key.length - 1 }, (_, i) => key.slice(i, i + 2))
    const left = pairsOf(b)
    const shared = pairsOf(a).filter(pair => {
        const at = left.indexOf(pair)
        if (at >= 0) left.splice(at, 1)
        return at >= 0
    })
    return (2 * shared.length) / (a.length + b.length - 2) >= 0.5
}

export type TitleNames = Pick<LibraryManga, "title" | "displayTitle" | "altTitles" | "nsfw">

// Whether a series is surely not the title's: it has names, but none of the title's, nor one written nearly like them,
// nor one they are a part of.
function isAnotherSeries(series: AniListMedia, { title, displayTitle, altTitles = [] }: TitleNames): boolean {
    const names = [title, displayTitle].filter(name => name !== undefined)
    if ([...names, ...altTitles].some(namedLike(series))) return false
    const theirs = namesOf(series).flatMap(name => [name, ...partsOf(name)])
    return theirs.length > 0 && !theirs.some(other => names.some(name => isNearName(nameKey(other), nameKey(name))))
}

export type SeriesInPlace = { better: MetadataResult; others: { id: number; title: string }[] }

// The series that has the title's name, and those of `heldIds` that are surely another one. Undefined when each of them
// may be the title's. A comic is often listed under its original name alone, and then only its novel has the name the
// title goes by. Throws when AniList gave no answer.
export async function findInPlaceOf(heldIds: readonly number[], title: TitleNames): Promise<SeriesInPlace | undefined> {
    const data = await query<Record<"Page" | "held", { media: AniListMedia[] } | null>>(
        `query ($search: String, $ids: [Int]) {
            Page(perPage: 10) { media(search: $search, type: MANGA) { ${MEDIA_FIELDS} popularity } }
            held: Page(perPage: 2) {
                media(id_in: $ids, type: MANGA) { id title { romaji english native } synonyms format }
            }
        }`,
        { search: title.title, ids: heldIds }
    )
    if (!data?.Page || !data.held) throw new Error("AniList: empty response")
    const named = namedMatch(data.Page.media, title.title, title.nsfw)
    if (!named) return undefined
    const others = data.held.media.filter(
        held =>
            heldIds.includes(held.id) &&
            isAnotherSeries(held, title) &&
            !namesOf(named).some(namedLike(held)) &&
            (named.format !== "NOVEL" || held.format === "NOVEL")
    )
    if (others.length === 0) return undefined
    return {
        better: mapAniListMedia(named),
        others: others.map(held => ({ id: held.id, title: mapAniListMedia(held).title ?? "" }))
    }
}

// AniList metadata provider - queries the public GraphQL API directly. Used as the
// fallback behind the VPS catalog (and, until the VPS service is deployed, the only
// provider). Returns null on no match or any network/parse failure so the caller can
// fall through or skip cleanly.
export const anilistProvider: MetadataProvider = {
    name: "anilist",

    async resolve(q: MetadataQuery, onFailure?: (error?: unknown) => void): Promise<MetadataResult | null> {
        const title = q.title.trim()
        if (!title) return null
        try {
            const data = await query<{ Page: { media: AniListMedia[] } | null }>(
                `query ($search: String) { Page(perPage: 10) { media(search: $search, type: MANGA) { ${MEDIA_FIELDS} popularity } } }`,
                { search: title }
            )
            if (!data?.Page) onFailure?.(new Error("AniList: empty response"))
            const match = namedMatch(data?.Page?.media ?? [], title, q.nsfw)
            return match ? mapAniListMedia(match) : null
        } catch (error) {
            onFailure?.(error)
            return null
        }
    },

    async getByAnilistId(id: number): Promise<MetadataResult | null> {
        try {
            const data = await query<{ Media: AniListMedia | null }>(
                `query ($id: Int) { Media(id: $id, type: MANGA) { ${MEDIA_FIELDS} } }`,
                { id }
            )
            return data?.Media ? mapAniListMedia(data.Media) : null
        } catch {
            return null
        }
    },

    async resolveSearchTitles(anilistId: number): Promise<string[]> {
        try {
            const data = await query<{ Media: AniListMedia | null }>(
                `query ($id: Int) { Media(id: $id, type: MANGA) { id title { romaji english native } synonyms } }`,
                { id: anilistId }
            )
            return data?.Media ? buildSearchTitles(data.Media) : []
        } catch {
            return []
        }
    },

    async getRecommendations(id: number): Promise<RecCandidate[]> {
        const data = await query<{ Media: RecommendationsResponse }>(RECOMMENDATIONS_QUERY, { id })
        return data?.Media ? mapRecommendations(data.Media) : []
    },

    async getSequels(id: number): Promise<RecCandidate[]> {
        const data = await query<{ Media: RelationsResponse }>(RELATIONS_QUERY, { id })
        return data?.Media ? mapSequels(data.Media) : []
    },

    async browseByGenre(genre: string, perPage = 20): Promise<RecCandidate[]> {
        const data = await query<BrowseResponse>(BROWSE_QUERY, { genre, perPage })
        return data ? mapBrowse(data) : []
    }
}
