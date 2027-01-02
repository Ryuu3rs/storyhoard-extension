import { SourceError, SourceRequestError } from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"
import {
    readCoverLookups,
    updateCoverLookups,
    type CoverAnswer,
    type CoverLookups
} from "../../core/repositories/covers"
import { resolveCoverFor, type UpdateCheckRequest } from "../sources"
import { askSite, siteLimit } from "../updates"

export const COVER_ANSWER_MS = 86_400_000
export const COVER_RETRY_MS = 3_600_000
export const COVER_MAX_FAILURES = 3
// After this many answers in a row the site means the address it names, and is not just picking one of its hosts.
export const COVER_SETTLED_TIMES = 3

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

// What an answer leaves for the next one.
const keptFrom = (last: CoverAnswer | undefined): Pick<CoverAnswer, "took" | "share" | "refusedPage" | "goneOnce"> => ({
    ...(last?.took ? { took: last.took } : {}),
    ...(last?.share ? { share: last.share } : {}),
    ...(last?.refusedPage ? { refusedPage: last.refusedPage } : {}),
    ...(last?.goneOnce ? { goneOnce: last.goneOnce } : {})
})

export const isRecent = (answer: Pick<CoverAnswer, "at" | "failed">, now: number) =>
    now >= answer.at && now - answer.at < (answer.failed ? COVER_RETRY_MS : COVER_ANSWER_MS)

// A title whose source is not here, such as one pulled before its site was added: nothing was asked, so there is
// nothing to remember.
const canAsk = (title: SiteTitle) => sourceRegistry.get(title.sourceId)?.resolveCover !== undefined

// "cooldown" follows every rule below, "refresh" skips the wait of a single title (the reader asked for covers), and
// "insist" skips all of them (the reader is waiting on this one title).
export type CoverAsk = "cooldown" | "refresh" | "insist"
// `waitsUntil`: the site asked to slow down, which says nothing about the cover, so the title waits for a look after that.
export type SiteCover = Pick<CoverAnswer, "url" | "refused" | "times" | "noPage" | "took"> & { waitsUntil?: number }

// A site that asks for it `times` in a row does not keep its titles waiting for good.
const waitFor = (waitsUntil: number, times = 0): SiteCover | undefined =>
    times > 0 && times < COVER_MAX_FAILURES ? { waitsUntil } : undefined

// The cover a title's series page names, or undefined when it gave no answer. The page is asked at most once a day
// per title, and once an hour after a failure; in between, its last answer stands. A source that asks to slow down
// (429) or fails several times in a row is left alone for an hour. `gone` is the title's cover address when its host
// says it no longer exists, so an answer naming it is asked anew, once. A page that is gone itself names no cover.
export async function siteCoverOf(
    title: SiteTitle,
    { ask = "cooldown", gone }: { ask?: CoverAsk; gone?: string | undefined } = {}
): Promise<SiteCover | undefined> {
    if (ask !== "insist") {
        const now = Date.now()
        const lookups = await readCoverLookups()
        const last = lastSiteCover(lookups, title)
        const stands = last && isRecent(last, now) && (last.url === undefined || last.url !== gone || last.gone)
        const { pausedUntil = 0, limits } = lookups.sources[title.sourceId] ?? {}
        const isPaused = pausedUntil > now && pausedUntil <= now + COVER_RETRY_MS
        if (ask === "cooldown" && stands && !last.failed) return last
        if (isPaused) return waitFor(pausedUntil, limits)
        if (ask === "cooldown" && stands) return last.limited && waitFor(last.at + COVER_RETRY_MS, limits ?? 1)
    }
    try {
        let noPage = false
        const read = (check: UpdateCheckRequest) =>
            resolveCoverFor(title, check).catch((error: unknown) => {
                noPage = error instanceof SourceRequestError && (error.status === 404 || error.status === 410)
                if (noPage) return undefined
                throw error
            })
        const url = await (canAsk(title) ? askSite(title, read, ask === "insist") : read({}))
        if (url === "paused") {
            const { until = Date.now() + 60_000, times = 1 } = (await siteLimit(title)) ?? {}
            return waitFor(until, times)
        }
        return await noteSiteCover(title, url, { gone: url !== undefined && url === gone, noPage })
    } catch (error) {
        if (!canAsk(title)) return undefined
        let limits: number | undefined
        await updateCoverLookups(({ answers, sources }) => {
            const now = Date.now()
            const key = answerKey(title)
            const slowDown = error instanceof SourceRequestError && error.status === 429
            if (key !== undefined) {
                answers[key] = {
                    at: now,
                    failed: true,
                    ...keptFrom(answers[key]),
                    ...(slowDown ? { limited: true } : {})
                }
            }
            if (!(error instanceof SourceError && error.code === "request-failed")) return
            const failures = (sources[title.sourceId]?.failures ?? 0) + 1
            const pause = slowDown || failures >= COVER_MAX_FAILURES
            if (slowDown) limits = (sources[title.sourceId]?.limits ?? 0) + 1
            sources[title.sourceId] = {
                ...(pause ? { failures: 0, pausedUntil: now + COVER_RETRY_MS } : { failures }),
                ...(limits ? { limits } : {})
            }
        })
        return ask === "insist" ? undefined : waitFor(Date.now() + COVER_RETRY_MS, limits)
    }
}

