import {
    SourceError,
    type ListChaptersInput,
    type SourceChapter,
    type SourceContext,
    type SourceManga
} from "@amr/source-sdk"
import {
    CHAPTER_LEAD,
    deriveChapterShape,
    endsInVolume,
    isNameOfSeries,
    isSeasonOfSeries,
    nameOfPiece,
    NUMBERED_VOLUME,
    OPTIONAL_VOLUME,
    pieceNameOf,
    volumeTitleOf
} from "./draft"
import type { SiteProfile } from "./profile-schema"
import { samplePathOf } from "./sample-path"
import { foldersOfSite, type SiteAdapter } from "./series-folders"
import { seriesNameFromSlug } from "./slug"

type Title = { sourceMangaId: string; mangaUrl: string }
// A volume that is a title of its own ("lantern-volume-2"), and the series it is of.
type Part = { volume: string; title: Title; series: Title }

const VOLUME_IN = /\/((?:v|vol|volume)[-_.]?\d{1,4})(?=[-_/"'?#]|$)/i
const NUMBER_IN = /\/[a-z]{2,3}(?:[-_][a-z\d]{2,4})?\/(\d{1,3})(?=\/)/i

// The volume folder in an address, or at its end. `isNumbered`: on a site that writes it as a bare number.
export const volumeFolderIn = (address: string, isNumbered = false): string | undefined =>
    (VOLUME_IN.exec(address) ?? (isNumbered ? NUMBER_IN.exec(address) : null))?.[1]?.toLowerCase()

// Whether each volume is a title of its own on a site, by the address of its chapters. Only on one drafted from a chapter
// page: any other profile says by its own patterns what a title is.
function hasOwnVolumes(profile: SiteProfile, chapter: string): boolean {
    const samples = chapter.includes(OPTIONAL_VOLUME)
        ? [
              samplePathOf(chapter.replace(OPTIONAL_VOLUME, "volume-1/"), "a-title"),
              samplePathOf(chapter.replace(OPTIONAL_VOLUME, "").replace(CHAPTER_LEAD, "volume-1-"), "a-title")
          ]
        : []
    // A release up to 0.35.3 took the series for a folder of the site, and a volume for the series.
    if (isNameOfSeries(foldersOfSite(profile)?.at(-1) ?? "manga")) samples.push(samplePathOf(chapter, "volume-1"))
    return samples.some(sample => sample !== undefined && deriveChapterShape(sample)?.volume !== undefined)
}

// The same site with the series in the name of a season or part ("lantern-season-2"), which the site has under its folder
// alone ("season-2"): every series can have one of that number, and two devices can add the site from different ones.
function withSeasonsNamed(site: SiteAdapter): SiteAdapter {
    const foldersOf = (mangaUrl: string) => new URL(mangaUrl).pathname.split("/").filter(Boolean)
    // What the site calls the title at this address by itself, when that is the folder of a season.
    const folderAt = (mangaUrl: string): string | undefined => {
        const read = URL.canParse(mangaUrl) ? site.parseMangaUrl!(new URL(mangaUrl))?.sourceMangaId : undefined
        return read !== undefined && isSeasonOfSeries(read) ? read : undefined
    }
    const nameOf = (sourceMangaId: string, mangaUrl: string): string =>
        (isSeasonOfSeries(sourceMangaId) && pieceNameOf(foldersOf(mangaUrl))) || sourceMangaId
    const titled = (manga: SourceManga): SourceManga => {
        const sourceMangaId = nameOf(manga.sourceMangaId, manga.url)
        if (sourceMangaId === manga.sourceMangaId) return manga
        // Where no page gave the name, the site calls it after that folder.
        const isUnnamed = manga.manga.title === seriesNameFromSlug(manga.sourceMangaId)
        const title = isUnnamed ? seriesNameFromSlug(sourceMangaId) : manga.manga.title
        const id = `${manga.sourceId}:manga:${sourceMangaId}`
        const named = { ...manga.manga, id, title, normalizedTitle: title.toLocaleLowerCase("en") }
        return { ...manga, sourceMangaId, manga: named }
    }
    const renamed = (chapter: SourceChapter, from: string, to: string): SourceChapter => ({
        ...chapter,
        id: chapter.id.replace(`:chapter:${from}:`, () => `:chapter:${to}:`)
    })
    const asked = (input: ListChaptersInput): ListChaptersInput => {
        const folder = folderAt(input.manga.url)
        return folder === undefined ? input : { ...input, manga: { ...input.manga, sourceMangaId: folder } }
    }
    const listed = (input: ListChaptersInput, chapters: SourceChapter[]): SourceChapter[] => {
        const [from, to] = [asked(input).manga.sourceMangaId, input.manga.sourceMangaId]
        return from === to ? chapters : chapters.map(chapter => renamed(chapter, from, to))
    }
    return {
        ...site,
        parseMangaUrl: url => {
            const read = site.parseMangaUrl!(url)
            return read && { ...read, sourceMangaId: nameOf(read.sourceMangaId, read.mangaUrl) }
        },
        resolveManga: async (input, context) => titled(await site.resolveManga(input, context)),
        resolveChapter: async (input, context) => {
            const resolved = await site.resolveChapter(input, context)
            const manga = titled(resolved.manga)
            const chapter = renamed(resolved.chapter, resolved.manga.sourceMangaId, manga.sourceMangaId)
            return { ...resolved, manga, chapter: { ...chapter, mangaId: manga.manga.id } }
        },
        chapterListRenderUrl: (id, mangaUrl) => site.chapterListRenderUrl!(folderAt(mangaUrl) ?? id, mangaUrl),
        listChapters: async (input, context) => listed(input, await site.listChapters(asked(input), context)),
        listChaptersFromHtml: (input, html) => listed(input, site.listChaptersFromHtml!(asked(input), html))
    }
}

// The same site with each volume a title of its own where its address says so (see ChapterShape). A site that was added by
// a release up to 0.35.3 from a chapter in a volume names those of that series by itself. `others` are the other chapter
// patterns of the site.
export function withOwnVolumes(plain: SiteAdapter, profile: SiteProfile, others: readonly string[] = []): SiteAdapter {
    const site = withSeasonsNamed(plain)
    const seriesAt = site.parseMangaUrl!
    const chapters = [profile.match.chapter ?? "", ...others]
    const isNumbered = chapters.some(chapter => chapter.includes(`/)?${NUMBERED_VOLUME}`))
    if (!isNumbered && !chapters.some(chapter => hasOwnVolumes(profile, chapter))) return { ...site, seriesAt }

    // The address up to the volume, of a chapter in one or of the title itself.
    const volumePathOf = ({ pathname }: URL): string | undefined => {
        const segments = pathname.split("/").filter(Boolean)
        const isBare = (segment = "") => /^\d+$/.test(segment)
        if (endsInVolume(segments) && (isNumbered || !isBare(segments.at(-1)))) return `/${segments.join("/")}`
        const shape = deriveChapterShape(pathname)
        return shape?.volume && (isNumbered || !isBare(shape.volume)) ? shape.volumePath : undefined
    }
    const partAt = (url: URL): Part | undefined => {
        const path = volumeFolderIn(`${url.pathname}/`, isNumbered) && volumePathOf(url)
        if (!path) return undefined
        const front = new URL(url)
        const volume = path.slice(path.lastIndexOf("/") + 1)
        front.pathname = path.slice(0, -volume.length)
        const series = seriesAt(url) ?? seriesAt(front)
        if (!series || series.sourceMangaId.toLowerCase() === volume.toLowerCase()) return undefined
        const sourceMangaId = volumeTitleOf(series.sourceMangaId, volume)
        return {
            volume: volume.toLowerCase(),
            title: { sourceMangaId, mangaUrl: new URL(path, series.mangaUrl).toString() },
            series
        }
    }
    const partOf = (mangaUrl: string) => (URL.canParse(mangaUrl) ? partAt(new URL(mangaUrl)) : undefined)
    const isIn = (address: string, volume: string | undefined) => volumeFolderIn(address, isNumbered) === volume
    const onlyIn = (input: ListChaptersInput, volume: string | undefined): ListChaptersInput => ({
        ...input,
        further: { ...input.further, isOwn: address => isIn(new URL(address).pathname, volume) }
    })
    const isOfSeries = ({ manga }: ListChaptersInput) => isIn(`${manga.url}/`, undefined)
    // A page without its links into other volumes, whose chapters have the same numbers.
    const inVolume = (html: string, volume: string | undefined): string =>
        html.replace(/\bhref\s*=\s*["'][^"'<>]{0,2048}["']/gi, link =>
            isIn(link, volume) || isIn(link, undefined) ? link : 'href="#"'
        )
    const reading = (context: SourceContext, volume: string | undefined, instead?: Record<string, string>) => {
        const { request } = context
        const getText: typeof request.getText = async (url, ...rest) => {
            const page = new URL(url)
            page.pathname = instead?.[page.pathname] ?? page.pathname
            return inVolume(await request.getText(page, ...rest), volume)
        }
        return { ...context, request: { ...request, getText } }
    }
    // What the page of a volume says, as in releases up to 0.35.3, or else that of its series: a site has the one, the
    // other or both.
    const readPageOf = async <T>(
        { volume, title, series }: Part,
        context: SourceContext,
        read: (context: SourceContext) => Promise<T>,
        saysNothing = (_: T): boolean => false
    ): Promise<T> => {
        const pathOf = (address: string) => new URL(address).pathname
        const ofSeries = () => read(reading(context, volume))
        let own: T
        try {
            own = await read(reading(context, volume, { [pathOf(series.mangaUrl)]: pathOf(title.mangaUrl) }))
        } catch (error) {
            if (error instanceof SourceError && error.code === "not-found") return ofSeries()
            throw error
        }
        return saysNothing(own) ? ofSeries().catch(() => own) : own
    }
    const asked = (input: ListChaptersInput, { series, volume }: Part): ListChaptersInput => ({
        ...onlyIn(input, volume),
        manga: { ...input.manga, sourceMangaId: series.sourceMangaId, url: series.mangaUrl }
    })
    const named = (chapter: SourceChapter, { series }: Part, sourceMangaId: string): SourceChapter => ({
        ...chapter,
        id: chapter.id.replace(`:chapter:${series.sourceMangaId}:`, () => `:chapter:${sourceMangaId}:`)
    })
    const ownOf = (chapters: SourceChapter[], part: Part, { manga }: ListChaptersInput): SourceChapter[] =>
        chapters
            .filter(({ url }) => isIn(new URL(url).pathname, part.volume))
            .map(chapter => named(chapter, part, manga.sourceMangaId))
    // Under the id and the name of the volume, where it is one.
    const titled = (manga: SourceManga, part: Part | undefined): SourceManga => {
        const { sourceMangaId, mangaUrl } = part?.title ?? { sourceMangaId: manga.sourceMangaId, mangaUrl: manga.url }
        const title = nameOfPiece(manga.manga.title, mangaUrl)
        const id = `${manga.sourceId}:manga:${sourceMangaId}`
        const named = { ...manga.manga, id, title, normalizedTitle: title.toLocaleLowerCase("en") }
        return { ...manga, manga: named, sourceMangaId, url: mangaUrl }
    }
    const seriesOf = <T extends { url?: URL }>(input: T, part: Part): T => ({
        ...input,
        url: new URL(part.series.mangaUrl)
    })
    return {
        ...site,
        seriesAt,
        match: url => {
            const kind = site.match(url)
            // Below the volume it is a page of a chapter, which is read by the address of that chapter.
            const isVolume = kind === "none" && endsInVolume(url.pathname.split("/").filter(Boolean))
            const part = isVolume ? partAt(url) : undefined
            return part && site.match(new URL(part.series.mangaUrl)) === "manga" ? "manga" : kind
        },
        parseMangaUrl: url => partAt(url)?.title ?? seriesAt(url),
        resolveManga: async (input, context) => {
            const part = input.url && partAt(input.url)
            if (!part) return titled(await site.resolveManga(input, context), part)
            const asked = seriesOf(input, part)
            return titled(await readPageOf(part, context, at => site.resolveManga(asked, at)), part)
        },
        resolveCover: (input, context) => {
            const part = input.url && partAt(input.url)
            if (!part) return site.resolveCover!(input, context)
            const asked = seriesOf(input, part)
            return readPageOf(
                part,
                context,
                at => site.resolveCover!(asked, at),
                cover => !cover
            )
        },
        resolveChapter: async (input, context) => {
            const resolved = await site.resolveChapter(input, context)
            const part = input.url && partAt(input.url)
            const manga = titled(resolved.manga, part)
            if (!part) return { ...resolved, manga }
            const chapter = named(resolved.chapter, part, part.title.sourceMangaId)
            return { ...resolved, manga, chapter: { ...chapter, mangaId: manga.manga.id } }
        },
        chapterListRenderUrl: (id, mangaUrl) =>
            site.chapterListRenderUrl!(partOf(mangaUrl)?.series.sourceMangaId ?? id, mangaUrl),
        listChapters: async (input, context) => {
            const part = partOf(input.manga.url)
            if (part) {
                const list = async (at: SourceContext) =>
                    ownOf(await site.listChapters(asked(input, part), at), part, input)
                return readPageOf(part, context, list, chapters => chapters.length === 0)
            }
            // A series lists what it has in no volume, or else everything.
            const own = isOfSeries(input)
                ? await site.listChapters(onlyIn(input, undefined), reading(context, undefined))
                : []
            return own.length > 0 ? own : site.listChapters(input, context)
        },
        listChaptersFromHtml: (input, html) => {
            const part = partOf(input.manga.url)
            if (part)
                return ownOf(site.listChaptersFromHtml!(asked(input, part), inVolume(html, part.volume)), part, input)
            const own = isOfSeries(input) ? site.listChaptersFromHtml!(input, inVolume(html, undefined)) : []
            return own.length > 0 ? own : site.listChaptersFromHtml!(input, html)
        }
    }
}
