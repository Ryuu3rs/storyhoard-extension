import type { LibraryManga } from "../../core/db/database"
import { hasNoSite, isDifferentWork, titleKey } from "../../core/work-identity"

// Some sites put a number behind the name in a series address, and a title saved earlier can be stored without it
// (/manga/name beside /manga/name_142). Two series can also share a name, which is what a site would number, so the two
// are only a question for the reader. `address` is the numbered one: it tells the pair also once a title has another id.
export type SameSeriesPair = { address: string; plain: LibraryManga; numbered: LibraryManga }

// The addresses the reader said are two series. Kept on this device only: the account has no place for them.
export const KEPT_APART_KEY = "seriesKeptApart"

const NUMBERED = /^(.*\/[^/]*\p{L}[^/]*)[-_.]\d+$/u

function addressOf({ mangaUrl }: LibraryManga): string | undefined {
    if (!mangaUrl || !URL.canParse(mangaUrl)) return undefined
    const { protocol, hostname, pathname, search } = new URL(mangaUrl)
    if (!/^https?:$/.test(protocol) || search) return undefined
    try {
        return hostname.replace(/^www\./, "") + decodeURIComponent(pathname).replace(/\/+$/, "")
    } catch {
        return undefined
    }
}

const shownName = ({ displayTitle, title }: LibraryManga): string => titleKey(displayTitle ?? title)

export function findSameSeries(titles: readonly LibraryManga[]): SameSeriesPair[] {
    const placed = titles.flatMap(title => {
        const address = hasNoSite(title) ? undefined : addressOf(title)
        return address ? [{ title, address }] : []
    })
    const at = new Map(placed.map(({ title, address }) => [`${title.sourceId}\n${address}`, title]))
    return placed.flatMap(({ title: numbered, address }) => {
        const name = NUMBERED.exec(address)?.[1]
        const plain = name && at.get(`${numbered.sourceId}\n${name}`)
        if (!plain || isDifferentWork(plain, numbered)) return []
        const shown = shownName(numbered)
        return shown && shown === shownName(plain) ? [{ address, plain, numbered }] : []
    })
}
