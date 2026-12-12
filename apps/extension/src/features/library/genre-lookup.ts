import type { LibraryManga } from "../../core/db/database"

type Looked = Pick<LibraryManga, "id" | "sourceId" | "sourceMangaId">

// Looks up the genres of the title on show, once per source it is on: a source found while its page is open may
// know genres the one before it did not. Only the latest lookup is shown, so a slow answer for another title, or
// for the source it left, never lands over it.
export function createGenreLookup(ask: (mangaId: string) => Promise<string[]>) {
    let current: string | undefined
    return async (manga: Looked, show: (genres: string[], loading: boolean) => void): Promise<void> => {
        const key = JSON.stringify([manga.id, manga.sourceId, manga.sourceMangaId])
        if (key === current) return
        current = key
        show([], true)
        const genres = await ask(manga.id).catch(() => [])
        if (key === current) show(genres, false)
    }
}
