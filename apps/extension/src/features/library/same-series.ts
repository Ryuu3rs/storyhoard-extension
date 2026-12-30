import type { LibraryManga } from "../../core/db/database"
import { seriesAddress, withoutNumber } from "../../core/series-address"
import { hasNoSite, isDifferentWork, titleKey } from "../../core/work-identity"

// Some sites put a number behind the name in a series address, and a title saved earlier can be stored without it
// (/manga/name beside /manga/name_142). Two series can also share a name, which is what a site would number, so the two
// are only a question for the reader. `address` is the numbered one: it tells the pair also once a title has another id.
export type SameSeriesPair = { address: string; plain: LibraryManga; numbered: LibraryManga }

// The addresses the reader said are two series. Kept on this device only: the account has no place for them.
export const KEPT_APART_KEY = "seriesKeptApart"

const shownName = ({ displayTitle, title }: LibraryManga): string => titleKey(displayTitle ?? title)

export function findSameSeries(titles: readonly LibraryManga[]): SameSeriesPair[] {
    // The names first: few titles share one, and reading an address costs far more.
    const named = new Map<string, LibraryManga[]>()
    for (const title of titles) {
        const name = shownName(title)
        if (!name || hasNoSite(title)) continue
        const key = `${title.sourceId}\n${name}`
        const others = named.get(key)
        if (others) others.push(title)
        else named.set(key, [title])
    }
    return [...named.values()].filter(({ length }) => length > 1).flatMap(pairsOf)
}

function pairsOf(titles: LibraryManga[]): SameSeriesPair[] {
    const at = new Map(titles.map(title => [seriesAddress(title.mangaUrl), title]))
    return titles.flatMap(numbered => {
        const address = seriesAddress(numbered.mangaUrl)
        const name = withoutNumber(address)
        const plain = name && at.get(name)
        return address && plain && !isDifferentWork(plain, numbered) ? [{ address, plain, numbered }] : []
    })
}
