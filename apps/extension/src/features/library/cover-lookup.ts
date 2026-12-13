import { SourceError, SourceRequestError } from "@amr/source-sdk"
import {
    readCoverLookups,
    updateCoverLookups,
    type CoverAnswer,
    type CoverLookups
} from "../../core/repositories/covers"
import { resolveCoverFor } from "../sources"

export const COVER_ANSWER_MS = 86_400_000
export const COVER_RETRY_MS = 3_600_000
export const COVER_MAX_FAILURES = 3

export type SiteTitle = { sourceId: string; sourceMangaId?: string; mangaUrl?: string }

// What a title's answer is kept under, or undefined for a title no source can look up.
function answerKey(title: SiteTitle): string | undefined {
    const series = title.sourceMangaId ?? title.mangaUrl
    return series === undefined ? undefined : `${title.sourceId}:${series}`
}

export function lastSiteCover({ answers }: CoverLookups, title: SiteTitle): CoverAnswer | undefined {
    const key = answerKey(title)
    return key === undefined ? undefined : answers[key]
}

const isRecent = (answer: CoverAnswer, now: number) =>
    now >= answer.at && now - answer.at < (answer.failed ? COVER_RETRY_MS : COVER_ANSWER_MS)

// The cover a title's series page names, or undefined when it gave no answer. The page is asked at most once a day
// per title, and once an hour after a failure; in between, its last answer stands. A source that asks to slow down
// (429) or fails several times in a row is left alone for an hour. `ask` skips all of that, for a title the reader
// is waiting on; `broken` is the title's cover address when that does not load, so an answer naming it is asked anew.
export async function siteCoverOf(
    title: SiteTitle,
    { ask = false, broken }: { ask?: boolean; broken?: string | undefined } = {}
): Promise<{ url?: string } | undefined> {
    if (!ask) {
        const now = Date.now()
        const lookups = await readCoverLookups()
        const last = lastSiteCover(lookups, title)
        if (last && isRecent(last, now) && (last.failed || last.url === undefined || last.url !== broken)) {
            return last.failed ? undefined : last
        }
        const pausedUntil = lookups.sources[title.sourceId]?.pausedUntil ?? 0
        if (pausedUntil > now && pausedUntil <= now + COVER_RETRY_MS) return undefined
    }
    try {
        const url = await resolveCoverFor(title)
        await noteSiteCover(title, url)
        return url === undefined ? {} : { url }
    } catch (error) {
        await updateCoverLookups(({ answers, sources }) => {
            const now = Date.now()
            const key = answerKey(title)
            if (key !== undefined) answers[key] = { at: now, failed: true }
            if (!(error instanceof SourceError && error.code === "request-failed")) return
            const failures = (sources[title.sourceId]?.failures ?? 0) + 1
            const slowDown = error instanceof SourceRequestError && error.status === 429
            const pause = slowDown || failures >= COVER_MAX_FAILURES
            sources[title.sourceId] = pause ? { failures: 0, pausedUntil: now + COVER_RETRY_MS } : { failures }
        })
        return undefined
    }
}

export async function noteSiteCover(title: SiteTitle, url: string | undefined): Promise<void> {
    await updateCoverLookups(({ answers, sources }) => {
        const key = answerKey(title)
        if (key !== undefined) answers[key] = { at: Date.now(), ...(url === undefined ? {} : { url }) }
        delete sources[title.sourceId]
    })
}
