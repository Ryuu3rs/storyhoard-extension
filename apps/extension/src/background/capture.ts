import { stripSlugHash } from "@amr/source-engine"
import {
    SourceChallengeError,
    SourceRequestError,
    type SourceAdapter,
    type SourceChapter,
    type SourceManga
} from "@amr/source-sdk"
import {
    cacheCover,
    chapterUrlWithoutPage,
    createBackup,
    db,
    EXTERNAL_CHAPTER_TITLE,
    findSameSourceTitle,
    foldVisitRows,
    isSiteWideUrl,
    recordAnalyticsEvent,
    removeManga,
    saveProgress,
    saveResolvedChapter,
    trackExternalChapter,
    updateManga,
    type LibraryManga
} from "../database"
import { diag } from "../diag-log"
import { ADD_AVAILABLE_BADGE } from "../follow-all-offer"
import { isHostnameTitle } from "../fix-it-groups"
import { isProfileSource } from "../arch-sources"
import { findSource, resolveChapterUrl, resolveCoverFor, resolveMangaMetadata } from "../sources"
import { getSettings } from "../settings"
import { scheduleChapterListRefresh } from "./chapter-cache"
import { fetchCoverBlob, isPublicCoverUrl, MAX_COVER_URL_LENGTH } from "./covers"
import { proxiedCoverUrl } from "../cover-crossorigin"
import { adoptFormerSeriesEntries } from "./moved-series"
import { publishLive } from "../live"
import { seriesNameFromPage, type PageNameSignals } from "../series-name"

// URLs currently being captured - deduplicate concurrent calls for the same URL
// (e.g. rapid navigation events or the same URL from multiple listener paths).
const capturingUrls = new Set<string>()

// A page turn in a reader that keeps the page in its address is the same chapter, so it costs no request
// until this wait has passed. A chapter that failed gets a shorter wait, so a page that recovers still counts.
const PAGE_TURN_WAIT_MS = 10 * 60_000
const FAILED_PAGE_TURN_WAIT_MS = 60_000
const pageTurnWaitUntil = new Map<string, number>()

function isPageTurnWaiting(chapterUrl: string): boolean {
    const until = pageTurnWaitUntil.get(chapterUrl)
    if (until === undefined) return false
    if (until > Date.now()) return true
    pageTurnWaitUntil.delete(chapterUrl)
    return false
}

export async function captureChapter(url: string) {
    const chapterUrl = chapterUrlWithoutPage(url)
    const isPageTurn = chapterUrl !== url
    if (capturingUrls.has(chapterUrl) || (isPageTurn && isPageTurnWaiting(chapterUrl))) {
        return { supported: true as const, added: false as const }
    }
    capturingUrls.add(chapterUrl)
    try {
        const result = await doCaptureChapter(chapterUrl)
        if (isPageTurn) {
            pageTurnWaitUntil.set(
                chapterUrl,
                Date.now() + (result.supported && result.added ? PAGE_TURN_WAIT_MS : FAILED_PAGE_TURN_WAIT_MS)
            )
        }
        return result
    } finally {
        capturingUrls.delete(chapterUrl)
    }
}

