import { libraryHandlers } from "../features/library/handlers"
import { updatesSourcesHandlers } from "../features/updates/handlers"
import { communityHandlers } from "../features/community/handlers"
import { anilistHandlers } from "../features/anilist/handlers"
import { linkHandlers } from "../features/anilist/link-question"
import { dataSyncSettingsHandlers } from "../features/data-sync/data-sync-settings-handlers"
import { readerHandlers } from "../features/on-page/handlers"
import { readerPageHandlers } from "../features/on-page/reader-page-handlers"
import {
    analyticsHandlers,
    downloadsBookmarksHandlers
} from "../features/data-sync/downloads-bookmarks-analytics-handlers"
import { suggestionsHandlers } from "../features/discover/suggestions-handlers"
import { accountHandlers } from "../features/account-sync/account-handlers"
import { importHandlers } from "../features/imports/handlers"
import { fixItHandlers } from "../features/sources/fix-it-handlers"
import { resolveSourcesHandlers } from "../features/discover/resolve-sources-handlers"
import { addSourceHandlers } from "../features/sources/add-source-handlers"
import { followAllHandlers } from "../features/on-page/follow-all"
import { handoffHandlers } from "../features/account-sync/handoff-handlers"
import { siteSessionHandlers } from "../features/sources/site-session-handlers"
import { supportHandlers } from "../features/support/handlers"
import { titleSourcesHandlers } from "../features/titles/handlers"
import { movedIds } from "../features/account-sync"
import type { RuntimeRequest } from "../runtime"
import type { HandlerContext, HandlerMap } from "./handler-types"

// Only the development reader page sends these. A build without that page (wxt.config.ts) has no handler for them.
const readerPage: HandlerMap =
    import.meta.env.VITE_ARCH_TRACK === "A" ? { ...readerPageHandlers, ...downloadsBookmarksHandlers } : {}

// Merged dispatch table for every RuntimeRequest variant. TypeScript's structural
// typing can't prove a spread of six Partial<HandlerMap> objects is jointly
// exhaustive even when it genuinely is, so exhaustiveness (every message type has
// exactly one handler, no gaps, no duplicates) is verified at runtime instead -
// see dispatch.test.ts, which checks this against RUNTIME_REQUEST_TYPES and each
// individual group's key count.
export const handlers: HandlerMap = {
    ...libraryHandlers,
    ...updatesSourcesHandlers,
    ...communityHandlers,
    ...anilistHandlers,
    ...linkHandlers,
    ...dataSyncSettingsHandlers,
    ...readerHandlers,
    ...readerPage,
    ...analyticsHandlers,
    ...suggestionsHandlers,
    ...accountHandlers,
    ...importHandlers,
    ...resolveSourcesHandlers,
    ...fixItHandlers,
    ...addSourceHandlers,
    ...followAllHandlers,
    ...handoffHandlers,
    ...siteSessionHandlers,
    ...supportHandlers,
    ...titleSourcesHandlers
}

// A page open on a title names it by the id it had then, also after a sync moved the title to another one.
async function withCurrentIds(request: RuntimeRequest): Promise<RuntimeRequest> {
    const { mangaId, primaryId, loserIds, mangaIds, picks } = request as {
        mangaId?: string
        primaryId?: string
        loserIds?: string[]
        mangaIds?: string[]
        picks?: { mangaId: string }[]
    }
    const lists = [...(loserIds ?? []), ...(mangaIds ?? []), ...(picks ?? []).map(pick => pick.mangaId)]
    const ids = [...(mangaId ? [mangaId] : []), ...(primaryId ? [primaryId] : []), ...lists]
    // Remove on a page of a copy that went into another title means that copy, which is gone, and never the title.
    const moved = await movedIds(ids, { sameSeries: request.type === "library:remove" })
    if (moved.size === 0) return request
    const now = (id: string) => moved.get(id) ?? id
    return {
        ...request,
        ...(mangaId && { mangaId: now(mangaId) }),
        ...(primaryId && { primaryId: now(primaryId) }),
        ...(loserIds && { loserIds: loserIds.map(now) }),
        ...(mangaIds && { mangaIds: mangaIds.map(now) }),
        ...(picks && { picks: picks.map(pick => ({ ...pick, mangaId: now(pick.mangaId) })) })
    } as RuntimeRequest
}

export async function answerRequest(request: RuntimeRequest, ctx: HandlerContext): Promise<unknown> {
    const handler = handlers[request.type] as (request: RuntimeRequest, ctx: HandlerContext) => Promise<unknown>
    return handler(await withCurrentIds(request), ctx)
}

// Exposed only for the exhaustiveness/duplicate-key test - not used by the dispatcher.
export const handlerGroups = {
    libraryHandlers,
    updatesSourcesHandlers,
    communityHandlers,
    anilistHandlers,
    linkHandlers,
    dataSyncSettingsHandlers,
    readerHandlers,
    readerPage,
    analyticsHandlers,
    suggestionsHandlers,
    accountHandlers,
    importHandlers,
    resolveSourcesHandlers,
    fixItHandlers,
    addSourceHandlers,
    followAllHandlers,
    handoffHandlers,
    siteSessionHandlers,
    supportHandlers,
    titleSourcesHandlers
}
