import type { CoverCacheRecord } from "../db/database"
import { getCachedCovers } from "../repositories/covers"

// The one read pages make without a runtime message (ECO_EXTENSION_ARCHITECTURE.md 5.4 rule 5). A saved cover
// is a Blob, which a Chromium runtime message cannot carry, so the app and popup read the saved images here.
// Read-only: pages never write covers. A saved image is the source's, so it must not hide a cover the account
// has fixed: those titles are not looked up.
export async function savedCoversFor(
    titles: readonly { id: string; displayCoverUrl?: string | undefined }[]
): Promise<Map<string, CoverCacheRecord>> {
    return await getCachedCovers(titles.filter(title => !title.displayCoverUrl).map(title => title.id))
}
