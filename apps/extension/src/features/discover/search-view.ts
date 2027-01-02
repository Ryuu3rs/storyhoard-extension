import type { CatalogTitle } from "./catalog-search"
import { heldNameKeys, longEnough, nameKey, offeredNameKeys } from "../../core/name-key"
// eslint-disable-next-line no-restricted-imports -- pages load this module; the sources index would pull background code into them
import { OFFICIAL_SITES_DEFAULT, isOfficialHost, type OfficialSite } from "../sources/official-sources"

// Pure helpers for the search popover's "pick a title, then see where to read it" flow.

const MEDIA_LABEL: Record<string, string> = {
    manga: "Manga",
    manhwa: "Manhwa",
    manhua: "Manhua",
    webtoon: "Webtoon",
    novel: "Novel",
    book: "Book"
}
const STATUS_LABEL: Record<string, string> = {
    releasing: "Ongoing",
    finished: "Completed",
    hiatus: "On hiatus",
    cancelled: "Cancelled",
    upcoming: "Upcoming"
}

// The short facts under a title: type, year, publishing status.
export function titleFacts(title: CatalogTitle): string[] {
    return [
        title.mediaType ? MEDIA_LABEL[title.mediaType] : undefined,
        title.year ? String(title.year) : undefined,
        title.status ? STATUS_LABEL[title.status] : undefined
    ].filter((fact): fact is string => typeof fact === "string")
}

// Every name a title goes by, as match keys.
export function matchNames(title: CatalogTitle): string[] {
    return [...new Set([title.title, ...title.altTitles].map(nameKey))].filter(longEnough)
}

const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u

// Where a name sits in a longer one as whole words; Chinese and Japanese put no space between words.
function nameAt(longer: string, name: string): number {
    return UNSPACED_SCRIPT.test(name) ? longer.indexOf(name) : ` ${longer} `.indexOf(` ${name} `)
}

// Whether a site's search hit is this title: it must be one of the title's names, give or take
// punctuation, accents, a leading "The" and format labels. A sequel or spin-off ("Tokyo Ghoul:re",
// "Overgeared 2", "Solo Leveling: Ragnarok") is another work, so containing the name is not enough.
// A site may file the title under a spelling nobody else uses, so its own list of other names counts too,
// unless that list or its main name shows a sequel or spin-off, which often lists the parent's name as well.
export function resultIsTitle(
    resultTitle: string,
    names: readonly string[],
    resultAltTitles: readonly string[] = []
): boolean {
    const hit = nameKey(resultTitle)
    if (hit.length === 0) return false
    if (names.includes(hit)) return true
    const others = resultAltTitles.map(nameKey).filter(key => key.length > 0)
    if (!others.some(key => names.includes(key))) return false
    if (names.some(name => nameAt(hit, name) >= 0)) return false
    return !others.some(key => !names.includes(key) && names.some(name => nameAt(key, name) === 0))
}

type IndexedEntry = {
    title: string
    anilistId?: number | undefined
    workId?: string | undefined
    altTitles?: readonly string[] | undefined
}

export type LibraryIndex<T> = { byWorkId: Map<string, T>; byAnilistId: Map<number, T>; byName: Map<string, T> }

// The library keyed once by Work id, AniList id and every name, so checking many titles against it stays cheap.
export function indexLibrary<T extends IndexedEntry>(library: readonly T[]): LibraryIndex<T> {
    const byWorkId = new Map<string, T>()
    const byAnilistId = new Map<number, T>()
    const byName = new Map<string, T>()
    for (const entry of library) {
        if (entry.workId && !byWorkId.has(entry.workId)) byWorkId.set(entry.workId, entry)
        if (entry.anilistId !== undefined && !byAnilistId.has(entry.anilistId)) byAnilistId.set(entry.anilistId, entry)
        for (const key of heldNameKeys(entry)) if (!byName.has(key)) byName.set(key, entry)
    }
    return { byWorkId, byAnilistId, byName }
}

// The library entry for a catalog title: same Work id, same AniList id, or a whole name in common. Owning a title is an
// exact match on a full name, so a short one ("86") counts here, unlike for a site's search hit. Only a short other name
// that two titles with different AniList ids share does not.
export function ownedEntry<T>(title: CatalogTitle, index: LibraryIndex<T>): T | undefined {
    if (title.workId !== null) {
        const hit = index.byWorkId.get(title.workId)
        if (hit) return hit
    }
    if (title.anilistId !== null) {
        const hit = index.byAnilistId.get(title.anilistId)
        if (hit) return hit
    }
    for (const key of offeredNameKeys(title.title, title.altTitles, title.anilistId)) {
        const hit = index.byName.get(key)
        if (hit) return hit
    }
    return undefined
}

