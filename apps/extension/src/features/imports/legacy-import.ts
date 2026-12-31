import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import { deriveChapterShape, isLanguageFolder } from "@amr/source-engine"
import { sourceRegistry } from "@amr/sources"
import { ADDRESS_DECIMAL, addressDecimalText, UNNUMBERED_SORT_KEY } from "@amr/source-sdk"
import { LAB_BUILD } from "../../build-flavor"
import type { HistoryEvent, LibraryManga, PageBookmark } from "../../core/db/database"

type LegacyManga = {
    m?: string
    n?: string
    u?: string
    l?: string
    ut?: number
    g?: string
    wt?: boolean
    // The tags of the title.
    c?: string[]
    // Last-read chapter object present in newer old-AMR exports: cn.name carries the
    // human chapter label ("Chapter 185", "Ch.112", "Episode 185", "85 - Message"),
    // which yields the read number even for sources whose chapter URL has none
    // (MangaDex uuid, Weeb Central ulid). Absent in older exports.
    cn?: { name?: string; url?: string }
}
// A legacy page bookmark: a specific page within a chapter. u=manga url, c=chapter
// url, h=chapter label, a=page number (1-based, as a string), s=page image url.
type LegacyBookmark = {
    m?: string
    n?: string
    u?: string
    c?: string
    h?: string
    o?: string
    t?: string
    s?: string
    a?: string
}
type LegacyExport = { mangas: LegacyManga[]; bookmarks?: LegacyBookmark[] }

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MANGA_PATH_MARKERS = ["manga", "comic", "comics", "series", "manhwa", "manhua", "title", "read"]
const SECTION_FOLDER = /^(?:novels?|webtoons?|books?|chapters?|episodes?|viewer|reader)$/i
const isMarker = (segment: string) => MANGA_PATH_MARKERS.includes(segment.toLowerCase())

// Old AMR stored URLs on domains that have since changed or that the new registry lists under a different canonical hostname.
//
// Every value here MUST be an official adapter id or a profile id the migration seed registers
// (packages/sources/migration-seed.json), which only the local testing build carries.
// An alias whose target has since been retired is worse than no alias at all: it produces
// a real-looking sourceId (no dot) that App.svelte's reconcile-needed check
// (`m.sourceId.includes(".")`) never flags, so the import silently fails every future
// update check with no reconcile UI ever offered. Domains with no alias fall through to
// `resolvedSourceId = primary.hostname` below (a dot-containing id), which IS caught by
// that check - so when an adapter is retired, remove its aliases here rather than leaving
// them pointing at a dead id. For the same reason the shipped build, which has no seed, keeps
// only the official aliases.
const LEGACY_DOMAIN_ALIASES: Readonly<Record<string, string>> = {
    // MangaDex - old AMR stored numeric chapter IDs (pre-UUID era) which the adapter's
    // match() rejects; fall back via alias so the source is still recognised as mangadex.
    "mangadex.org": "mangadex",
    "www.mangadex.org": "mangadex",
    ...(LAB_BUILD
        ? {
              "asura.gg": "asurascans",
              "www.asurascans.com": "asurascans",
              "asuratoon.com": "asurascans",
              "www.asuratoon.com": "asurascans",
              "mangaread.org": "mangaread",
              "dynasty-scans.com": "dynasty-scans",
              "mangasushi.net": "mangasushi",
              "www.weebcentral.com": "weebcentral",
              "www.tritinia.org": "tritinia",
              "manhwatop.com": "manhwatop"
          }
        : {})
}

export function isLegacyExport(raw: unknown): raw is LegacyExport {
    if (typeof raw !== "object" || raw === null) return false
    const obj = raw as Record<string, unknown>
    return Array.isArray(obj.mangas) && obj.format === undefined
}

function parseUrl(value: string | undefined): URL | undefined {
    if (!value) return undefined
    try {
        const u = new URL(value)
        return u.protocol === "http:" || u.protocol === "https:" ? u : undefined
    } catch {
        return undefined
    }
}

function adapterIdFor(url: URL): string | undefined {
    const adapter = sourceRegistry.match(url)
    if (adapter) return adapter.manifest.id
    return LEGACY_DOMAIN_ALIASES[url.hostname.toLowerCase()]
}

