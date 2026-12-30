import type { CatalogTitle } from "./catalog-search"
import { nameKey } from "../../core/name-key"
import { diversifyOrder, type Suggestion } from "./suggestions"
import { discoverItemAsTitle, type WeebDiscoverRail } from "./weeb-discover"

// One list out of weeb.ltd's rails and the reader's own picks, for every Discover layout. A title is in it once.
export type DiscoverPick = {
    key: string
    title: CatalogTitle
    follows: string | null
    rating: number | null
    popularity: number | null
    // Both from 0 to 1, and worked out from the title alone: answering one card never moves another.
    trend: number
    taste: number
    trending: boolean
    reasons: string[]
    community: boolean
    matchedGenre: string | null
}

export type CommunityRead = { title: string; count: number }

export type GenreTaste = readonly { name: string; count: number }[]

export const DISCOVER_LAYOUTS = [
    ["picks", "Top picks"],
    ["spotlight", "Spotlight"],
    ["mixer", "Mixer"],
    ["shelf", "From your shelf"]
] as const
export type DiscoverLayout = (typeof DISCOVER_LAYOUTS)[number][0]

const lower = (text: string) => text.toLocaleLowerCase("en")

// weeb.ltd sends one figure per title: its follows, or its AniList score.
function figure(metric: string): { follows: string | null; rating: number | null } {
    const score = /★\s*(\d{1,3})/.exec(metric)
    if (score) return { follows: null, rating: Number(score[1]) }
    return { follows: metric || null, rating: null }
}

export function suggestionAsTitle(s: Suggestion): CatalogTitle {
    return {
        workId: null,
        anilistId: s.anilistId,
        title: s.title,
        altTitles: (s.searchTitles ?? []).filter(name => name !== s.title),
        cover: s.coverUrl ?? null,
        mediaType: null,
        status: null,
        year: null,
        genres: s.genres ?? [],
        isAdult: false,
        readers: 0
    }
}

export function mixPicks(
    rails: readonly WeebDiscoverRail[],
    suggestions: readonly Suggestion[],
    genres: GenreTaste,
    communityReads: readonly CommunityRead[] = []
): DiscoverPick[] {
    const most = genres[0]?.count ?? 0
    const share = new Map(genres.slice(0, 10).map(g => [lower(g.name), most > 0 ? g.count / most : 0]))
    const best = (names: readonly string[]) =>
        names
            .filter(name => share.has(lower(name)))
            .sort((a, b) => (share.get(lower(b)) ?? 0) - (share.get(lower(a)) ?? 0))[0] ?? null

    const picks: DiscoverPick[] = []
    const byKey = new Map<string, DiscoverPick>()
    const find = (title: CatalogTitle) =>
        (title.anilistId !== null ? byKey.get(`al:${title.anilistId}`) : undefined) ??
        (title.workId !== null ? byKey.get(`w:${title.workId}`) : undefined) ??
        byKey.get(`n:${nameKey(title.title)}`)
    const add = (title: CatalogTitle): DiscoverPick => {
        const matchedGenre = best(title.genres)
        const key = title.anilistId !== null ? `al:${title.anilistId}` : `w:${title.workId}`
        const pick: DiscoverPick = {
            key,
            title,
            follows: null,
            rating: null,
            popularity: null,
            trend: 0,
            taste: matchedGenre ? 0.5 * (share.get(lower(matchedGenre)) ?? 0) : 0,
            trending: false,
            reasons: [],
            community: false,
            matchedGenre
        }
        picks.push(pick)
        byKey.set(key, pick)
        if (title.workId !== null) byKey.set(`w:${title.workId}`, pick)
        if (nameKey(title.title)) byKey.set(`n:${nameKey(title.title)}`, pick)
        return pick
    }

    for (const rail of rails) {
        rail.items.forEach((item, at) => {
            const title = discoverItemAsTitle(item)
            const pick = find(title) ?? add(title)
            const { follows, rating } = figure(item.metric)
            pick.follows ??= follows
            pick.rating ??= rating
            const place = 1 - at / Math.max(rail.items.length, 1)
            pick.trend = Math.max(pick.trend, rail.rail === "trending" ? 0.5 + place / 2 : place / 2)
            if (rail.rail === "trending") pick.trending = true
        })
    }
    for (const s of suggestions) {
        const title = suggestionAsTitle(s)
        const pick = find(title) ?? add(title)
        // Rises with the score and levels off, so one very strong pick does not flatten the others.
        pick.taste = Math.max(pick.taste, 0.4 + 0.6 * (s.score / (s.score + 4)))
        pick.rating ??= s.averageScore ?? null
        pick.popularity = s.popularity ?? null
        pick.reasons = s.reasons
        pick.community = s.community
    }
    for (const { title, count } of communityReads) {
        const pick = byKey.get(`n:${nameKey(title)}`)
        if (!pick) continue
        pick.trend = Math.min(1, pick.trend + 0.2)
        pick.follows ??= `${count} ${count === 1 ? "reader" : "readers"} here`
    }
    return picks
}

