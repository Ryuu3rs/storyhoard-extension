import type { SourceAdapter } from "@amr/source-sdk"
import { chapterNumberInAddress } from "../../core/chapter-number"
import { isPublicCoverUrl } from "../../core/cover-url"
import type { LibraryManga } from "../../core/db/database"
import { diag } from "../../core/log"
import { hasLeft, placeAt } from "../../core/repositories/former-ids"
import { isOnAnotherSite } from "../../core/repositories/titles"
import { isOnTitleSite, isSharedByChapters, takePageCover, wantsPageCover } from "../library"
import { findSource, isHostnameTitle, titleAt, visitTo } from "../sources"

// The background is refused by a site with a bot check, but the reader's own tab is past it, and the page there shows or
// names the cover. The page is not to be trusted: all it says is checked again on this side.

type PageCover = { url: string; cover?: string; sizes?: string[]; share?: string }

// Runs in the page. A picture counts as the series' cover when it is the only one with the series' name, has loaded, is
// shaped like a cover and is shown as small as one: a reader that names its pages after the series has several of them,
// or one that fills the screen. A page without such a picture may still name one to share. Nothing outside this function
// exists there.
function pageCoverInspector(names: string[]): PageCover {
    const MAX_IMAGES = 400
    const MAX_ADDRESS = 2000
    const MAX_SIZES = 20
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

    // One that has not loaded yet may be a page of the chapter, so it counts as another; a loaded banner does not.
    const named = images.filter(img => {
        const isLoaded = img.complete && img.naturalWidth > 0
        const isWide = isLoaded && img.naturalHeight < img.naturalWidth * 1.2
        return !isWide && isNamed(img.getAttribute("alt") || img.getAttribute("title") || "")
    })
    const [shown] = named
    if (shown) {
        const { naturalWidth: width, naturalHeight: height } = shown
        const box = shown.getBoundingClientRect()
        const isCoverShaped = width >= 120 && height >= width * 1.2 && height <= width * 2 && height <= 1100
        const isShownSmall =
            box.width >= 40 &&
            box.width <= Math.min(400, window.innerWidth * 0.6) &&
            box.height <= window.innerHeight * 0.8
        const cover = resolve(shown.currentSrc)
        const isOnlyOne = named.every(img => addressesOf(img)[0] === cover)
        if (!cover || !isOnlyOne || !isCoverShaped || !isShownSmall || shown.closest(READER)) return { url }
        const offered = (shown.getAttribute("srcset") ?? "")
            .slice(0, MAX_ADDRESS * MAX_SIZES)
            .split(/,\s+/)
            .map(part => part.trim().split(/\s+/)[0])
        const sizes = [shown.getAttribute("src"), ...offered].slice(0, MAX_SIZES)
        return { url, cover, sizes: sizes.flatMap(address => resolve(address) ?? []) }
    }

    const meta = (property: string) =>
        document.querySelector(`meta[property="${property}"]`)?.getAttribute("content") ?? ""
    const pageName = key(meta("og:title") || document.title)
    // A short name stands in too many others.
    const isOfSeries = wanted.some(name => (name.length < 4 ? pageName === name : pageName.includes(name)))
    const share = resolve(meta("og:image"))
    if (!isOfSeries || !share) return { url }
    // One that the page shows without the series' name is a page of the chapter.
    const withoutQuery = (address: string) => address.split(/[?#]/)[0]
    const isShown = images.some(img => addressesOf(img).some(address => withoutQuery(address) === withoutQuery(share)))
    return isShown ? { url } : { url, share }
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
        if (!read || !URL.canParse(read.url)) return undefined
        const seen = new URL(read.url)
        const isSamePage = (["origin", "pathname", "search"] as const).every(part => seen[part] === page[part])
        return isSamePage ? read : undefined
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
    if (!isPublicCoverUrl(share) || !isOnTitleSite(title, share) || noCovers.has(share)) return undefined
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
export async function coverTitleFromTab(tabId: number, rawUrl: string, firstDelayMs = 0): Promise<void> {
    if (!URL.canParse(rawUrl)) return
    const page = new URL(rawUrl)
    const source = findSource(page)
    const kind = source?.match(page)
    if (!source || (kind !== "chapter" && kind !== "manga")) return
    for (const [attempt, delay] of PAGE_COVER_DELAYS_MS.entries()) {
        const wait = attempt === 0 ? firstDelayMs : delay
        if (wait > 0) await new Promise<void>(resolve => setTimeout(resolve, wait))
        const title = await titleOfPage(source, page)
        if (!title) continue
        if (!(await wantsPageCover(title))) return
        const names = [title.title, title.displayTitle].filter(name => name !== undefined)
        const read = await readInTab(tabId, page, pageCoverInspector, names)
        if (!read) continue
        let { cover } = read
        // Only once the page had its time to show one.
        if (!cover && read.share && attempt === PAGE_COVER_DELAYS_MS.length - 1) {
            cover = await sharedCover(tabId, page, { title, share: read.share, isChapter: kind === "chapter" })
        }
        if (!isPublicCoverUrl(cover)) continue
        const sizes = Array.isArray(read.sizes) ? read.sizes.filter(isPublicCoverUrl) : []
        if (await takePageCover(title.id, cover, sizes)) {
            diag.info("capture", "Cover taken from its page", { source: title.sourceId })
        }
        return
    }
}