async function doCaptureChapter(url: string) {
    const parsedUrl = new URL(url)
    const source = findSource(parsedUrl)

    if (!source || source.match(parsedUrl) !== "chapter") {
        return { supported: false as const }
    }

    const settings = await getSettings()
    const markRead = settings.markReadOnVisit ?? true
    if (!settings.autoAdd) {
        // Auto-add is off, so don't create anything - but still advance read progress for a
        // title already in the library (createIfMissing:false), so opening a chapter on the
        // source site of a book you already track keeps your position current.
        if (markRead) {
            let mangaInfo = source.parseMangaUrl?.(parsedUrl) ?? undefined
            let number: number | undefined
            if (!mangaInfo) {
                // The address names only the chapter: the chapter page says which series it belongs to.
                try {
                    const resolved = await resolveChapterUrl(url)
                    mangaInfo = { sourceMangaId: resolved.manga.sourceMangaId, mangaUrl: resolved.manga.url }
                    if (Number.isFinite(resolved.chapter.sortKey)) number = resolved.chapter.sortKey
                } catch {}
            }
            try {
                const tracked = await trackExternalChapter({
                    url,
                    sourceId: source.manifest.id,
                    completed: true,
                    createIfMissing: false,
                    ...(number !== undefined ? { number } : {}),
                    ...(mangaInfo ? { mangaInfo } : {}),
                    ...(source.normalizeSourceMangaId ? { normalizeSlug: source.normalizeSourceMangaId } : {})
                })
                if (tracked.tracked) publishLive(["library", "chapters", "progress"], [tracked.mangaId])
            } catch (error) {
                console.debug("[AMR] mark-read-on-visit (auto-add off) failed", { url, error })
            }
        }
        return { supported: true as const, added: false as const }
    }

    let resolved
    try {
        resolved = await resolveChapterUrl(url)
    } catch (error) {
        // The source's images can't be scraped (anti-scrape / spoiler / dead CDN).
        // Still add the title and track it by URL so the library follows progress
        // even when the chapter only reads on the source site.
        void recordAnalyticsEvent({
            event: "capture_error",
            sourceId: source.manifest.id,
            detail: JSON.stringify({ errorType: classifyError(error) }),
            ts: Date.now()
        })
        const cause = classifyError(error)
        const mangaInfo = source.parseMangaUrl?.(parsedUrl) ?? undefined
        let tracked
        try {
            tracked = await trackExternalChapter({
                url,
                sourceId: source.manifest.id,
                completed: markRead,
                ...(mangaInfo ? { mangaInfo } : {}),
                ...(source.normalizeSourceMangaId ? { normalizeSlug: source.normalizeSourceMangaId } : {})
            })
        } catch (trackError) {
            diag.error("capture", "Chapter not recorded: could not save it", {
                source: source.manifest.id,
                cause,
                path: parsedUrl.pathname,
                error: trackError
            })
            return { supported: true as const, added: false as const }
        }
        if (!tracked.tracked) {
            diag.warn("capture", "Chapter not recorded: its title could not be read and the address names none", {
                source: source.manifest.id,
                cause,
                path: parsedUrl.pathname,
                error
            })
            return { supported: true as const, added: false as const }
        }
        diag.info("capture", "Chapter recorded from its address only", {
            source: source.manifest.id,
            cause,
            path: parsedUrl.pathname,
            title: tracked.title,
            chapter: tracked.chapterNumber,
            created: tracked.created
        })
        // Best-effort: prime the chapter list so the on-page panel can show prev/next.
        // Uses tab injection for JS-rendered list pages (e.g. Webtoons) to get the
        // full episode count, not just what SW-fetch returns. Gate on tracked.created
        // like reader.ts's chapter:track: without it, a fully-populated title (e.g. a
        // oneshot) whose images can't be scraped re-opened the up-to-20-tab crawl on
        // every cooldown-apart revisit. Use tracked.mangaId (the actual DB entry).
        if (mangaInfo && tracked.created) {
            scheduleChapterListRefresh(source, mangaInfo.sourceMangaId, mangaInfo.mangaUrl, tracked.mangaId)
        }
        // The external-track path only has a humanized-slug title and no cover (resolveChapter
        // was blocked). Best-effort pull the real title/cover from the manga page. Retry on ANY
        // visit where the title is still a slug placeholder - not only on first creation: if the
        // manga page was also gated at mint time the title would otherwise stay a slug forever
        // (no periodic job re-derives title). scheduleChapterListRefresh stays created-gated to
        // avoid re-opening the tab-crawl on every revisit.
        if (mangaInfo && (tracked.created || isPlaceholderTitle(tracked.title, mangaInfo.sourceMangaId))) {
            void refreshExternalMangaMetadata(source.manifest.id, mangaInfo, tracked.mangaId)
        }
        publishLive(["library", "chapters"], [tracked.mangaId])
        await flashAddedBadge()
        return { supported: true as const, added: true as const, external: true as const, title: tracked.title }
    }

    await adoptFormerSeriesEntries(resolved.manga)

    // The chapter resolved to a series id the library has no title under, but a title of this source
    // already owns the address (the site moved the series to a new slug since it was added). The visit
    // is that title's: record it there, keeping its id, instead of starting a second title.
    if (!(await db.manga.get(resolved.manga.manga.id))) {
        const owner = await findSameSourceTitle({
            sourceId: source.manifest.id,
            url,
            ...(source.normalizeSourceMangaId ? { normalizeSlug: source.normalizeSourceMangaId } : {})
        })
        if (owner) return await recordOnTrackedTitle(source, resolved.manga, url, markRead)
    }

    void recordAnalyticsEvent({ event: "capture_ok", sourceId: source.manifest.id, ts: Date.now() })
    diag.info("capture", "Chapter recorded", {
        source: source.manifest.id,
        path: parsedUrl.pathname,
        title: resolved.manga.manga.title,
        chapter: resolved.chapter.sortKey
    })

    // A profile (user-added) source resolves a chapter without ever reading the series page, so the
    // title it hands back is the URL slug and there is no cover. Note what is already stored so a
    // real title/cover is neither overwritten by that placeholder nor left unfilled.
    const profileSource = isProfileSource(source.manifest.id)
    const stored = profileSource ? await db.manga.get(resolved.manga.manga.id) : undefined
    const keepStoredIdentity = !!stored && !isPlaceholderTitle(stored.title, resolved.manga.sourceMangaId)
    const needsMetadata = profileSource && !keepStoredIdentity

    await saveResolvedChapter({
        manga: keepStoredIdentity
            ? {
                  ...resolved.manga.manga,
                  title: stored.title,
                  normalizedTitle: stored.normalizedTitle,
                  ...(stored.coverUrl ? { coverUrl: stored.coverUrl } : {})
              }
            : resolved.manga.manga,
        chapter: resolved.chapter,
        sourceLink: {
            mangaId: resolved.manga.manga.id,
            sourceId: resolved.manga.sourceId,
            sourceMangaId: resolved.manga.sourceMangaId,
            url: resolved.manga.url,
            title: resolved.manga.manga.title,
            addedAt: Date.now(),
            updatedAt: Date.now()
        }
    })
    await foldEarlierVisitRows(resolved.manga.manga.id, resolved.chapter, url)
    // Mark the visited chapter read (ratcheting forward only, never regressing) so reading on
    // the source site keeps progress current, same as the AMR reader would. saveResolvedChapter
    // has already written this chapter row, so saveProgress can look up its sortKey.
    if (markRead) {
        try {
            await saveProgress({
                mangaId: resolved.manga.manga.id,
                chapterId: resolved.chapter.id,
                pageIndex: 0,
                pageCount: 1,
                completed: true,
                updatedAt: Date.now()
            })
        } catch (error) {
            console.debug("[AMR] mark-read-on-visit failed", { url, error })
        }
    }

    publishLive(["library", "chapters", "progress"], [resolved.manga.manga.id])

    // Fill the real title and cover from the series page (through the source's own request scope).
    // Fire-and-forget: a gated or failing series page just leaves the placeholder, retried on the
    // next visit because the stored title still equals it.
    if (needsMetadata) {
        void refreshExternalMangaMetadata(
            source.manifest.id,
            { sourceMangaId: resolved.manga.sourceMangaId, mangaUrl: resolved.manga.url },
            resolved.manga.manga.id
        )
    }

    // Best-effort: cache the cover as a Blob so the UI can render it from IndexedDB
    // instead of hotlinking the source CDN on every render. The manga record keeps
    // its real remote coverUrl untouched - a cover-fetch failure here must never
    // fail the capture itself.
    if (resolved.manga.manga.coverUrl) {
        try {
            const blob = await fetchCoverBlob(proxiedCoverUrl(resolved.manga.manga.coverUrl))
            if (blob) await cacheCover(resolved.manga.manga.id, blob)
        } catch (error) {
            console.warn("[AMR] Failed to cache cover", { url: resolved.manga.manga.coverUrl, error })
        }
    } else if (!profileSource) {
        void fillMissingCover(resolved.manga)
    }

    // Fire-and-forget: cache the full chapter list so the on-page panel can
    // show prev/next siblings without a network round-trip on each visit.
    // Dedup by manga so two rapid captures of the same series don't double-fetch.
    scheduleChapterListRefresh(source, resolved.manga.sourceMangaId, resolved.manga.url, resolved.manga.manga.id)

    await flashAddedBadge()
    return { supported: true as const, added: true as const, manga: resolved.manga.manga }
}

