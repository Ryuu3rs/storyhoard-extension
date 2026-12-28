import type { ChapterRecord, MangaRecord } from "@amr/contracts"
import type { ZodType } from "zod"

export type SourcePageMatch = "chapter" | "manga" | "none"

export type SourceCapability = "chapters" | "manga" | "pages"

export type SourceManifest = {
    id: string
    name: string
    domains: string[]
    languages: string[]
    capabilities: SourceCapability[]
    requestRateLimit: {
        requests: number
        intervalMs: number
    }
    fixtureVersion: number
    homepage?: string
    // Hosts whose API rules require a client to identify itself truthfully. The extension's own
    // background requests to these hosts carry its real name instead of the browser's User-Agent.
    identifiedRequestHosts?: readonly string[]
    // Where readers can tip the site's own team (Ko-fi, Patreon...). Shown next to the
    // extension's own support link, always labelled so the two are never confused.
    supportUrl?: string
    // Optional extra host-permission origin patterns for cover/page-image CDN hosts
    // that differ from the adapter's own site domain(s) - e.g. a separate subdomain
    // (storage.example.com) or an entirely different CDN host. Additive: adapters
    // that omit this are unaffected. Per-family origin generators (madaraOrigins,
    // mangaStreamOrigins, mangaBuddyOrigins, fanfoxFamilyOrigins) fold this into the
    // origins they export, and permissions.ts folds those into SOURCE_ORIGINS - so a
    // site's image CDN is granted automatically instead of needing a manual patch to
    // BASE_SOURCE_ORIGINS every time a user hits a CORS error in the console.
    imageOrigins?: readonly string[]
}

export type SourceManga = {
    manga: MangaRecord
    sourceId: string
    sourceMangaId: string
    url: string
    // Other ids this series may be saved under, when the id could only be guessed before (a chapter's
    // address can keep a series name the site has since changed).
    formerSourceMangaIds?: readonly string[]
}

export type MovedSeries = {
    sourceMangaId: string
    mangaUrl: string
    title?: string
}

export type SourceChapter = ChapterRecord & {
    sourceChapterId: string
    language: string
}

export type ResolvedPage = {
    id: string
    url: string
}

export type ResolvedChapter = {
    manga: SourceManga
    chapter: SourceChapter
    pages: ResolvedPage[]
}

export type ResolveMangaInput = {
    url?: URL
    sourceMangaId?: string
}

export type ListChaptersInput = {
    manga: SourceManga
    languages?: readonly string[]
    limit?: number
    // The highest chapter sortKey the caller already holds. A paginated list may stop once it reaches it.
    knownLatestSortKey?: number
    // The chapter last read, whose language an added site lists the title in.
    lastReadUrl?: string | undefined
    // For a source whose page can hold only a part of its list and that looks further when it does.
    further?: FurtherLists
}

export type FurtherLists = {
    // Look further although the page's links reach what the caller holds.
    isShort?: boolean
    // The address this site's pages name goes on where the data in them ends, so it is asked although the data reaches.
    isPastData?: boolean
    // Whether an address the page names for its list may be asked. Allowed unless told otherwise.
    mayAsk?: boolean
    // Whether an address in the page's data can be the title's, on a site where other titles have the same numbers.
    isOwn?: (address: string) => boolean
    onRead?: (read: FurtherRead) => void
}

// Highest chapter numbers, -1 where nothing was listed.
export type FurtherRead = {
    links: number
    // Of everything read before the list that went furthest. The same as `links` when none went past them.
    cheaper: number
    // Where that list was.
    step?: "data" | "address"
    // What the address the page names for its list brought. Undefined when none was wanted. "gone" is a 404, "failed" any
    // other answer without a list: neither tells whether there is more. "unasked": `mayAsk` did not allow it.
    address?: "more" | "nothing" | "gone" | "failed" | "unasked"
    // That address is one page of the list, and there are more after it.
    goesOn?: boolean
}

export type ResolveChapterInput = {
    url?: URL
    sourceChapterId?: string
}

export type SourceSearchResult = {
    sourceId: string
    sourceMangaId: string
    title: string
    url: string
    coverUrl?: string
    // Latest hosted chapter number/label if the search surface exposes it - lets
    // the UI show which mirrors are actively updated (G7).
    latestChapter?: string
    // Alternate/native/romanized titles the source's search API returned for this
    // result. Optional - most adapters don't populate it. Lets client-side query
    // filters match on alt titles even when the query doesn't appear in `title`.
    altTitles?: string[]
    // The source itself rates the title adult. Optional: most adapters cannot tell.
    isAdult?: boolean
}

export type SourceRequestOptions = {
    headers?: Readonly<Record<string, string>>
    // Sent once: what fails is not tried again.
    once?: boolean
}

