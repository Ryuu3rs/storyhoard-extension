import type { LiveScope } from "../live"
import type { RuntimeRequest } from "../runtime"

// One entry per RuntimeRequest type whose handler mutates data that a live-bus
// subscriber (App.svelte's library/reader tab, reader/App.svelte) cares about.
// The dispatcher (entrypoints/background.ts) looks this up after a handler
// resolves successfully and calls publishLive(scopes, ...) automatically - see
// that file for the exact call site.
//
// A type is deliberately absent from this map (and present in READ_ONLY_TYPES
// instead) when either:
//   - it doesn't mutate anything (a genuine read), or
//   - it mutates storage that no LiveScope-driven UI reads (e.g. sync config,
//     analytics events, community profile/rank - none of "library", "chapters",
//     "progress" cover them, and inventing a scope for them would just cause
//     spurious refreshes), or
//   - the mutation it causes is already published from elsewhere, so an entry
//     here would double-publish:
//       - "page:capture" and "chapter:open-in-reader" both funnel through
//         captureChapter(), which itself calls publishLive() on both success
//         paths (the scraped branch and the external-tracking fallback for
//         anti-scrape/spoiler/dead-CDN sources - see background/capture.ts) -
//         same for the auto-capture path in entrypoints/background.ts's
//         tabs.onUpdated listener, which doesn't go through the dispatcher at
//         all.
//       - "reader:chapters" self-publishes on every path that writes
//         db.chapters: the getChapterListUrl branch triggers
//         scheduleChapterListRefresh(), which publishes from
//         background/chapter-cache.ts once its bulkPut commits, and the
//         standard-fetch fallback (listChaptersBySource) publishes directly
//         after its own bulkPut in handlers/reader.ts.
//       - "reader:resolve"'s bot-blocked fallback branch mines sibling episodes
//         via mineAndCacheEpisodesFromHtml(), which publishes on its own once that
//         write commits (see background/chapter-cache.ts). Its own chapter put +
//         optional coverUrl backfill (saveReaderResolvedChapter) is published from
//         MUTATION_SCOPES below with ["chapters", "library"] - the "library" scope
//         is what covers the coverUrl backfill a chapters-only publish would miss.
//       - "chapter:adjacent"'s two stale-cache-refresh branches each publish
//         directly after their own db.chapters.bulkPut in handlers/library.ts.
//       - "updates:check" only kicks off checkUpdates() fire-and-forget; the
//         actual per-title mutations publish from inside that loop (see
//         handlers/updates-sources.ts).
//       - "library:link-url"'s synchronous part (linking the manga to a new
//         source/URL) is covered here with ["library"], but its fire-and-forget
//         background chapter fetch publishes manually from within the handler
//         (handlers/library.ts) since it completes after the response already
//         went out.
//   - "settings:update" specifically: settings already live under a single
//     "settings" key in storage.local, so pages watch storage.onChanged for
//     that key directly instead of going through the live bus (see
//     entrypoints/app/App.svelte and entrypoints/reader/App.svelte).
export const MUTATION_SCOPES: Partial<Record<RuntimeRequest["type"], LiveScope[]>> = {
    "library:remove": ["library"],
    "library:clear": ["all"],
    "library:clear-history": ["all"],
    "library:rate": ["library"],
    "library:manual": ["library"],
    "library:hold": ["library"],
    "library:status": ["library"],
    "library:nsfw": ["library"],
    "library:categories": ["library"],
    "library:numbers": ["library"],
    "library:dismiss": ["library"],
    "anilist:import": ["library"],
    "library:merge": ["library", "chapters", "progress"],
    "library:cleanup:apply": ["library", "chapters", "progress"],
    "library:relink": ["library", "chapters"],
    "library:link-url": ["library"],
    "library:switch": ["library", "chapters"],
    "fixit:enable-site": ["library"],
    "source:turn-on": ["library"],
    "fixit:find": ["library", "chapters"],
    "fixit:names": ["library"],
    "title:source-prefer": ["library"],
    "title:source-remove": ["library"],
    "title:source-link": ["library"],
    "source:add-found": ["library", "chapters"],
    "title:source-change": ["library", "chapters"],
    "title:source-undo": ["library", "chapters"],
    // Background auto-resolve sweep adopts sources via library:switch, so it writes the
    // same scopes; a library refresh after it runs picks up every adopted row at once.
    "import:resolve": ["library", "chapters"],
    // Site deep-link adds a title then adopts a source (same writes as import:resolve).
    "site:open": ["library", "chapters"],
    "library:add": ["library", "chapters"],
    "library:quick-add": ["library"],
    "library:covers:backfill": ["library"],
    "library:metadata:backfill": ["library"],
    "library:reading-prefs": ["library"],
    "data:import": ["all"],
    "import:reader": ["library"],
    "data:seed": ["all"],
    "data:backup:restore": ["all"],
    "sync:pull": ["all"],
    "reader:resolve": ["chapters", "library"],
    "reader:progress": ["progress"],
    "bookmark:toggle": ["progress"],
    "bookmark:remove": ["progress"],
    "chapter:download": ["library"],
    "chapter:download:remove": ["library"],
    "chapter:track": ["library", "chapters"],
    // Linking runs a first sync inline; a manual sync may create/update/remove titles.
    "account:link": ["library", "chapters"],
    "account:sync": ["library", "chapters"],
    // The link handoff finishes by linking the account (same first sync as account:link), so it
    // refreshes the same scopes. handoff:hello/pending/cancel are read-only (below). handoff:code now
    // only stages a pending link, but still refreshes nothing new beyond what handoff:confirm does.
    "handoff:code": ["library", "chapters"],
    "handoff:confirm": ["library", "chapters"]
}