async function recordOnTrackedTitle(source: SourceAdapter, resolved: SourceManga, url: string, markRead: boolean) {
    const tracked = await trackExternalChapter({
        url,
        sourceId: source.manifest.id,
        completed: markRead,
        createIfMissing: false,
        mangaInfo: { sourceMangaId: resolved.sourceMangaId, mangaUrl: resolved.url },
        ...(source.normalizeSourceMangaId ? { normalizeSlug: source.normalizeSourceMangaId } : {})
    })
    if (!tracked.tracked) {
        diag.warn("capture", "Chapter not recorded: the title that lists it could not be matched", {
            source: source.manifest.id,
            path: new URL(url).pathname
        })
        return { supported: true as const, added: false as const }
    }
    void recordAnalyticsEvent({ event: "capture_ok", sourceId: source.manifest.id, ts: Date.now() })
    diag.info("capture", "Chapter recorded on the title whose series moved", {
        source: source.manifest.id,
        path: new URL(url).pathname,
        title: tracked.title,
        chapter: tracked.chapterNumber
    })
    publishLive(["library", "chapters", "progress"], [tracked.mangaId])
    await flashAddedBadge()
    return { supported: true as const, added: true as const, external: true as const, title: tracked.title }
}

// A title moved over from a detected site, or recorded from an earlier visit, keeps the row that visit made for
// this chapter. Fold it into the row just saved, so capturing the page again leaves one row and one progress.
async function foldEarlierVisitRows(mangaId: string, chapter: SourceChapter, pageUrl: string): Promise<void> {
    try {
        await db.transaction("rw", [db.manga, db.chapters, db.progress, db.historyEvents], async () => {
            const manga = await db.manga.get(mangaId)
            if (!manga) return
            const urls = [...new Set([chapter.url, pageUrl])]
            const earlier = (await db.chapters.where("url").anyOf(urls).toArray()).filter(
                row => row.mangaId === mangaId && row.id !== chapter.id
            )
            if (earlier.length > 0) await foldVisitRows(manga, earlier, [chapter])
        })
    } catch (error) {
        console.debug("[AMR] Folding an earlier visit row failed", { mangaId, error })
    }
}

