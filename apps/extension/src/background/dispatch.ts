import { libraryHandlers } from "../features/library/handlers"
import { updatesSourcesHandlers } from "../features/updates/handlers"
import { communityHandlers } from "../features/community/handlers"
import { anilistHandlers } from "../features/anilist/handlers"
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
import { titleSourcesHandlers } from "../features/titles/handlers"
import type { HandlerMap } from "./handler-types"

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
    ...titleSourcesHandlers
}

// Exposed only for the exhaustiveness/duplicate-key test - not used by the dispatcher.
export const handlerGroups = {
    libraryHandlers,
    updatesSourcesHandlers,
    communityHandlers,
    anilistHandlers,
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
    titleSourcesHandlers
}
