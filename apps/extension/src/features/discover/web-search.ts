import type { CatalogMediaType } from "./catalog-search"
import { sanitizePageText } from "../../core/page-text"

// "Search the web" hands a title's name to the browser's own default search engine, in a new tab. The
// extension never picks the engine and never sees the results. It needs the optional "search" permission,
// which the click asks for. Firefox for Android has no search API, so the button is not shown there.
// "Search your sites" does the same with the addresses of the user's own sites added to the name.

export const WEB_SEARCH_PERMISSION: { permissions: "search"[] } = { permissions: ["search"] }

const MEDIA_WORD: Partial<Record<CatalogMediaType, string>> = {
    manga: "manga",
    manhwa: "manhwa",
    manhua: "manhua",
    webtoon: "webtoon",
    novel: "novel"
}

// The title's name, plus its media type word when known ("Solo Leveling manhwa"). Nothing else.
export function webSearchText(title: { title: string; mediaType: CatalogMediaType | null }): string {
    const name = sanitizePageText(title.title, 150)
    if (!name) return ""
    const word = title.mediaType ? MEDIA_WORD[title.mediaType] : undefined
    return word && !name.toLocaleLowerCase("en").includes(word) ? `${name} ${word}` : name
}

// Search engines cut long queries, so "Search your sites" names at most this many sites.
export const SITE_SEARCH_HOST_LIMIT = 8

export type SiteSearch = { text: string; hosts: string[]; total: number; capped: boolean }

const PLAIN_HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/

// "Search your sites": the title's name limited to the user's own sites with site: operators, for the
// browser's default search engine. The hosts come from the user's own library, most-read first; anything
// that is not a plain host name is dropped so it cannot add other search operators.
export function siteSearchText(
    title: string,
    hosts: readonly string[],
    limit = SITE_SEARCH_HOST_LIMIT
): SiteSearch | null {
    const name = sanitizePageText(title, 150)
    const plain = [
        ...new Set(
            hosts.map(host =>
                host
                    .trim()
                    .toLowerCase()
                    .replace(/^www\./, "")
            )
        )
    ].filter(host => PLAIN_HOST.test(host))
    if (!name || plain.length === 0) return null
    const shown = plain.slice(0, Math.max(1, limit))
    return {
        text: `${name} ${shown.map(host => `site:${host}`).join(" OR ")}`,
        hosts: shown,
        total: plain.length,
        capped: plain.length > shown.length
    }
}

type SearchApi = {
    query?: (options: { text: string; disposition?: string }) => Promise<void> | void
    search?: (options: { query: string; disposition?: string }) => Promise<void> | void
}

// Chrome's search.query and Firefox's search.search both use the default engine.
export async function runWebSearch(
    api: SearchApi | undefined,
    text: string,
    browserName: string | undefined
): Promise<boolean> {
    if (!api || !text) return false
    try {
        if (browserName === "firefox" && typeof api.search === "function") {
            await api.search({ query: text, disposition: "NEW_TAB" })
            return true
        }
        if (typeof api.query === "function") {
            await api.query({ text, disposition: "NEW_TAB" })
            return true
        }
        return false
    } catch {
        return false
    }
}

export const webSearchAvailable = (os: string | undefined): boolean => os !== "android"