// A chapter page may carry no cover, and the startup pass that fills them only runs when the browser restarts.
// The series page has one, so a new title does not have to wait.
async function fillMissingCover(manga: SourceManga): Promise<void> {
    try {
        const stored = await db.manga.get(manga.manga.id)
        if (!stored || stored.coverUrl) return
        const coverUrl = await resolveCoverFor({
            sourceId: manga.sourceId,
            sourceMangaId: manga.sourceMangaId,
            mangaUrl: manga.url
        })
        if (!coverUrl) return
        await updateManga(manga.manga.id, { coverUrl })
        const blob = await fetchCoverBlob(proxiedCoverUrl(coverUrl))
        if (blob) await cacheCover(manga.manga.id, blob)
        publishLive(["library"], [manga.manga.id])
    } catch (error) {
        console.debug("[AMR] Could not fill a missing cover", { mangaId: manga.manga.id, error })
    }
}

const SITE_WIDE_STUB_REPAIR_FLAG = "siteWideStubRepairDone1"
const SITE_WIDE_STUB_MAX_CHAPTERS = 10

function isSiteWideStub(manga: LibraryManga, chapters: readonly { title: string; sortKey: number }[]): boolean {
    if (manga.sourceMangaId !== undefined || manga.manualTracking || !manga.mangaUrl) return false
    if (!isSiteWideUrl(manga.mangaUrl) || manga.title !== new URL(manga.mangaUrl).hostname) return false
    return (
        chapters.length > 0 &&
        chapters.every(chapter => chapter.title === EXTERNAL_CHAPTER_TITLE && !Number.isFinite(chapter.sortKey))
    )
}

// One-time clean-up for the placeholder older versions made when a chapter's title could not be read: an entry
// named after the site, with one row per page turn, that every later chapter on the site landed on. Each real
// chapter in it is recorded again the normal way, then the placeholder and its history go. A renamed entry, or
// one holding a numbered chapter, is left alone.
export async function repairSiteWideStubs(): Promise<void> {
    const stored = await browser.storage.local.get(SITE_WIDE_STUB_REPAIR_FLAG)
    if (stored[SITE_WIDE_STUB_REPAIR_FLAG]) return
    let stubs: { manga: LibraryManga; urls: string[]; rows: number }[]
    try {
        stubs = []
        for (const manga of await db.manga.toArray()) {
            const chapters = await db.chapters.where("mangaId").equals(manga.id).toArray()
            if (!isSiteWideStub(manga, chapters)) continue
            const urls = [...new Set(chapters.map(chapter => chapterUrlWithoutPage(chapter.url)))]
            stubs.push({ manga, urls: urls.slice(0, SITE_WIDE_STUB_MAX_CHAPTERS), rows: chapters.length })
        }
        if (stubs.length > 0) await createBackup("pre-cleanup")
    } catch (error) {
        diag.warn("repair", "Site-wide placeholder check did not run, will retry", error)
        return
    }
    for (const { manga, urls, rows } of stubs) {
        let recorded = 0
        for (const url of urls) {
            const result = await captureChapter(url).catch(() => undefined)
            if (result?.supported && result.added) recorded += 1
        }
        try {
            await removeManga(manga.id)
            diag.warn("repair", "Removed a placeholder named after the site", {
                source: manga.sourceId,
                host: manga.title,
                rows,
                chapters: urls.length,
                recorded
            })
        } catch (error) {
            diag.error("repair", "Could not remove a placeholder named after the site", error)
        }
    }
    await browser.storage.local.set({ [SITE_WIDE_STUB_REPAIR_FLAG]: true })
    if (stubs.length > 0) publishLive(["library", "chapters", "progress"])
}

// Best-effort metadata recovery for an externally-tracked title (added while the chapter
// page was bot-blocked, so it has only a slug title and no cover). New titles only - the
// caller gates on tracked.created - so this never clobbers a title the user renamed. A
// failure here is expected on fully-gated sources and leaves the slug title untouched.
// A raw URL slug ("solo-leveling-season-2"): separator-joined, no whitespace, and all lowercase.
// The lowercase check is what keeps genuinely hyphenated single-token DISPLAY titles - "Spider-Man",
// "Re-Zero", "Kaiju-No8" - from being mistaken for a slug and discarded in favour of the humanized
// placeholder; a real adapter slug is lowercased, a display title keeps its capitals.
export function isSlugLikeTitle(title: string): boolean {
    return /[-_]/.test(title) && !/\s/.test(title) && !/[A-Z]/.test(title)
}

