import type { ListChaptersInput, SourceChapter } from "@amr/source-sdk"
import type { SiteAdapter } from "./series-folders"

type Series = { sourceMangaId: string; mangaUrl: string }
// What an address of a series that counts from 1 again in every volume belongs to: a volume, which is a title of its own
// ("lantern-keeper-volume-2"), or what the series has in no volume.
type Part = { series: Series; volume: string | undefined; title: Series }

// The volume folder in an address, or at its end.
export const volumeFolderIn = (address = ""): string | undefined =>
    /\/((?:v|vol|volume)[-_.]?\d{1,4})(?=[-_/"'?#]|$)/i.exec(address)?.[1]?.toLowerCase()

// The page of a series without the links into its other volumes, whose chapters have the same numbers.
const inVolume = (html: string, volume: string | undefined): string =>
    html.replace(/\bhref\s*=\s*["'][^"'<>]{0,2048}["']/gi, link =>
        [undefined, volume].includes(volumeFolderIn(link)) ? link : 'href="#"'
    )

// `isApart` tells by the id of a series whether each volume of it is a title of its own. Those are listed from the page
// of the series.
export function withOwnVolumes(site: SiteAdapter, isApart: (sourceMangaId: string) => boolean): SiteAdapter {
    const seriesAt = site.parseMangaUrl!
    const partAt = (url: URL | undefined): Part | undefined => {
        const series = url && seriesAt(url)
        if (!series || !isApart(series.sourceMangaId)) return undefined
        const volume = volumeFolderIn(url.pathname)
        const title = volume
            ? { sourceMangaId: `${series.sourceMangaId}-${volume}`, mangaUrl: `${series.mangaUrl}/${volume}` }
            : series
        return { series, volume, title }
    }
    const partOf = (mangaUrl: string) => partAt(URL.canParse(mangaUrl) ? new URL(mangaUrl) : undefined)
    const ofSeries = <T extends { url?: URL }>(input: T): T => {
        const part = partAt(input.url)
        return part ? { ...input, url: new URL(part.series.mangaUrl) } : input
    }
    const asked = (input: ListChaptersInput, { series }: Part): ListChaptersInput => ({
        ...input,
        manga: { ...input.manga, sourceMangaId: series.sourceMangaId, url: series.mangaUrl }
    })
    const named = (chapter: SourceChapter, { series }: Part, sourceMangaId: string): SourceChapter => ({
        ...chapter,
        id: chapter.id.replace(`:chapter:${series.sourceMangaId}:`, () => `:chapter:${sourceMangaId}:`)
    })
    // Undefined for a series that has nothing in no volume: a title that already held all of it goes on with that.
    const ownOf = (chapters: SourceChapter[], part: Part, input: ListChaptersInput): SourceChapter[] | undefined => {
        const own = chapters
            .filter(({ url }) => volumeFolderIn(new URL(url).pathname) === part.volume)
            .map(chapter => named(chapter, part, input.manga.sourceMangaId))
        return part.volume || own.length > 0 ? own : undefined
    }
    return {
        ...site,
        seriesAt,
        parseMangaUrl: url => partAt(url)?.title ?? seriesAt(url),
        resolveManga: (input, context) => site.resolveManga(ofSeries(input), context),
        resolveCover: (input, context) => site.resolveCover!(ofSeries(input), context),
        resolveChapter: async (input, context) => {
            const resolved = await site.resolveChapter(input, context)
            const part = partAt(input.url)
            if (!part?.volume) return resolved
            const { sourceMangaId, mangaUrl } = part.title
            const { manga, chapter, pages } = resolved
            const id = `${manga.sourceId}:manga:${sourceMangaId}`
            return {
                manga: { ...manga, manga: { ...manga.manga, id }, sourceMangaId, url: mangaUrl },
                chapter: { ...named(chapter, part, sourceMangaId), mangaId: id },
                pages
            }
        },
        chapterListRenderUrl: (id, mangaUrl) => {
            const { series } = partOf(mangaUrl) ?? { series: { sourceMangaId: id, mangaUrl } }
            return site.chapterListRenderUrl!(series.sourceMangaId, series.mangaUrl)
        },
        listChapters: async (input, context) => {
            const part = partOf(input.manga.url)
            if (part) {
                const { request } = context
                const getText: typeof request.getText = async (...args) =>
                    inVolume(await request.getText(...args), part.volume)
                const listed = site.listChapters(asked(input, part), { ...context, request: { ...request, getText } })
                const own = ownOf(await listed, part, input)
                if (own) return own
            }
            return site.listChapters(input, context)
        },
        listChaptersFromHtml: (input, html) => {
            const part = partOf(input.manga.url)
            const listed = part && site.listChaptersFromHtml!(asked(input, part), inVolume(html, part.volume))
            return (listed && ownOf(listed, part, input)) ?? site.listChaptersFromHtml!(input, html)
        }
    }
}
