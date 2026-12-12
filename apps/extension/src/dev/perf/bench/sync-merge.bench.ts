import { bench, describe } from "vitest"
import { dirtyFields, mergePulled, type SyncValues } from "../../../features/account-sync/sync-merge"
import { benchLibrary, seededRandom } from "../library-data"

// The account sync's per-row diff and pull merge over a whole library (sync-merge.ts). `same()` compares by
// JSON.stringify, which audit item #50 targets.

function syncRow(manga: ReturnType<typeof benchLibrary>[number], updatedAt: number): SyncValues {
    return {
        clientId: manga.id,
        title: manga.title,
        normalizedTitle: manga.normalizedTitle,
        sourceId: manga.sourceId,
        sourceMangaId: manga.sourceMangaId ?? null,
        mangaUrl: manga.mangaUrl ?? null,
        genres: manga.genres ?? [],
        status: manga.status,
        readingStatus: manga.readingStatus ?? null,
        rating: manga.rating ?? null,
        lastReadChapterNumber: manga.lastReadChapterNumber ?? null,
        latestChapterNumber: manga.latestChapterNumber ?? null,
        lastReadAt: manga.lastReadAt ?? null,
        categories: manga.categories ?? [],
        notes: "",
        clientUpdatedAt: updatedAt
    }
}

const random = seededRandom(5)
const library = benchLibrary(1000)
const shadows = library.map(manga => syncRow(manga, manga.updatedAt))
// About a fifth of the rows changed locally since the last sync, and another fifth changed on the server.
const locals = shadows.map(row =>
    random() < 0.2 ? { ...row, rating: ((row.rating ?? 0) % 5) + 1, categories: ["changed"] } : row
)
const remotes = shadows.map(row =>
    random() < 0.2
        ? {
              ...row,
              lastReadChapterNumber: (row.lastReadChapterNumber ?? 0) + 1,
              clientUpdatedAt: (row.clientUpdatedAt ?? 0) + 1000
          }
        : row
)

describe("account sync merge, 1000 rows", () => {
    bench("dirtyFields against the shadow (push diff)", () => {
        for (let index = 0; index < locals.length; index += 1) dirtyFields(locals[index]!, shadows[index]!)
    })
    bench("mergePulled with a shadow (pull)", () => {
        for (let index = 0; index < locals.length; index += 1) {
            mergePulled(locals[index]!, shadows[index], remotes[index]!, shadows[index]!.clientUpdatedAt ?? 0)
        }
    })
})