// A title that is still the placeholder derived from the URL: either a raw slug, or the humanized slug
// ("demo title" / "Demo Title") that trackExternalChapter and the profile engine write, with or without
// the per-series hash some sites append ("lantern keeper 3f9c2b71" / "Lantern Keeper"). Unlike isSlugLikeTitle this
// also catches the spaced form, which is what a freshly captured profile-source row carries, so the
// metadata recovery fires for it. Case and separators are ignored, nothing else: "The Hero's Return" is a
// real name for the-hero-s-return, and "Kaiju No. 8" one for kaiju-no-8.
export function isPlaceholderTitle(title: string, sourceMangaId: string): boolean {
    if (isSlugLikeTitle(title) || isHostnameTitle(title) || title.trim() === "Untitled") return true
    const loose = (value: string): string =>
        value
            .toLocaleLowerCase("en")
            .replace(/[\s_-]+/g, " ")
            .trim()
    const slug = loose(decodedSlug(sourceMangaId))
    if (slug.length === 0) return false
    const own = loose(title)
    if (own === slug || own === loose(stripSlugHash(decodedSlug(sourceMangaId)))) return true
    // Older Webtoons rows were named from the title_no key: "Title No:5656".
    const squash = (value: string): string => value.toLocaleLowerCase("en").replace(/[^\p{L}\p{N}]+/gu, "")
    return squash(title) === `titleno${squash(sourceMangaId)}`
}

function decodedSlug(slug: string): string {
    try {
        return decodeURIComponent(slug)
    } catch {
        return slug
    }
}

export async function refreshExternalMangaMetadata(
    sourceId: string,
    mangaInfo: { sourceMangaId: string; mangaUrl: string },
    mangaId: string
): Promise<void> {
    try {
        const meta = await resolveMangaMetadata({
            sourceId,
            sourceMangaId: mangaInfo.sourceMangaId,
            mangaUrl: mangaInfo.mangaUrl
        })
        if (!meta) return
        const patch: Parameters<typeof updateManga>[1] = {}
        // Only replace the title trackExternalChapter already humanized (dashes/underscores
        // -> spaced, title-cased) when resolveManga returned a REAL title, not an adapter's
        // raw-slug fallback (e.g. comix returns "solo-leveling-season-2" on a parse miss).
        // A slug-shaped string - separators and no spaces - is a downgrade, so keep ours.
        // The stored title is read again first: the reader's own page may have named it while
        // the series page was being fetched, and that name is not traded for this one.
        const stored = await db.manga.get(mangaId)
        const storedIsPlaceholder = !stored || isPlaceholderTitle(stored.title, mangaInfo.sourceMangaId)
        if (meta.title && !isSlugLikeTitle(meta.title) && storedIsPlaceholder) {
            patch.title = meta.title
            patch.normalizedTitle = meta.title.toLocaleLowerCase("en").replace(/\s+/g, " ")
        }
        if (meta.coverUrl) patch.coverUrl = meta.coverUrl
        if (Object.keys(patch).length === 0) return
        await updateManga(mangaId, patch)
        if (meta.coverUrl) {
            try {
                const blob = await fetchCoverBlob(proxiedCoverUrl(meta.coverUrl))
                if (blob) await cacheCover(mangaId, blob)
            } catch (error) {
                console.warn("[AMR] Failed to cache external cover", { url: meta.coverUrl, error })
            }
        }
        publishLive(["library"], [mangaId])
    } catch (error) {
        console.debug("[AMR] External metadata refresh failed", { mangaId, error })
    }
}

// Injected into the reader's own tab: the texts that name the page. Self-contained so it can be serialized.
function pageNameInspector(): { url: string } & PageNameSignals {
    const text = (value: string | null | undefined): string => (value ?? "").replace(/\s+/g, " ").trim().slice(0, 400)
    const meta = (property: string): string =>
        text(document.querySelector(`meta[property="${property}"]`)?.getAttribute("content"))
    return {
        url: location.href,
        ogTitle: meta("og:title"),
        siteName: meta("og:site_name"),
        docTitle: text(document.title),
        heading: text(document.querySelector("h1")?.textContent)
    }
}

async function readPageName(tabId: number, pageUrl: URL): Promise<PageNameSignals | undefined> {
    try {
        const results = await browser.scripting.executeScript({ target: { tabId }, func: pageNameInspector })
        const signals = results[0]?.result as ({ url: string } & PageNameSignals) | undefined
        if (!signals) return undefined
        const seen = new URL(signals.url)
        return seen.origin === pageUrl.origin && seen.pathname === pageUrl.pathname ? signals : undefined
    } catch {
        return undefined
    }
}

// Titles whose page was read this session and named nothing better than the title they still carry.
const pageNameSettled = new Set<string>()

