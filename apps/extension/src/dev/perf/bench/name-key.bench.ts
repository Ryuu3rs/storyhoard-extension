import { bench, describe } from "vitest"
import type { CatalogTitle } from "../../../features/discover/catalog-search"
import { indexLibrary, matchNames, ownedEntry } from "../../../features/discover/search-view"
import { benchLibrary, seededRandom } from "../library-data"

// The exported search-view paths that key every name through nameKey (core/name-key.ts), which keeps the keys
// it has worked out. Each sample after the first reads them from that store.

function catalogTitles(count: number, library: ReturnType<typeof benchLibrary>): CatalogTitle[] {
    const random = seededRandom(9)
    return Array.from({ length: count }, (_, index) => {
        const owned = random() < 0.3 ? library[Math.floor(random() * library.length)] : undefined
        return {
            workId: null,
            anilistId: null,
            title: owned?.title ?? `Catalog Only Title ${index}`,
            altTitles: owned?.altTitles ?? [`Another Name ${index}`, `Third Name ${index}`],
            cover: null,
            mediaType: "manga",
            status: "releasing",
            year: 2020,
            genres: ["Action"],
            isAdult: false,
            readers: index
        }
    })
}

const library = benchLibrary(1000)
const titles = catalogTitles(200, library)
const index = indexLibrary(library)

describe("nameKey paths, 1000-title library", () => {
    bench("indexLibrary(1000)", () => {
        indexLibrary(library)
    })
    bench("ownedEntry for 200 catalog titles (built index)", () => {
        for (const title of titles) ownedEntry(title, index)
    })
    bench("matchNames for 200 catalog titles", () => {
        for (const title of titles) matchNames(title)
    })
})
