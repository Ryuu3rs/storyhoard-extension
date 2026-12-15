import { proxiedCoverUrl } from "../features/library/cover-crossorigin"
import type { LibraryManga } from "./row-types"

type CoverRow = Pick<LibraryManga, "id" | "coverUrl" | "displayCoverUrl">

// The address a title's cover shows from: the first that has not failed to load, or none when the title shows
// its letter. A cover the account fixed goes before the saved image, which is the source's own. Failures are
// kept by address, so a title whose cover changes is tried again.
export function coverAddress(
    manga: CoverRow,
    saved: Readonly<Record<string, string>>,
    failed: ReadonlySet<string>
): string | undefined {
    const image = saved[manga.id]
    const remote = proxiedCoverUrl(manga.coverUrl)
    const order = manga.displayCoverUrl ? [remote, image] : [image, remote]
    return order.find(src => src && !failed.has(src))
}

// The titles as the saved-cover read takes them. It leaves out a title with a cover the account fixed; once that
// cover failed to load, the saved image is wanted after all.
export function savedCoverQuery(
    titles: readonly CoverRow[],
    failed: ReadonlySet<string>
): { id: string; displayCoverUrl?: string | undefined }[] {
    return titles.map(({ id, displayCoverUrl }) =>
        displayCoverUrl && !failed.has(proxiedCoverUrl(displayCoverUrl)) ? { id, displayCoverUrl } : { id }
    )
}

// Hidden until the settings say otherwise.
export function blursCover(manga: Pick<LibraryManga, "nsfw">, settings: { blurNsfw?: boolean } | undefined): boolean {
    return Boolean(manga.nsfw) && (settings?.blurNsfw ?? true)
}