// Names a title still called after its address from the series name the reader's own page shows. The user's
// tab is already past any challenge the series page fetch runs into, so it is the one place the name can
// always be read. Only a placeholder is replaced, checked again in the write, so a real name is never
// overwritten. "renamed" and "kept" end the attempts; "unread" means the page had no name to give yet.
export async function nameTitleFromPage(input: {
    tabId: number
    pageUrl: string
    mangaId: string
    sourceMangaId: string
}): Promise<{ outcome: "renamed" | "kept" | "unread"; title?: string }> {
    let pageUrl: URL
    try {
        pageUrl = new URL(input.pageUrl)
    } catch {
        return { outcome: "kept" }
    }
    const stored = await db.manga.get(input.mangaId)
    if (!stored || !isPlaceholderTitle(stored.title, input.sourceMangaId)) return { outcome: "kept" }
    const settledKey = `${input.mangaId}\n${stored.title}`
    if (pageNameSettled.has(settledKey)) return { outcome: "kept" }
    const signals = await readPageName(input.tabId, pageUrl)
    if (!signals) return { outcome: "unread" }
    const name = seriesNameFromPage(signals, { slug: input.sourceMangaId, host: pageUrl.hostname })
    if (!name) return { outcome: "unread" }
    const sameName = (a: string, b: string): boolean =>
        a.toLocaleLowerCase("en").replace(/\s+/g, " ") === b.toLocaleLowerCase("en").replace(/\s+/g, " ")
    const renamed = await db.transaction("rw", db.manga, async () => {
        const row = await db.manga.get(input.mangaId)
        if (!row || !isPlaceholderTitle(row.title, input.sourceMangaId) || sameName(row.title, name)) return false
        await db.manga.update(input.mangaId, {
            title: name,
            normalizedTitle: name.toLocaleLowerCase("en").replace(/\s+/g, " ")
        })
        return true
    })
    if (!renamed) {
        pageNameSettled.add(settledKey)
        return { outcome: "kept" }
    }
    diag.info("capture", "Title named from its page", { source: stored.sourceId, title: name })
    publishLive(["library"], [input.mangaId])
    return { outcome: "renamed", title: name }
}

// A full page load can finish before the visit's capture has written the title, and a reader drawn by its
// own script may set its title late, so the page is looked at again after these waits.
const PAGE_NAME_DELAYS_MS = [0, 1500, 4000]

// The chapter page open in this tab, on a site the extension reads, names the title it was filed under.
export async function nameTitleFromTab(tabId: number, rawUrl: string, firstDelayMs = 0): Promise<void> {
    let url: URL
    try {
        url = new URL(rawUrl)
    } catch {
        return
    }
    const source = findSource(url)
    if (!source || source.match(url) !== "chapter") return
    const info = source.parseMangaUrl?.(url) ?? undefined
    let found: string | undefined
    for (const [attempt, delay] of PAGE_NAME_DELAYS_MS.entries()) {
        const wait = attempt === 0 ? firstDelayMs : delay
        if (wait > 0) await new Promise<void>(resolve => setTimeout(resolve, wait))
        const manga =
            (info ? await db.manga.get(`${source.manifest.id}:manga:${info.sourceMangaId}`) : undefined) ??
            (await findSameSourceTitle({
                sourceId: source.manifest.id,
                url: rawUrl,
                ...(source.normalizeSourceMangaId ? { normalizeSlug: source.normalizeSourceMangaId } : {})
            }))
        if (!manga) continue
        found = manga.id
        const sourceMangaId = manga.sourceMangaId ?? info?.sourceMangaId
        if (!sourceMangaId) break
        const { outcome } = await nameTitleFromPage({ tabId, pageUrl: rawUrl, mangaId: manga.id, sourceMangaId })
        if (outcome !== "unread") break
    }
    // After the name settles, since the cover is matched by it.
    if (found) await coverTitleFromPage({ tabId, pageUrl: rawUrl, mangaId: found })
}

// The site an address belongs to, as its last two host labels: a cover host and the reader often differ only in
// the subdomain ("cdn." and "www.").
function siteOf(raw: string): string | undefined {
    try {
        return new URL(raw).hostname.split(".").slice(-2).join(".")
    } catch {
        return undefined
    }
}

function hostOf(raw: string): string | undefined {
    try {
        return new URL(raw).hostname
    } catch {
        return undefined
    }
}

export type PageCoverRead = { url: string; cover?: string; sizes?: string[] }