const segmentsOf = (u: URL) => u.pathname.split("/").filter(Boolean)

// The series an address names: the folder behind "manga" or the like, unless the engine reads one further on.
function seriesIn(u: URL): string | undefined {
    const segments = segmentsOf(u)
    const markerIndex = segments.findIndex(isMarker)
    const afterMarker = markerIndex >= 0 ? segments[markerIndex + 1] : undefined
    const asPage = `/${segments.join("/").replace(/\.html?$/i, "")}/chapter-1`
    const read = (deriveChapterShape(u.pathname) ?? deriveChapterShape(asPage))?.slug
    if (afterMarker) {
        const isFurther = read && !isLanguageFolder(read) && segments.indexOf(read) > markerIndex + 1
        return isFurther ? read : afterMarker
    }
    const isFolder = (segment: string) => isMarker(segment) || SECTION_FOLDER.test(segment)
    const series = /^(.+?)-chapter[-_](?=\d)/i.exec(segments.at(-1) ?? "")?.[1] ?? read
    if (series && !isFolder(series)) return series
    return segments.find(segment => !isFolder(segment) && !isLanguageFolder(segment))
}

// What releases up to 0.35.3 took for it: the first folder, where nothing else told.
function seriesUpTo0353(u: URL): string {
    const segments = segmentsOf(u)
    const markerIndex = segments.findIndex(isMarker)
    const afterMarker = markerIndex >= 0 ? segments[markerIndex + 1] : undefined
    if (afterMarker) return afterMarker
    const last = segments[segments.length - 1] ?? ""
    const readerStyle = last.match(/^(.*?)-chapter[-_]/i)
    if (readerStyle?.[1]) return readerStyle[1]
    return segments[0] ?? ""
}

function mangadexId(u: URL, kind: "title" | "chapter"): string | undefined {
    const segments = u.pathname.split("/").filter(Boolean)
    const i = segments.indexOf(kind)
    const id = i === -1 ? undefined : segments[i + 1]
    return id && UUID_PATTERN.test(id) ? id.toLowerCase() : undefined
}

const CHAPTER_IN_URL = new RegExp(`chapter[-_ ]?(\\d+${ADDRESS_DECIMAL})`, "i")

function chapterNumberFrom(url: string): number | undefined {
    // "chapter-101", "chapter_101", "chapter 101.5", plus the "chapter-101-5" dash
    // convention meaning 101.5 (lhtranslation/asura) - the dash decimal is normalised.
    const chapter = url.match(CHAPTER_IN_URL)
    if (chapter?.[1] !== undefined) return Number(addressDecimalText(chapter[1]))
    // fanfox / mangahere address chapters by a /cNNN/ path segment (e.g. /c112/, /c045/)
    const cPath = url.match(/\/c(\d+(?:\.\d+)?)(?:\/|$|\?)/i)
    if (cPath?.[1] !== undefined) return Number(cPath[1])
    // Webtoons uses episode_no=N query param instead of /chapter-N/ path segments
    const episode = url.match(/[?&]episode_no=(\d+)/i)
    if (episode?.[1] !== undefined) return Number(episode[1])
    return undefined
}

// Reads the chapter number from a human label such as "Chapter 185 - Dark Lord",
// "Ch.112", "Episode 185", "Chapter 23.7", or "85 - Message". Prefers an explicit
// chapter/episode marker, then falls back to the first number in the label. This is
// the only read-position signal for sources whose chapter URL carries no number
// (MangaDex uuid, Weeb Central ulid), via the legacy `cn.name` field.
function chapterNumberFromLabel(label: string | undefined): number | undefined {
    if (!label) return undefined
    const marked = label.match(/\b(?:chapter|chap|ch|episode|ep)\b\.?\s*#?\s*(\d+(?:\.\d+)?)/i)
    if (marked?.[1] !== undefined) return Number(marked[1])
    const first = label.match(/(\d+(?:\.\d+)?)/)
    return first?.[1] !== undefined ? Number(first[1]) : undefined
}

function sanitizeKey(u: URL, search = ""): string {
    return `${u.hostname}${u.pathname}${search}`.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "") || u.hostname
}

