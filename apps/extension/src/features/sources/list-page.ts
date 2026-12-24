import type { SourceAdapter } from "@amr/source-sdk"

// The page a title's chapter list is asked for at. A title keeps the address it was read at, and its site can be
// read at another.
export function listPageOf(
    source: SourceAdapter | undefined,
    sourceMangaId: string | undefined,
    storedUrl: string
): string {
    return (sourceMangaId && source?.chapterListRenderUrl?.(sourceMangaId, storedUrl)) || storedUrl
}