type OnSeries = { sourceId: string; sourceMangaId?: string | undefined }

// Whether the series of a site's search hit is in the library: under the id that site gives a title, or as a title
// moved there, which keeps the id of the site it came from.
export function isResultOwned(
    { sourceId, sourceMangaId }: Required<OnSeries>,
    library: readonly ({ id: string } & OnSeries)[]
): boolean {
    const id = `${sourceId}:manga:${sourceMangaId}`
    return library.some(m => m.id === id || (m.sourceId === sourceId && m.sourceMangaId === sourceMangaId))
}

export function libraryEntryFor<T extends IndexedEntry>(title: CatalogTitle, library: readonly T[]): T | undefined {
    return ownedEntry(title, indexLibrary(library))
}

// The sites the user reads on most, by how many library titles each holds, for "search a site yourself".
export function topReadingHosts(urls: readonly (string | undefined)[], limit = 8): string[] {
    const counts = new Map<string, number>()
    for (const raw of urls) {
        if (!raw) continue
        try {
            const url = new URL(raw)
            if (url.protocol !== "https:" && url.protocol !== "http:") continue
            const host = url.hostname.replace(/^www\./, "")
            counts.set(host, (counts.get(host) ?? 0) + 1)
        } catch {
            // not a link
        }
    }
    return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit)
        .map(([host]) => host)
}

// The user's own sites, by how many library titles each holds, for "Search your sites". Only addresses from
// the user's library count, never a built-in list, and an official site is never one of them (D6).
export function ownSiteHosts(
    libraryUrls: readonly (string | undefined)[],
    officialSites: readonly OfficialSite[] = OFFICIAL_SITES_DEFAULT
): string[] {
    return topReadingHosts(
        libraryUrls.filter(url => !isOfficialUrl(url, officialSites)),
        Number.POSITIVE_INFINITY
    )
}

// The sites offered under "Search a site yourself": the ones the user reads on most, then every listed source
// the title search cannot read itself, so a site the Sources page says to search on the site always has its link
// here, even before any title is filed under it.
// An official site is never named in the app (D6), so it is never one of these chips.
export function siteSearchHosts(
    libraryUrls: readonly (string | undefined)[],
    sourceDomains: readonly string[],
    officialSites: readonly OfficialSite[] = OFFICIAL_SITES_DEFAULT
): string[] {
    const hosts = topReadingHosts(libraryUrls.filter(url => !isOfficialUrl(url, officialSites)))
    for (const domain of sourceDomains) {
        const host = topReadingHosts([`https://${domain}/`])[0]
        if (host && !hosts.includes(host) && !isOfficialHost(host, officialSites)) hosts.push(host)
    }
    return hosts
}

function isOfficialUrl(url: string | undefined, sites: readonly OfficialSite[]): boolean {
    if (!url) return false
    try {
        return isOfficialHost(new URL(url).hostname, sites)
    } catch {
        return false
    }
}

// A site's own search for a title. Most reader sites run on WordPress, whose search is `?s=`; on any
// other site the parameter is ignored and the user lands on the home page, which is no worse.
export function siteSearchUrl(host: string, title: string): string {
    // A lone surrogate (half an emoji, from a title cut short) would make encodeURIComponent throw.
    const wellFormed = title.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    return `https://${host}/?s=${encodeURIComponent(wellFormed)}`
}

// Whether a host is one of these source domains, or under one ("*.reader.example").
export function hostOnDomains(host: string, domains: readonly string[]): boolean {
    return domains.some(domain => {
        const bare = domain.replace(/^(\*\.|www\.)/, "")
        return host === bare || host.endsWith(`.${bare}`)
    })
}

const UNSEARCHED_POINTER = {
    "web-search": "To check your own sites, use “Search your sites” above or pick one below.",
    "site-links": "To check your own sites, pick one below.",
    "copy-name": "To check your own sites, copy the name above into your browser's search bar or pick one below.",
    "title-page": "To check your own sites, open a title's page."
} as const

// What to say under the site results. "No match" covers only the sources the app asked, and the user's own sites,
// which the app has no way to search, get a pointer to what can search them.
export function siteSearchNote(search: {
    asked: number
    found: boolean
    unsearchedSites: boolean
    look: keyof typeof UNSEARCHED_POINTER
}): string {
    const parts: string[] = []
    if (!search.found && search.asked > 0) parts.push("No match in StoryHoard's own search.")
    if (search.unsearchedSites) {
        parts.push(UNSEARCHED_POINTER[search.look])
    } else if (!search.found && search.asked === 0) {
        parts.push("No source was searched.")
    }
    return parts.join(" ")
}