// Derives the canonical manga id (and source identity) from a manga URL + a chapter
// URL, exactly as a library entry is keyed. Shared by convertEntry and the bookmark
// converter so a bookmark attaches to the same manga id the import creates instead of
// being dropped as an orphan. The ids in `shared` stand for several series of the file, so
// each of those is known by its whole address instead.
function deriveMangaIdentity(
    mangaUrl: string | undefined,
    chapterUrl: string | undefined,
    shared: ReadonlySet<string>
): {
    id: string
    // Its id as releases up to 0.35.3 made it.
    oldId: string
    resolvedSourceId: string
    known: boolean
    sourceMangaId: string | undefined
    mangaUrlParsed: URL | undefined
    chapterUrlParsed: URL | undefined
    primary: URL
} | null {
    const mangaUrlParsed = parseUrl(mangaUrl)
    const chapterUrlParsed = parseUrl(chapterUrl)
    const primary = mangaUrlParsed ?? chapterUrlParsed
    if (!primary) return null

    const sourceId = adapterIdFor(primary) ?? (chapterUrlParsed ? adapterIdFor(chapterUrlParsed) : undefined)
    const known = sourceId !== undefined
    const resolvedSourceId = sourceId ?? primary.hostname

    const isMangaDex = resolvedSourceId === "mangadex"
    const isWebtoons = resolvedSourceId === "webtoons"
    const seriesOf = (slugOf: typeof seriesIn) =>
        isMangaDex
            ? mangaUrlParsed
                ? mangadexId(mangaUrlParsed, "title")
                : undefined
            : isWebtoons
              ? (primary.searchParams.get("title_no") ?? undefined)
              : slugOf(primary) || undefined
    const sourceMangaId = seriesOf(seriesIn)
    const idOf = (series: string | undefined) => `${resolvedSourceId}:manga:${series ?? sanitizeKey(primary)}`
    const [id, oldId] = [idOf(sourceMangaId), idOf(seriesOf(seriesUpTo0353))]
    const identity = { id, oldId, resolvedSourceId, known, sourceMangaId, mangaUrlParsed, chapterUrlParsed, primary }
    if (!mangaUrlParsed || isMangaDex || isWebtoons || !shared.has(id)) return identity
    const wholeAddress = sanitizeKey(mangaUrlParsed, mangaUrlParsed.search)
    return { ...identity, id: `${resolvedSourceId}:manga:${wholeAddress}`, sourceMangaId: undefined }
}

const addressOf = (url: URL) => `${url.pathname.replace(/\/+$/, "")}${url.search}`

// The ids that entries of different names and addresses come to: a site can keep every series under one folder
// ("/series/en/name") or one page ("/series.php?id=12"), and the id is made of a single part of the address.
function sharedIds(entries: readonly unknown[]): Set<string> {
    const series = new Map<string, { title: string; address: string }>()
    const shared = new Set<string>()
    for (const entry of entries) {
        const converted = safeConvert(entry, (one: LegacyManga) => convertEntry(one))
        const page = parseUrl(converted?.manga.mangaUrl)
        if (!converted || !page) continue
        const { id, normalizedTitle: title } = converted.manga
        const address = addressOf(page)
        const first = series.get(id)
        if (!first) series.set(id, { title, address })
        else if (first.title !== title && first.address !== address) shared.add(id)
    }
    return shared
}

