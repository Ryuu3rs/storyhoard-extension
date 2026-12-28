import type { SourceAdapter } from "@amr/source-sdk"

// One adapter for a site whose titles use more than one chapter address shape, built from one adapter per shape.
// An address is read by the adapter whose shape it has; anything that names no address goes to the first.
export function withChapterShapes(primary: SourceAdapter, others: readonly SourceAdapter[]): SourceAdapter {
    if (others.length === 0) return primary
    const all = [primary, ...others]
    const readerOf = (url: URL): SourceAdapter => all.find(adapter => adapter.match(url) === "chapter") ?? primary
    const { parseMangaUrl, chapterNumberOf } = primary
    return {
        ...primary,
        match: url => readerOf(url).match(url),
        resolveManga: (input, context) => (input.url ? readerOf(input.url) : primary).resolveManga(input, context),
        resolveChapter: (input, context) => (input.url ? readerOf(input.url) : primary).resolveChapter(input, context),
        ...(chapterNumberOf ? { chapterNumberOf: (url: URL) => readerOf(url).chapterNumberOf?.(url) } : {}),
        ...(parseMangaUrl ? { parseMangaUrl: (url: URL) => (readerOf(url).parseMangaUrl ?? parseMangaUrl)(url) } : {})
    }
}
