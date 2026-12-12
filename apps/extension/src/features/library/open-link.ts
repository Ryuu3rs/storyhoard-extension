import type { LibraryManga } from "../../core/db/database"

// What the app was opened to show: /app.html?open=<library id>, with the title's name when the library had no
// row for it.
export type OpenLink = { id: string; title?: string }

export function readOpenLink(search: string): OpenLink | undefined {
    const params = new URLSearchParams(search)
    const id = params.get("open")
    if (!id) return undefined
    const title = params.get("title")?.trim()
    return { id, ...(title ? { title } : {}) }
}

// Where a link lands when its own row could not be shown: its title under another id, else a search for its name,
// else a message. With the library not loaded, no row says nothing about the title.
export type OpenLinkLanding<T> = { row: T } | { search: string } | { message: string }

export function landOpenLink<T extends Pick<LibraryManga, "id" | "anilistId">>(
    link: OpenLink,
    rows: readonly T[],
    libraryLoaded: boolean
): OpenLinkLanding<T> {
    const row = rowForOpenLink(link, rows)
    if (row) return { row }
    if (link.title) return { search: link.title }
    return {
        message: libraryLoaded
            ? "That title isn't in your library."
            : "Your library could not be loaded, so that title was not opened. Try again from the site."
    }
}

// The row a link means when its own id is gone: the one that carries the id's AniList number, since a merge or
// a source change can leave the title under another id.
export function rowForOpenLink<T extends Pick<LibraryManga, "id" | "anilistId">>(
    link: OpenLink,
    rows: readonly T[]
): T | undefined {
    const own = rows.find(row => row.id === link.id)
    if (own) return own
    const anilistId = /^anilist:manga:(\d+)$/.exec(link.id)?.[1]
    return anilistId === undefined ? undefined : rows.find(row => row.anilistId === Number(anilistId))
}