function convertEntry(
    entry: LegacyManga,
    shared: ReadonlySet<string> = new Set()
): {
    manga: LibraryManga
    oldId: string
    sourceLink?: SourceLinkRecord
    chapter?: ChapterRecord
    history?: HistoryEvent
} | null {
    const title = entry.n?.trim()
    if (!title) return null

    const identity = deriveMangaIdentity(entry.u, entry.l, shared)
    if (!identity) return null
    const { id, oldId, resolvedSourceId, known, sourceMangaId, mangaUrlParsed, chapterUrlParsed, primary } = identity
    const isMangaDex = resolvedSourceId === "mangadex"
    const now = typeof entry.ut === "number" && Number.isInteger(entry.ut) && entry.ut >= 0 ? entry.ut : Date.now()
    const sourceUrl = (chapterUrlParsed ?? mangaUrlParsed ?? primary).toString()
    // Prefer the cn.name label (works for uuid/ulid sources), then cn.url, then fall
    // back to the last-read chapter URL. MangaDex is excluded only from the URL path
    // (its uuid carries no number and pre-UUID numeric ids must not be misread as one);
    // its cn.name still yields the number.
    const lastReadNumber =
        chapterNumberFromLabel(entry.cn?.name) ??
        (entry.cn?.url ? chapterNumberFrom(entry.cn.url) : undefined) ??
        (!isMangaDex && entry.l ? chapterNumberFrom(entry.l) : undefined)

    const manga: LibraryManga = {
        id,
        title,
        normalizedTitle: title.toLocaleLowerCase("en").replace(/\s+/g, " "),
        authors: [],
        status: "unknown",
        addedAt: now,
        updatedAt: now,
        sourceId: resolvedSourceId,
        sourceUrl,
        ...(sourceMangaId ? { sourceMangaId } : {}),
        ...(mangaUrlParsed ? { mangaUrl: mangaUrlParsed.toString() } : {}),
        ...(lastReadNumber !== undefined ? { lastReadChapterNumber: lastReadNumber } : {}),
        ...(Array.isArray(entry.c) && entry.c.length > 0 ? { categories: entry.c } : {}),
        ...(known ? {} : { manualTracking: true })
    }

    const linkUrl = mangaUrlParsed ?? (known ? chapterUrlParsed : undefined)
    const sourceLink: SourceLinkRecord | undefined =
        known && linkUrl
            ? {
                  mangaId: id,
                  sourceId: resolvedSourceId,
                  url: linkUrl.toString(),
                  ...(sourceMangaId ? { sourceMangaId } : {}),
                  title,
                  ...(entry.g ? { language: entry.g } : {}),
                  addedAt: now,
                  updatedAt: now
              }
            : undefined

    let chapter: ChapterRecord | undefined
    let history: HistoryEvent | undefined
    if (chapterUrlParsed && lastReadNumber !== undefined) {
        const chapterId = `${id}:ext:ch-${lastReadNumber}`
        chapter = {
            id: chapterId,
            mangaId: id,
            sourceId: resolvedSourceId,
            title: entry.cn?.name?.trim() || `Chapter ${lastReadNumber}`,
            url: chapterUrlParsed.toString(),
            sortKey: lastReadNumber
        }
        manga.lastReadChapterId = chapterId
        manga.lastReadChapterUrl = chapter.url
        manga.latestChapterId = chapterId
        manga.latestChapterNumber = lastReadNumber
        manga.lastReadAt = now
        history = { mangaId: id, chapterId, type: "completed", occurredAt: now }
    } else if (chapterUrlParsed && known && entry.l) {
        // Known source with a last-read chapter URL but no derivable number (e.g. a
        // MangaDex/Weeb Central export with no cn label - the uuid/ulid carries no
        // number). Preserve the URL so the title reads as "Read" not "Unread",
        // resume-from-last-read works, and a later same-source relink can recover the
        // number by matching this URL (see matchReadChapterByUrl). sortKey is
        // UNNUMBERED; latest is left unset for the first update check to fill in.
        const chapterId = `${id}:ext:lastread`
        chapter = {
            id: chapterId,
            mangaId: id,
            sourceId: resolvedSourceId,
            title: entry.cn?.name?.trim() || "Last read",
            url: chapterUrlParsed.toString(),
            sortKey: UNNUMBERED_SORT_KEY
        }
        manga.lastReadChapterId = chapterId
        manga.lastReadAt = now
        history = { mangaId: id, chapterId, type: "completed", occurredAt: now }
    }

    return {
        manga,
        oldId,
        ...(sourceLink ? { sourceLink } : {}),
        ...(chapter ? { chapter } : {}),
        ...(history ? { history } : {})
    }
}