export interface SourceRequestClient {
    getJson<T>(url: URL, schema: ZodType<T>, options?: SourceRequestOptions): Promise<T>
    getText(url: URL, options?: SourceRequestOptions): Promise<string>
    postForm(url: URL, params: Record<string, string>, options?: SourceRequestOptions): Promise<string>
    // POST a JSON body (Content-Type: application/json) and validate the JSON response
    // against a schema. For APIs that require a real `application/json` request body -
    // postForm always sends `application/x-www-form-urlencoded`, which some JSON-only
    // APIs reject outright.
    postJson<T>(url: URL, body: unknown, schema: ZodType<T>, options?: SourceRequestOptions): Promise<T>
}

export type SourceLogger = {
    debug(message: string, details?: Readonly<Record<string, unknown>>): void
    warn(message: string, details?: Readonly<Record<string, unknown>>): void
}

export type SourceContext = {
    request: SourceRequestClient
    now(): number
    logger: SourceLogger
}

export interface SourceAdapter {
    readonly manifest: SourceManifest
    match(url: URL): SourcePageMatch
    resolveManga(input: ResolveMangaInput, context: SourceContext): Promise<SourceManga>
    listChapters(input: ListChaptersInput, context: SourceContext): Promise<SourceChapter[]>
    resolveChapter(input: ResolveChapterInput, context: SourceContext): Promise<ResolvedChapter>
    // Optional: fetch just the cover image URL for a series, by its source manga id
    // and/or manga page URL. Used to backfill covers for library entries that were
    // added by reading a chapter (which may not carry a reliable cover).
    resolveCover?(input: { sourceMangaId?: string; url?: URL }, context: SourceContext): Promise<string | undefined>
    // Optional: where a series lives now, once its saved address stops working. Sites rename a series
    // but keep its old chapter addresses, and a chapter page links the series it belongs to. Null when
    // it cannot be found out.
    findMovedSeries?(
        input: { sourceMangaId: string; title: string; chapterUrls: readonly URL[] },
        context: SourceContext
    ): Promise<MovedSeries | null>
    // Optional: fetch a title's genre/tag names so the app can suggest tags. Best
    // effort - adapters return [] rather than throwing when genres aren't available.
    resolveGenres?(input: { sourceMangaId?: string; url?: URL }, context: SourceContext): Promise<string[]>
    // Optional: the series a source would list under `slug`, read from its own series page. Null when the
    // page does not exist or names no series. Unlike resolveManga it never makes a title up from the slug,
    // so a caller can tell a real series page from a site that answers every address.
    findSeriesBySlug?(
        slug: string,
        context: SourceContext
    ): Promise<{ sourceMangaId: string; url: string; title: string } | null>
    // Optional: search this source for a title. Adapters that can't search omit it.
    search?(query: string, context: SourceContext): Promise<SourceSearchResult[]>
    // Optional: the chapter number a visit to this address is recorded under, read without network. Undefined
    // when the address alone does not name one.
    chapterNumberOf?(url: URL): number | undefined
    // Optional: derive manga ID and list URL from a chapter URL without network.
    // Used to prime the chapter list for panel prev/next when chapter resolve fails (bot-block).
    parseMangaUrl?(url: URL): { sourceMangaId: string; mangaUrl: string } | null
    // Optional: collapse a source manga id / slug to a rotation-stable canonical form. Sites
    // like Asura rotate a per-series slug hash, so the raw id changes over time even though it
    // is the same series. External-chapter tracking uses this to match a rotated chapter URL
    // back to the existing library entry instead of forking a duplicate. Return the input
    // unchanged when there is nothing to normalize.
    normalizeSourceMangaId?(sourceMangaId: string): string
    // Optional: return the URL of the chapter-list page for this series.
    // When listChapters returns 0 results (list page is JS-rendered and the service
    // worker fetch returns empty HTML), background.ts falls back to tab-injecting
    // this URL and mining episode links from the fully-rendered DOM.
    getChapterListUrl?(sourceMangaId: string, mangaUrl: string): string | null
    // Optional: when true and a service-worker listChapters returns 0 (the manga page
    // is bot-walled / behind Cloudflare so a plain SW fetch 403s), the extension
    // tab-renders the manga page URL and re-runs THIS adapter's listChapters against
    // that HTML. Unlike getChapterListUrl (which mines <a> links from a standalone list
    // page), this reuses the adapter's own parse - for sources like Comix that synthesise
    // the whole list from one SSR field (latestChapter) the browser-rendered page exposes.
    chapterListViaMangaPageTab?: boolean
    // Optional: the same extraction listChapters runs, over HTML the caller already holds (a page
    // rendered in a tab). No request is made. Used for sources whose list is built in the browser.
    listChaptersFromHtml?(input: ListChaptersInput, html: string): SourceChapter[]
    // Optional: the page a background tab should render to read this series' chapter list, when it
    // is not the series page itself.
    chapterListRenderUrl?(sourceMangaId: string, mangaUrl: string): string
}
