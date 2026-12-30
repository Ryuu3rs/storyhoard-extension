import { isPublicCoverUrl } from "../../core/cover-url"
import { sanitizePageText, sanitizeTextList } from "../../core/page-text"
import { isWorkId } from "../../core/work-identity"

// Titles marked "Not interested". Versions up to 0.35.4 kept only the AniList id, so an entry may have no name.
export type HiddenTitle = {
    anilistId?: number | undefined
    workId?: string | undefined
    title?: string | undefined
    altTitles?: string[] | undefined
    coverUrl?: string | undefined
    hiddenAt?: number | undefined
}
export type HiddenId = Pick<HiddenTitle, "anilistId" | "workId">

const HIDDEN_KEY = "hiddenSuggestions"
// The oldest fall off first, so the list cannot grow without limit.
const HIDDEN_MAX = 1000

function parseHidden(raw: unknown): HiddenTitle | null {
    if (typeof raw === "number") return { anilistId: raw }
    if (!raw || typeof raw !== "object") return null
    const entry = raw as HiddenTitle
    return typeof entry.anilistId === "number" || isWorkId(entry.workId) ? entry : null
}

const isSame = (a: HiddenId, b: HiddenId) =>
    (a.anilistId !== undefined && a.anilistId === b.anilistId) || (a.workId !== undefined && a.workId === b.workId)

export async function getHiddenTitles(): Promise<HiddenTitle[]> {
    const raw = (await browser.storage.local.get(HIDDEN_KEY))[HIDDEN_KEY]
    return Array.isArray(raw) ? raw.map(parseHidden).filter(entry => entry !== null) : []
}

// Two quick clicks must not each write a list without the other's title.
let writing: Promise<unknown> = Promise.resolve()
function change(edit: (list: HiddenTitle[]) => HiddenTitle[]): Promise<number> {
    const next = writing.then(async () => {
        const list = edit(await getHiddenTitles()).slice(-HIDDEN_MAX)
        await browser.storage.local.set({ [HIDDEN_KEY]: list })
        return list.length
    })
    writing = next.catch(() => undefined)
    return next
}

export function hideTitle(entry: HiddenTitle, now: number): Promise<number> {
    const title = sanitizePageText(entry.title ?? "", 300)
    const altTitles = sanitizeTextList(entry.altTitles, 8, 300, [title])
    const kept: HiddenTitle = {
        ...(entry.anilistId !== undefined ? { anilistId: entry.anilistId } : {}),
        ...(entry.workId !== undefined ? { workId: entry.workId } : {}),
        ...(title ? { title } : {}),
        ...(altTitles.length > 0 ? { altTitles } : {}),
        ...(isPublicCoverUrl(entry.coverUrl) ? { coverUrl: entry.coverUrl } : {}),
        hiddenAt: now
    }
    return change(list => [...list.filter(other => !isSame(other, kept)), kept])
}

export const unhideTitle = (id: HiddenId): Promise<number> => change(list => list.filter(other => !isSame(other, id)))