// Converts a legacy page bookmark into a new-format PageBookmark. Keyed to the same
// manga id convertEntry produces (via deriveMangaIdentity) so it attaches to the
// imported title. The legacy page number `a` is 1-based (it matches the 1-based page
// image filename, e.g. "3-<hash>.jpg"); the reader's pageIndex is 0-based, so it maps
// to a - 1. The primary key follows the app's `${chapterId}:${pageIndex}` convention.
function convertBookmark(bm: LegacyBookmark, shared: ReadonlySet<string>): PageBookmark | null {
    const identity = deriveMangaIdentity(bm.u, bm.c, shared)
    if (!identity || !identity.chapterUrlParsed) return null
    const { id: mangaId, chapterUrlParsed } = identity

    // Token derived from the full chapter URL path AND query. Using only the last path
    // segment collapsed every chapter of a query-addressed source to one id (Webtoons
    // paths all end in "viewer"; the episode lives in ?episode_no=N), so bookmarks in
    // different episodes shared a primary key and all but one were deduped away.
    const chapterToken =
        `${chapterUrlParsed.pathname}${chapterUrlParsed.search}`.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "") ||
        chapterUrlParsed.hostname
    const chapterId = `${mangaId}:ext:${chapterToken}`

    const pageNumber = Number(bm.a)
    const pageIndex = Number.isFinite(pageNumber) && pageNumber > 1 ? Math.floor(pageNumber) - 1 : 0

    return {
        id: `${chapterId}:${pageIndex}`,
        mangaId,
        chapterId,
        pageIndex,
        mangaTitle: bm.n?.trim() ?? "",
        chapterTitle: bm.h?.trim() ?? "",
        chapterUrl: chapterUrlParsed.toString(),
        addedAt: Date.now()
    }
}

// A legacy file is hand-editable JSON, so one entry can be null, a string, or carry a number
// where a string belongs. That entry is skipped and counted rather than aborting the import.
function safeConvert<E, R>(entry: unknown, convert: (entry: E) => R | null): R | null {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null
    try {
        return convert(entry as E)
    } catch {
        return null
    }
}

export function migrateLegacyImport(raw: unknown): {
    envelope: unknown
    migrated: boolean
    converted: number
    skipped: number
    needsAttention: string[]
} {
    if (!isLegacyExport(raw)) {
        return { envelope: raw, migrated: false, converted: 0, skipped: 0, needsAttention: [] }
    }

    const byId = new Map<string, NonNullable<ReturnType<typeof convertEntry>>>()
    const shared = sharedIds(raw.mangas)
    let skipped = 0

    for (const entry of raw.mangas) {
        const converted = safeConvert(entry, (one: LegacyManga) => convertEntry(one, shared))
        if (!converted) {
            skipped += 1
            continue
        }
        // A series listed twice (one entry per language) is one title, at the further of its places, with all its tags.
        const { id, lastReadChapterNumber: place = -1 } = converted.manga
        const listed = byId.get(id)
        const tags = new Set([listed, converted].flatMap(copy => copy?.manga.categories ?? []))
        const kept = listed && place <= (listed.manga.lastReadChapterNumber ?? -1) ? listed : converted
        if (tags.size > 0) kept.manga.categories = [...tags]
        byId.set(id, kept)
    }
    const entries = [...byId.values()]
    const manga = entries.map(entry => entry.manga)

    const pageBookmarks: PageBookmark[] = []
    const seenBookmarks = new Set<string>()
    const bookmarks: unknown[] = Array.isArray(raw.bookmarks) ? raw.bookmarks : []
    for (const bm of bookmarks) {
        const converted = safeConvert(bm, (one: LegacyBookmark) => convertBookmark(one, shared))
        if (!converted || seenBookmarks.has(converted.id)) continue
        seenBookmarks.add(converted.id)
        pageBookmarks.push(converted)
    }

    return {
        envelope: {
            format: "all-mangas-reader",
            version: 1,
            exportedAt: Date.now(),
            data: {
                fromOldApp: true,
                manga,
                oldIds: Object.fromEntries(
                    entries.flatMap(({ manga: { id }, oldId }) => (id === oldId ? [] : [[id, oldId]]))
                ),
                sourceLinks: entries.flatMap(entry => entry.sourceLink ?? []),
                chapters: entries.flatMap(entry => entry.chapter ?? []),
                progress: [],
                historyEvents: entries.flatMap(entry => entry.history ?? []),
                pageBookmarks
            }
        },
        migrated: true,
        converted: manga.length,
        skipped,
        needsAttention: manga.filter(row => row.manualTracking).map(row => row.id)
    }
}