// Injected into the reader's own tab: the series cover the page shows, as an address the tab itself loaded.
// An image counts when its alt text is the series' name, it is the only image so named, it has loaded portrait,
// and it is cover-sized: a reader that names every page after the series names more than one, and a page shown
// one at a time is tall and fills the screen. Failing that, the page's share image counts when the page names
// the series, the image is on the page's own site, the page does not show it (a chapter can share its first
// page), and it loads portrait and cover-sized (a logo or banner is not). Self-contained so it can be
// serialized; exported for tests.
export async function pageCoverInspector(name: string): Promise<PageCoverRead> {
    const key = (value: string): string =>
        value
            .normalize("NFKD")
            .replace(/\p{M}/gu, "")
            .toLocaleLowerCase("en")
            .replace(/[^\p{L}\p{N}]+/gu, "")
    const coverSized = (w: number, h: number): boolean => w >= 120 && h >= w * 1.2 && h <= w * 2 && h <= 1100
    const site = (host: string): string => host.split(".").slice(-2).join(".")
    const wanted = key(name)
    const url = location.href
    if (!wanted) return { url }
    const images = Array.from(document.images).slice(0, 400)
    const sourceOf = (img: HTMLImageElement): string =>
        img.currentSrc || img.src || img.getAttribute("data-src") || img.getAttribute("data-url") || ""
    // A loaded wide image (a banner) named after the series is no rival; one not loaded yet could be a page.
    const named = images.filter(
        img =>
            key(img.alt || img.title || "") === wanted &&
            (!img.complete || img.naturalWidth === 0 || img.naturalHeight >= img.naturalWidth * 1.2)
    )
    if (new Set(named.map(sourceOf).filter(Boolean)).size > 1) return { url }
    const shown = named.find(
        img =>
            img.complete &&
            coverSized(img.naturalWidth, img.naturalHeight) &&
            img.getBoundingClientRect().width <= window.innerWidth * 0.6
    )
    if (shown) {
        const src = sourceOf(shown)
        if (!src.startsWith("https://")) return { url }
        // Every size the image offers, so another device's pick of the same cover is recognised.
        const sizes = [shown.src, ...(shown.srcset || "").split(",").map(part => part.trim().split(/\s+/)[0] ?? "")]
            .filter(candidate => candidate.length > 0)
            .map(candidate => {
                try {
                    return new URL(candidate, url).href
                } catch {
                    return ""
                }
            })
            .filter(candidate => candidate.startsWith("https://"))
        return { url, cover: src, sizes: sizes.slice(0, 20) }
    }
    if (named.length > 0) return { url }
    const meta = (property: string): string =>
        document.querySelector(`meta[property="${property}"]`)?.getAttribute("content") ?? ""
    if (!key(`${meta("og:title")} ${document.title}`).includes(wanted)) return { url }
    const share = meta("og:image")
    if (!share) return { url }
    let shareUrl: URL
    try {
        shareUrl = new URL(share, url)
    } catch {
        return { url }
    }
    if (shareUrl.protocol !== "https:" || site(shareUrl.hostname) !== site(location.hostname)) return { url }
    const shareHref = shareUrl.href
    const seen = (img: HTMLImageElement): string[] =>
        [img.currentSrc, img.src, img.getAttribute("data-src"), img.getAttribute("data-url")].filter(
            (s): s is string => typeof s === "string" && s.length > 0
        )
    if (images.some(img => seen(img).some(s => s === shareHref || s === share))) return { url }
    const size = await new Promise<[number, number] | undefined>(resolve => {
        const probe = new Image()
        const timer = setTimeout(() => resolve(undefined), 8000)
        probe.onload = () => {
            clearTimeout(timer)
            resolve([probe.naturalWidth, probe.naturalHeight])
        }
        probe.onerror = () => {
            clearTimeout(timer)
            resolve(undefined)
        }
        probe.src = shareHref
    })
    return size && coverSized(size[0], size[1]) ? { url, cover: shareHref } : { url }
}

const keptCover = (raw: unknown): raw is string =>
    typeof raw === "string" && raw.length <= MAX_COVER_URL_LENGTH && isPublicCoverUrl(raw)

async function readPageCover(
    tabId: number,
    pageUrl: URL,
    name: string
): Promise<{ cover: string; sizes: string[] } | undefined> {
    try {
        const results = await browser.scripting.executeScript({
            target: { tabId },
            func: pageCoverInspector,
            args: [name]
        })
        const read = results[0]?.result as PageCoverRead | undefined
        if (!read || !keptCover(read.cover)) return undefined
        // The tab must still be on the page the visit named: a site that picks the series by query is checked too.
        const seen = new URL(read.url)
        if (seen.origin !== pageUrl.origin || seen.pathname !== pageUrl.pathname || seen.search !== pageUrl.search) {
            return undefined
        }
        const sizes = Array.isArray(read.sizes) ? read.sizes.filter(keptCover).slice(0, 20) : []
        return { cover: read.cover, sizes }
    } catch {
        return undefined
    }
}

// Titles whose page cover was read this session, keyed with the cover they held then.
const pageCoverSettled = new Set<string>()