// Types whose writes report change events (src/core/events) once they commit; the live bridge
// (background/live-bridge.ts) turns those into live publishes, so the dispatcher publishes nothing for
// them. A type moves here from MUTATION_SCOPES when its writer reports its own changes.
export const CHANGE_EVENT_TYPES: ReadonlySet<RuntimeRequest["type"]> = new Set<RuntimeRequest["type"]>(["library:note"])

// Every RuntimeRequest type that either performs no mutation, or mutates data
// outside the live bus's scope (see the comment above MUTATION_SCOPES for why
// each of these is here rather than there). Kept as an explicit set (rather
// than "everything not in MUTATION_SCOPES") so mutation-scopes.test.ts can
// assert every type is accounted for exactly once with no gaps.
export const READ_ONLY_TYPES: ReadonlySet<RuntimeRequest["type"]> = new Set<RuntimeRequest["type"]>([
    "library:list",
    "library:get",
    "library:cleanup:scan",
    "stats:get",
    "history:list",
    "chapter:adjacent",
    "chapter:resume",
    "activity:get",
    "data:export",
    "data:import:preview",
    "data:backup:list",
    "sync:status",
    "sync:config",
    "sync:push",
    "anilist:status",
    "anilist:config",
    // anilist:sync is fire-and-forget and publishes ["library"] itself once the
    // background push finishes, so it belongs here rather than in MUTATION_SCOPES
    // (same pattern as updates:check).
    "anilist:sync",
    "log:export",
    "manga:search",
    "manga:chapters",
    "manga:genres",
    "source:permission:check",
    "sources:list",
    "sources:ping",
    "sources:health",
    "updates:check",
    "updates:get",
    // The site-session store publishes its own "siteSessions" live event; no library data changes.
    "site-session:list",
    "site-session:set",
    "extension-update:check",
    "extension-update:download",
    "updates:new-chapters",
    "page:current",
    "page:capture",
    "chapter:siblings",
    "analytics:record",
    "analytics:summary",
    "reader:chapters",
    "reader:progress:get",
    "bookmark:pages",
    "bookmark:list",
    "chapter:open-in-reader",
    // ARCH TRACK A: both only open a tab / read the version pool - no DB write, no live-bus event
    // (same rationale as chapter:open-in-reader just above).
    "work:open-best",
    "work:best-for-url",
    "work:chapter-list",
    // Reads which panel mode a page belongs to; nothing is written.
    "panel:resolve-mode",
    // Writes version-pool rows (a device-local ranking cache) but publishes no live event; the next
    // library:list / panel open reads the fresh pool.
    "work:record-mirrors",
    // Stores the chapter list the panel read from the user's page and publishes ["chapters", "library"]
    // itself, and only when something changed: the panel sends the list on every page load, and an
    // unconditional scope publish here would wake every open view for a no-op.
    "work:record-chapter-list",
    // Keeps a local tracking-only record for a reader page the user has not followed. Publishes
    // ["library", "chapters"] itself, and only when it recorded something: the panel sends it on each
    // detected page load and auto-add may be off, which makes it a no-op.
    "work:track-detected",
    "chapter:download:get",
    "downloads:list",
    "community:status",
    "community:register",
    "community:toggle",
    "community:decline",
    "community:delete-data",
    "community:sync",
    "community:rate",
    "community:manga-stats",
    "community:announcements",
    "community:trending",
    // account profile reads/writes live in the protected store; no live-bus scope covers them.
    "account:status",
    // Reads the Scales wallet from weeb.ltd; writes nothing locally, no live-bus scope applies.
    "account:wallet",
    // Mints and stores a one-time handoff nonce in storage.local; no library mutation, no live scope.
    "handoff:hello",
    // Read/clear the pending-link staging in the protected store; no library mutation, no live scope.
    "handoff:pending",
    "handoff:cancel",
    "source:info",
    // The source:* "Add site" messages read/write the added-source store (archProfiles) and the live
    // source registry; no library/chapters/progress live-bus scope covers either.
    "source:detect",
    "source:add-from-tab",
    // Turns a setting on and runs the tab's page through the same add as source:add-from-tab.
    "source:follow-all",
    "source:list",
    "source:tracking-only",
    "source:host-origins",
    "source:remove",
    // The source labels read and write the user's own source order and names (sourcePrefs); the
    // library, chapters and progress scopes cover none of it, and the app re-reads the labels itself.
    "source:labels",
    "source:rename",
    "source:move",
    // Reads and previews for a title's sources; a preview lists the other source's chapters but stores nothing.
    "title:sources",
    "source:find-availability",
    "source:find-titles",
    "source:find-cancel",
    "title:unresolved",
    "title:source-preview",
    // source:resolve runs aggregate source search + scoring and returns candidates.
    // It writes nothing (adopting a result is a separate, later message), so no
    // live-bus scope applies.
    "source:resolve",
    "search:other-names",
    // Title search against the shared catalog (or AniList); writes nothing.
    "catalog:search",
    "catalog:offer",
    // weeb.ltd's public Discover rails; only its own cache is written.
    "discover:weeb",
    "catalog:site-chapters",
    // Fix-it page: which sites can be switched back on, and which titles still carry an address for a name.
    "fixit:overview",
    "fixit:library-sites",
    "account:unlink",
    "suggestions:get",
    "suggestions:continue",
    // hide/unhide persist a small storage.local set the Discover tab re-reads on its own
    // suggestions:get; no live-bus scope covers Discover, so they belong here not in
    // MUTATION_SCOPES (same rationale as community profile writes).
    "suggestions:hide",
    "suggestions:unhide",
    "settings:get",
    "settings:update"
])
