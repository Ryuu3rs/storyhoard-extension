// A metadata provider resolves catalog metadata (status, cover, genres, tags,
// oneshot flag, cross-id) for a title by name, independent of the mirror it was added
// from. This is the robust alternative to scraping status/genres in every source
// adapter: look the title up once in a proper catalog and cache the answer.
//
// The extension resolves through a chain of providers (the self-hosted VPS catalog
// first, then AniList directly as a fallback) - see metadata/index.ts. The same
// resolved anilistId is reused for status/cover enrichment AND personal-list sync.

import type { RecCandidate } from "./recommendations"

export type MangaStatus = "unknown" | "ongoing" | "completed" | "hiatus" | "cancelled"

export type MetadataResult = {
    // AniList media id, cached on the manga for reuse by enrichment and sync.
    anilistId?: number
    // MAL id (from Jikan fallback or AniList idMal) - the cross-tracker pivot id.
    malId?: number
    title?: string
    status?: MangaStatus
    coverUrl?: string
    genres?: string[]
    tags?: string[]
    // AniList format ONE_SHOT - an authoritative single-chapter signal.
    isOneshot?: boolean
}

export type MetadataQuery = {
    title: string
    sourceId?: string
    sourceMangaId?: string
}

export interface MetadataProvider {
    readonly name: string
    // null on no match. `onFailure` is called when the catalog gave no answer, which says nothing about a match.
    resolve(query: MetadataQuery, onFailure?: (error?: unknown) => void): Promise<MetadataResult | null>
    getByAnilistId?(id: number): Promise<MetadataResult | null>
    // Every Latin search title AniList knows for a media id, best-first (english,
    // romaji, then synonyms). Lets the source resolver try tracker-authoritative
    // title variants against source search when a scanlation site indexes a title
    // differently from the mirror it was added under. Returns [] on no match or any
    // network/parse failure so callers can fall back to the local title.
    resolveSearchTitles?(anilistId: number): Promise<string[]>
    // Titles that "readers who liked this also liked", for the Suggestions engine.
    // Returns [] on no match or any network/parse failure so callers can fall through.
    getRecommendations?(id: number): Promise<RecCandidate[]>
    // Direct sequels/side-stories of a title, for the "continue the series" rail.
    // Returns [] on no match or any network/parse failure.
    getSequels?(id: number): Promise<RecCandidate[]>
    // Highest-rated titles in a genre, used only to backfill a thin suggestions pool.
    // Returns [] on no match or any network/parse failure.
    browseByGenre?(genre: string, perPage?: number): Promise<RecCandidate[]>
}