// `taste` from 0 (only what everyone reads) to 1 (only what fits the reader).
export function rankPicks(picks: readonly DiscoverPick[], taste: number, spreadGenres: boolean): DiscoverPick[] {
    const scored = picks
        .map(pick => ({
            pick,
            genres: pick.title.genres,
            score: 40 * (taste * pick.taste + (1 - taste) * pick.trend) + (pick.rating ?? 0) / 100
        }))
        .sort((a, b) => b.score - a.score || a.pick.title.title.localeCompare(b.pick.title.title))
    return (spreadGenres ? diversifyOrder(scored) : scored).map(entry => entry.pick)
}

// Why a title is offered, in a few words.
export function pickReason(pick: DiscoverPick): string | null {
    if (pick.reasons[0]) return `Because you read ${pick.reasons[0]}`
    if (pick.community) return "Readers like you read this"
    if (pick.matchedGenre) return `You read a lot of ${lower(pick.matchedGenre)}`
    return pick.trending ? "Trending now" : null
}

export const hasGenres = (pick: DiscoverPick, wanted: readonly string[]) => {
    const have = new Set(pick.title.genres.map(lower))
    return wanted.every(genre => have.has(lower(genre)))
}

export type DiscoverRow = { id: string; heading: string; note?: string; because?: string; picks: DiscoverPick[] }

const ROW_SIZE = 15
const ROW_MIN = 4

// Rows named after the library titles that led to them, strongest first. A title goes to the first row that has it.
export function becauseRows(ranked: readonly DiscoverPick[], used: Set<string>, limit: number): DiscoverRow[] {
    const byReason = new Map<string, DiscoverPick[]>()
    for (const pick of ranked) {
        for (const reason of new Set(pick.reasons)) byReason.set(reason, [...(byReason.get(reason) ?? []), pick])
    }
    const rows: DiscoverRow[] = []
    for (const [reason, all] of [...byReason].sort((a, b) => b[1].length - a[1].length)) {
        if (rows.length >= limit) break
        const picks = all.filter(pick => !used.has(pick.key)).slice(0, ROW_SIZE)
        if (picks.length < ROW_MIN) continue
        for (const pick of picks) used.add(pick.key)
        rows.push({ id: `because:${reason}`, heading: `Because you read ${reason}`, because: reason, picks })
    }
    return rows
}

export function moreRows(ranked: readonly DiscoverPick[], used: Set<string>, genres: GenreTaste): DiscoverRow[] {
    const rows: DiscoverRow[] = []
    const take = (row: Omit<DiscoverRow, "picks">, from: DiscoverPick[]) => {
        const picks = from.filter(pick => !used.has(pick.key)).slice(0, ROW_SIZE)
        if (picks.length < ROW_MIN) return
        for (const pick of picks) used.add(pick.key)
        rows.push({ ...row, picks })
    }
    take(
        { id: "gems", heading: "Hidden gems", note: "Rated highly, and not many people know them." },
        ranked
            .filter(pick => (pick.rating ?? 0) >= 75 && pick.popularity !== null)
            .sort((a, b) => a.popularity! - b.popularity!)
    )
    take(
        { id: "different", heading: "Something different", note: "Loved by readers, outside your usual genres." },
        ranked.filter(pick => !pick.matchedGenre && pick.title.genres.length > 0 && (pick.rating ?? 0) >= 75)
    )
    for (const { name } of genres.slice(0, 5)) {
        take(
            { id: `genre:${name}`, heading: `More ${name}` },
            ranked.filter(pick => hasGenres(pick, [name]))
        )
    }
    take({ id: "rest", heading: "More for you" }, [...ranked])
    return rows
}