// `isFromTab`: the reader's own page said it, which does not mean that the site answers the background again.
export async function noteSiteCover(
    title: SiteTitle,
    url: string | undefined,
    { gone = false, noPage = false, isFromTab = false } = {}
): Promise<SiteCover> {
    const answer: SiteCover = { ...(url === undefined ? {} : { url }), ...(noPage ? { noPage: true } : {}) }
    if (!canAsk(title)) return answer
    await updateCoverLookups(lookups => {
        const key = answerKey(title)
        const last = lastSiteCover(lookups, title)
        if (url !== undefined && last?.url === url) answer.times = (last.times ?? 1) + 1
        if (last?.took !== undefined) answer.took = last.took
        if (key !== undefined) {
            lookups.answers[key] = { at: Date.now(), ...keptFrom(last), ...answer, ...(gone ? { gone: true } : {}) }
        }
        if (!isFromTab) delete lookups.sources[title.sourceId]
    })
    return answer
}

// Whether what this device gives a title is remembered, so that it is given once.
export const remembersCover = (title: SiteTitle): boolean => canAsk(title) && answerKey(title) !== undefined

// The page of a chapter can share its own first page as its picture. One that the pages of two chapters share is the
// series'. Tells whether another chapter shared this one before.
export async function isSharedByChapters(title: SiteTitle, url: string, chapter: number): Promise<boolean> {
    let isShared = false
    await updateCoverLookups(({ answers }) => {
        const key = answerKey(title)
        if (key === undefined) return
        const { share } = answers[key] ?? {}
        isShared = share?.url === url && share.chapter !== chapter
        if (share?.url !== url) answers[key] = { at: 0, ...answers[key], share: { url, chapter } }
    })
    return isShared
}

// The picture a page in the reader's tab showed was not taken. Nothing is asked about it again for a day, however many
// pages of the title show it.
export async function refusePageCover(title: SiteTitle, url: string): Promise<void> {
    await updateCoverLookups(({ answers }) => {
        const key = answerKey(title)
        if (key !== undefined) answers[key] = { at: 0, ...answers[key], refusedPage: { url, at: Date.now() } }
    })
}

// Whether the cover a title has was gone at its host a day or more ago as well: one 404 can be a passing fault.
export async function wasGoneBefore(title: SiteTitle, url: string): Promise<boolean> {
    let wasGone = false
    await updateCoverLookups(({ answers }) => {
        const key = answerKey(title)
        if (key === undefined) return
        const now = Date.now()
        const last = answers[key]?.goneOnce
        if (last?.url === url && last.at <= now) wasGone = now - last.at >= COVER_ANSWER_MS
        else answers[key] = { at: 0, ...answers[key], goneOnce: { url, at: now } }
    })
    return wasGone
}

// The cover a title has was downloaded, so an earlier 404 was a passing fault.
export async function loadedAgain(title: SiteTitle): Promise<void> {
    if (!lastSiteCover(await readCoverLookups(), title)?.goneOnce) return
    await updateCoverLookups(lookups => void delete lastSiteCover(lookups, title)?.goneOnce)
}

export async function isRefusedPageCover(title: SiteTitle, url: string): Promise<boolean> {
    const refused = lastSiteCover(await readCoverLookups(), title)?.refusedPage
    return refused?.url === url && isRecent(refused, Date.now())
}

// The picture at the address a title's series page named is one other titles have, or gone, so it is not downloaded again
// until the page is next asked.
export async function refuseSiteCover(title: SiteTitle, url: string): Promise<void> {
    await updateCoverLookups(lookups => {
        const answer = lastSiteCover(lookups, title)
        if (answer?.url === url) answer.refused = true
    })
}

export async function tookSiteCover(title: SiteTitle, url: string): Promise<void> {
    await updateCoverLookups(lookups => {
        const answer = lastSiteCover(lookups, title)
        if (answer?.url === url) answer.took = url
    })
}

export async function isRefusedSiteCover(title: SiteTitle, url: string): Promise<boolean> {
    const answer = lastSiteCover(await readCoverLookups(), title)
    return answer?.url === url && answer.refused === true && isRecent(answer, Date.now())
}

// Forgets the answers for titles no longer in the library.
export async function pruneSiteCovers(library: readonly SiteTitle[]): Promise<void> {
    const kept = new Set(library.map(answerKey))
    const { answers } = await readCoverLookups()
    if (Object.keys(answers).every(key => kept.has(key))) return
    await updateCoverLookups(lookups => {
        for (const key of Object.keys(lookups.answers)) if (!kept.has(key)) delete lookups.answers[key]
    })
}
