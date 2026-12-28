import type { SourceAdapter } from "@amr/source-sdk"
import { chapterNumberInAddress } from "../../core/chapter-number"
import { isPublicCoverUrl } from "../../core/cover-url"
import type { LibraryManga } from "../../core/db/database"
import { diag } from "../../core/log"
import { hasLeft, placeAt } from "../../core/repositories/former-ids"
import { isOnAnotherSite } from "../../core/repositories/titles"
import { isOnTitleSite, isSharedByChapters, mayBePageCover, takePageCover, wantsPageCover } from "../library"
import { findSource, isHostnameTitle, titleAt, visitTo } from "../sources"

// The background is refused by a site with a bot check, but the reader's own tab is past it, and the page there shows or
// names the cover. The page is not to be trusted: all it says is checked again on this side.

type PageCover = {
    url: string
    loadedUrl?: string | undefined
    names?: string[]
    siteName?: string
    cover?: string
    share?: string
}

// Runs in the page. A picture counts as the series' cover when it is the only one with the series' name, has loaded, is
// shaped like a cover and is shown as small as one: a reader that names its pages after the series has several of them,
// or one that fills the screen. A page without such a picture may still name one to share. Nothing outside this function
// exists there.
function pageCoverInspector({ names, isSeriesPage }: { names: string[]; isSeriesPage: boolean }): PageCover {
    const MAX_IMAGES = 400
    const MAX_ADDRESS = 2000
    const READER = "#readerarea, #reader, .reading-content, .chapter-content, .reader-area, .chapter-reader"
    const key = (text: string) =>
        text
            .slice(0, 500)
            .normalize("NFKD")
            .replace(/\p{M}/gu, "")
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, "")
    const wanted = names.map(key).filter(Boolean)
    const isNamed = (text: string) => {
        const bare = text.slice(0, 500).replace(/\b(?:cover|poster|thumbnail)\b(?:\s+(?:of|for|image|art)\b)?/gi, "")
        return wanted.includes(key(text)) || wanted.includes(key(bare))
    }
    const resolve = (address: string | null | undefined): string | undefined => {
        if (!address || address.length > MAX_ADDRESS) return undefined
        try {
            const { href, protocol } = new URL(address, url)
            return protocol === "https:" ? href : undefined
        } catch {
            return undefined
        }
    }
    const url = location.href
    const images = Array.from(document.images).slice(0, MAX_IMAGES)
    const addressesOf = (img: HTMLImageElement) =>
        [img.currentSrc, img.getAttribute("src"), img.getAttribute("data-src"), img.getAttribute("data-url")].flatMap(
            address => resolve(address) ?? []
        )
    // What tells a picture from another one of the site: not its host, spelling, format or size parameters. An address
    // that is no file ("/image?file=a.jpg") says it in its query.
    const FORMAT = /(?:\.(?:jpe?g|png|webp|avif|gif))+$/i
    const pictureAt = (address: string) => {
        try {
            const { pathname, search } = new URL(address, url)
            const path = decodeURIComponent(pathname)
            return FORMAT.test(path) ? path.replace(FORMAT, "") : path + search
        } catch {
            return address
        }
    }
    // A site that loads its pictures late shows a stand-in, under the same name, until then.
    const isStandIn = (img: HTMLImageElement) => {
        const inData = (name: string) => img.getAttribute(`data-${name}`)?.trim() ?? ""
        const lists = [inData("srcset"), inData("lazy-srcset")]
        const pageUrl = inData("url")
        const waiting = [
            ...["src", "lazy-src", "original"].map(inData),
            ...(FORMAT.test(pageUrl.split(/[?#]/)[0]!) ? [pageUrl] : []),
            ...lists.flatMap(list => list.split(/\s+[\d.]+[wx]\s*(?:,|$)|,\s+/))
        ].flatMap(address => address.trim() || [])
        const shown = pictureAt(img.currentSrc)
        return waiting.length > 0 && !waiting.some(address => pictureAt(address) === shown)
    }
    const isShownAsCover = (img: HTMLImageElement) => {
        if (isStandIn(img)) return false
        const { naturalWidth: width, naturalHeight: height } = img
        const box = img.getBoundingClientRect()
        const isCoverShaped = width >= 120 && height >= width * 1.2 && height <= width * 2
        const isShownSmall =
            box.width >= 40 &&
            box.width <= Math.min(400, window.innerWidth * 0.6) &&
            box.height <= window.innerHeight * 0.8
        // On the page of a chapter a tall picture is one of its pages.
        return isCoverShaped && isShownSmall && (isSeriesPage || height <= 1100) && !img.closest(READER)
    }

    // One that has not loaded yet may be a page of the chapter, so it counts as another; a loaded banner does not.
    const named = images.filter(img => {
        const isLoaded = img.complete && img.naturalWidth > 0
        const isWide = isLoaded && img.naturalHeight < img.naturalWidth * 1.2
        return !isWide && isNamed(img.getAttribute("alt") || img.getAttribute("title") || "")
    })
    const [shown] = named
    if (shown) {
        const cover = resolve(shown.currentSrc)
        const isOnlyOne = named.every(img => addressesOf(img)[0] === cover)
        return cover && isOnlyOne && isShownAsCover(shown) ? { url, cover } : { url }
    }

    const meta = (property: string) =>
        (document.querySelector(`meta[property="${property}"]`)?.getAttribute("content") ?? "").slice(0, MAX_ADDRESS)
    const share = resolve(meta("og:image"))
    if (!share) return { url }
    // One that a chapter's page shows without the series' name is a page of the chapter.
    const withoutQuery = (address: string) => address.split(/[?#]/)[0]
    const showing = images.filter(img => addressesOf(img).some(a => withoutQuery(a) === withoutQuery(share)))
    if (showing.length > 0 && !(isSeriesPage && showing.every(isShownAsCover))) return { url }
    return {
        url,
        loadedUrl: performance.getEntriesByType("navigation")[0]?.name,
        names: [document.title, meta("og:title")].map(name => name.slice(0, 400)),
        siteName: meta("og:site_name").slice(0, 100),
        share
    }
}

// Words a site puts around the name of a series in the title of its pages.
const PAGE_WORDS = /^(?:read|manga|manhwa|manhua|webtoon|comic|online|free|for|on|english|latest)$/
const CHAPTER = /(?:^| )(?:chapters?|chap|ch|episode|ep)(?: \d+)*(?= |$)/g
const wordsOf = (text: string): string[] =>
    text
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? []

// Whether the title of a page names this series and nothing else but a chapter and the site: "X: Side Story" and "X 2"
// are other series than "X".
function isTitleOf(series: string, pageTitle: string, siteWords: string): boolean {
    const name = wordsOf(series)
    const words = wordsOf(pageTitle)
    const at = words.findIndex((_, i) => name.every((word, j) => words[i + j] === word))
    if (name.length === 0 || at < 0) return false
    const rest = [words.slice(0, at), words.slice(at + name.length)]
        .map(part => part.join(" ").replace(CHAPTER, "").split(" "))
        .flat()
        .filter(word => word && !PAGE_WORDS.test(word))
        .join("")
    return rest === "" || (rest.length > 2 && siteWords.includes(rest))
}

// A site that turns its pages by script leaves the tags of the page it began with, so the picture they name counts only
// on the page that was loaded, when that names this series wherever it names one.
function isShareOf(title: LibraryManga, page: URL, { loadedUrl, names, siteName }: PageCover): boolean {
    if (typeof loadedUrl === "string" && (!URL.canParse(loadedUrl) || !isSamePage(new URL(loadedUrl), page)))
        return false
    if (!Array.isArray(names) || !names[0]) return false
    const siteWords = [page.hostname, siteName ?? ""].map(text => wordsOf(text).join("")).join(" ")
    const series = [title.title, title.displayTitle].filter(name => name !== undefined)
    return names.filter(Boolean).every(name => series.some(one => isTitleOf(one, String(name), siteWords)))
}

// Runs in the page, which loads the picture it names to share: its size tells a cover from a banner or a logo.
async function sharedCoverInspector(address: string): Promise<{ url: string; isCover?: boolean }> {
    const size = await new Promise<[number, number] | undefined>(resolve => {
        const image = new Image()
        const timer = setTimeout(() => resolve(undefined), 5000)
        const end = (found: [number, number] | undefined) => {
            clearTimeout(timer)
            resolve(found)
        }
        image.onload = () => end([image.naturalWidth, image.naturalHeight])
        image.onerror = () => end(undefined)
        image.src = address
    })
    const url = location.href
    if (!size) return { url }
    const [width, height] = size
    return { url, isCover: width >= 120 && height >= width * 1.2 && height <= width * 2 }
}

const isSamePage = (a: URL, b: URL): boolean =>
    a.origin === b.origin && a.pathname === b.pathname && a.search === b.search

// What a script read in the tab, unless the tab is on another page than the one asked about.
async function readInTab<Read extends { url: string }, Arg>(
    tabId: number,
    page: URL,
    func: (arg: Arg) => Read | Promise<Read>,
    arg: Arg
): Promise<Read | undefined> {
    try {
        const [result] = await browser.scripting.executeScript({ target: { tabId }, func, args: [arg] })
        const read = result?.result as Read | undefined
        return read && URL.canParse(read.url) && isSamePage(new URL(read.url), page) ? read : undefined
    } catch {
        return undefined
    }
}

// Pictures a page shares that turned out not to be shaped like a cover. Loading them again on every page tells nothing.
const MAX_NO_COVERS = 500
const noCovers = new Set<string>()

async function sharedCover(
    tabId: number,
    page: URL,
    { title, share, isChapter }: { title: LibraryManga; share: string; isChapter: boolean }
): Promise<string | undefined> {
    if (!(await mayBePageCover(title, share)) || !isOnTitleSite(title, share) || noCovers.has(share)) return undefined
    if (isChapter) {
        const chapter = chapterNumberInAddress(page)
        if (chapter === undefined || !(await isSharedByChapters(title, share, chapter))) return undefined
    }
    const read = await readInTab(tabId, page, sharedCoverInspector, share)
    if (read?.isCover === false) {
        if (noCovers.size >= MAX_NO_COVERS) noCovers.clear()
        noCovers.add(share)
    }
    return read?.isCover === true ? share : undefined
}

async function titleOfPage(source: SourceAdapter, url: URL): Promise<LibraryManga | undefined> {
    const info = source.parseMangaUrl?.(url) ?? undefined
    const title = await titleAt(source, url.href, info)
    if (!title || isHostnameTitle(title.title)) return undefined
    const hasMoved = info && hasLeft(title, placeAt(source.manifest.id, info.sourceMangaId))
    return hasMoved || isOnAnotherSite(title, visitTo(source, url.href)) ? undefined : title
}

// A page can finish loading before the visit has written its title, and draw its pictures later still.
const PAGE_COVER_DELAYS_MS = [0, 1500, 4000]

// The page open in this tab, of a series or one of its chapters, gives its title the cover it shows, if it needs one.
// `isLoaded` false: the site changed the address by its own script.
export async function coverTitleFromTab(tabId: number, rawUrl: string, isLoaded: boolean): Promise<void> {
    if (!URL.canParse(rawUrl)) return
    const page = new URL(rawUrl)
    const source = findSource(page)
    const kind = source?.match(page)
    if (!source || (kind !== "chapter" && kind !== "manga")) return
    for (const [attempt, delay] of PAGE_COVER_DELAYS_MS.entries()) {
        if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay))
        const title = await titleOfPage(source, page)
        if (!title) continue
        if (!(await wantsPageCover(title))) return
        const names = [title.title, title.displayTitle].filter(name => name !== undefined)
        const read = await readInTab(tabId, page, pageCoverInspector, { names, isSeriesPage: kind === "manga" })
        if (!read) continue
        let { cover } = read
        // Only once the page had its time to show one.
        const isLast = attempt === PAGE_COVER_DELAYS_MS.length - 1
        if (!cover && read.share && isLast && isLoaded && isShareOf(title, page, read)) {
            cover = await sharedCover(tabId, page, { title, share: read.share, isChapter: kind === "chapter" })
        }
        if (!isPublicCoverUrl(cover)) continue
        if (await takePageCover(title.id, cover)) {
            diag.info("capture", "Cover taken from its page", { source: title.sourceId })
        }
        return
    }
}