// Gives a title the cover its own page shows when the title has none that works here: no cover, or one from
// the same site that never reached this device's cache (a share image the site now refuses, or one behind a
// bot check). The user's tab is past any such check and the image has loaded there. A cover cached here, or
// one from anywhere else (a catalog, another source), is never touched, so nothing here races the cover
// backfill or another device. Another size of the same cover, or another cover on the same image host,
// changes nothing either. "saved" and "kept" end the attempts; "unread" means the page showed no cover that
// could be trusted yet.
export async function coverTitleFromPage(input: {
    tabId: number
    pageUrl: string
    mangaId: string
}): Promise<"saved" | "kept" | "unread"> {
    let pageUrl: URL
    try {
        pageUrl = new URL(input.pageUrl)
    } catch {
        return "kept"
    }
    const stored = await db.manga.get(input.mangaId)
    if (!stored) return "kept"
    if ((await db.covers.get(input.mangaId))?.blob) return "kept"
    const storedCover = stored.coverUrl
    if (storedCover !== undefined && siteOf(storedCover) !== siteOf(input.pageUrl)) return "kept"
    const settledKey = `${input.mangaId}\n${storedCover ?? ""}`
    if (pageCoverSettled.has(settledKey)) return "kept"
    const read = await readPageCover(input.tabId, pageUrl, stored.title)
    if (!read) return "unread"
    pageCoverSettled.add(settledKey)
    const { cover, sizes } = read
    if (
        storedCover !== undefined &&
        (storedCover === cover || sizes.includes(storedCover) || hostOf(storedCover) === hostOf(cover))
    ) {
        return "kept"
    }
    const blob = await fetchCoverBlob(proxiedCoverUrl(cover))
    const saved = await db.transaction("rw", [db.manga, db.covers], async () => {
        const row = await db.manga.get(input.mangaId)
        if (!row || row.coverUrl !== storedCover || (await db.covers.get(input.mangaId))?.blob) return false
        await updateManga(input.mangaId, { coverUrl: cover })
        if (blob) await cacheCover(input.mangaId, blob)
        return true
    })
    if (!saved) return "kept"
    pageCoverSettled.add(`${input.mangaId}\n${cover}`)
    diag.info("capture", "Cover taken from its page", { source: stored.sourceId })
    publishLive(["library"], [input.mangaId])
    return "saved"
}

// Alarm that clears the "ADD" badge. A setTimeout does not survive MV3 service-worker
// suspension, so a worker torn down before the timeout fired would leave the badge
// stuck. An alarm wakes the worker to clear it; background.ts also clears it on
// startup as a final net.
export const ADD_BADGE_ALARM_NAME = "amr:clear-add-badge"

export async function clearAddedBadge() {
    await browser.action.setBadgeText({ text: "" })
}

export async function flashAddedBadge() {
    await browser.action.setBadgeBackgroundColor({ color: "#2d8a61" })
    await browser.action.setBadgeText({ text: "ADD" })
    // setTimeout keeps the flash short while the worker stays alive; the alarm is the
    // durable clear for the case where the worker suspends before it fires.
    setTimeout(() => void clearAddedBadge(), 4000)
    // Best-effort: the alarms API is absent in some contexts (and in unit tests); the
    // setTimeout above still handles the common case, so a missing alarms API is fine.
    await browser.alarms?.create(ADD_BADGE_ALARM_NAME, { when: Date.now() + 4000 })
}

// "Add available": a per-tab badge on an unrecognised reader page. Tab-scoped so it never fights the
// global "ADD" flash above, and tracked so only a badge we set is ever cleared (a blanket tab clear
// would hide the global flash on that tab).
const addAvailableTabs = new Set<number>()

export async function setAddAvailableBadge(tabId: number): Promise<void> {
    addAvailableTabs.add(tabId)
    await browser.action.setBadgeBackgroundColor({ tabId, color: "#3b6fd4" })
    await browser.action.setBadgeText({ tabId, text: ADD_AVAILABLE_BADGE })
}

// Clears the per-tab hint. Presence comes from the browser's own tab badge, not only the in-memory
// set: the set is lost when the service worker is suspended, which left a stale "+" on a tab whose
// page has since moved on. The global "ADD" flash is a different text, so it is never cleared here.
export async function clearAddAvailableBadge(tabId: number): Promise<void> {
    const tracked = addAvailableTabs.delete(tabId)
    let text = ""
    try {
        text = (await browser.action.getBadgeText({ tabId })) ?? ""
    } catch {
        // getBadgeText is best-effort; fall back to what this worker remembers
    }
    if (!tracked && text !== ADD_AVAILABLE_BADGE) return
    // null drops the per-tab override so the global badge text shows again; "" would pin a blank badge.
    // Both browsers accept null, but the bundled typings only declare string.
    await browser.action.setBadgeText({ tabId, text: null as unknown as string })
}

export function classifyError(error: unknown): string {
    if (error instanceof SourceChallengeError) return "bot-block"
    if (error instanceof SourceRequestError) {
        const s = error.status
        if (s === 403 || s === 502 || s === 503) return "bot-block"
        if (s === 404) return "not-found"
        if (s === undefined) return "network"
        return `http-${s}`
    }
    return "unknown"
}

export function isBotBlocked(error: unknown): boolean {
    if (!(error instanceof SourceRequestError)) return false
    const { status } = error
    // Adapter deliberately signalled bot-block - use tab fallback.
    if (error.message === "blocked") return true
    // CDN / reverse-proxy blocks that real browser session can bypass.
    return status === 403 || status === 502 || status === 503
    // NOTE: status === undefined (network timeout / connection refused) is intentionally
    // NOT treated as bot-blocked here. A genuinely-down site should fast-fail the reader
    // rather than burning 25 s on a tab that also can't load.
}
