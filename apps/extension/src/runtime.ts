import { z } from "zod"
import { validateUsername } from "@amr/normalize"
import { isUpdateIntervalMinutes } from "./features/updates/update-schedule"
import { WORK_ID } from "./core/work-identity"

// One schema builder per request type. A worker wakes for every alarm and navigation, and building all
// of them up front was work most wakes never use; each is built the first time its type arrives.
const shippedSchemas = {
    "library:list": () => z.object({ type: z.literal("library:list") }),
    "library:rows": () => z.object({ type: z.literal("library:rows"), ids: z.array(z.string().min(1)).max(5000) }),
    "library:overview": () => z.object({ type: z.literal("library:overview") }),
    "library:get": () => z.object({ type: z.literal("library:get"), mangaId: z.string().min(1) }),
    "library:remove": () => z.object({ type: z.literal("library:remove"), mangaId: z.string().min(1) }),
    "library:clear": () => z.object({ type: z.literal("library:clear") }),
    "library:clear-history": () => z.object({ type: z.literal("library:clear-history") }),
    "library:rate": () =>
        z.object({
            type: z.literal("library:rate"),
            mangaId: z.string().min(1),
            rating: z.number().int().min(0).max(5)
        }),
    "library:manual": () =>
        z.object({ type: z.literal("library:manual"), mangaId: z.string().min(1), manual: z.boolean() }),
    "library:hold": () =>
        z.object({ type: z.literal("library:hold"), mangaId: z.string().min(1), onHold: z.boolean() }),
    "library:status": () =>
        z.object({
            type: z.literal("library:status"),
            mangaId: z.string().min(1),
            status: z.union([z.enum(["paused", "dropped", "planning"]), z.null()])
        }),
    "library:nsfw": () => z.object({ type: z.literal("library:nsfw"), mangaId: z.string().min(1), nsfw: z.boolean() }),
    // A page sends the tags to add and to take away. The whole list is still taken from a page that sends it.
    "library:categories": () => {
        const tags = z.array(z.string().trim().min(1)).max(20).optional()
        return z.object({
            type: z.literal("library:categories"),
            mangaId: z.string().min(1),
            categories: tags,
            add: tags,
            remove: z.array(z.string()).max(20).optional()
        })
    },
    "library:numbers": () =>
        z.object({
            type: z.literal("library:numbers"),
            mangaId: z.string().min(1),
            latestChapterNumber: z.union([z.number().finite().nonnegative(), z.null()]).optional(),
            lastReadChapterNumber: z.union([z.number().finite().nonnegative(), z.null()]).optional(),
            lastReadChapterId: z.union([z.string(), z.null()]).optional(),
            forwardOnly: z.boolean().optional()
        }),
    "library:dismiss": () => z.object({ type: z.literal("library:dismiss"), mangaId: z.string().min(1) }),
    "library:merge": () =>
        z.object({
            type: z.literal("library:merge"),
            primaryId: z.string().min(1),
            loserIds: z.array(z.string().min(1)).min(1).max(50),
            keepsAddress: z.boolean().optional()
        }),
    "library:cleanup:scan": () => z.object({ type: z.literal("library:cleanup:scan") }),
    "library:cleanup:apply": () =>
        z.object({
            type: z.literal("library:cleanup:apply"),
            groups: z
                .array(
                    z.object({
                        canonicalId: z.string().min(1),
                        sourceId: z.string().min(1),
                        sourceMangaId: z.string().min(1),
                        mangaUrl: z.string(),
                        representativeChapterUrl: z.string(),
                        losers: z
                            .array(
                                z.object({
                                    mangaId: z.string().min(1),
                                    matchedBy: z.enum(["adapter", "pathname", "scrape"])
                                })
                            )
                            .max(200)
                    })
                )
                .min(1)
                .max(100)
        }),
    "library:relink": () => z.object({ type: z.literal("library:relink"), mangaId: z.string().min(1), url: z.url() }),
    "library:link-url": () =>
        z.object({ type: z.literal("library:link-url"), mangaId: z.string().min(1), mangaUrl: z.url() }),
    "library:switch": () =>
        z.object({
            type: z.literal("library:switch"),
            mangaId: z.string().min(1),
            sourceId: z.string().min(1),
            sourceMangaId: z.string().min(1),
            mangaUrl: z.url(),
            allowTabFallback: z.boolean().optional()
        }),
    "library:add": () =>
        z.object({
            type: z.literal("library:add"),
            sourceId: z.string().min(1),
            sourceMangaId: z.string().min(1),
            mangaUrl: z.url(),
            title: z.string().trim().min(1),
            coverUrl: z.url().optional()
        }),
    // The series page of a title on a site the extension reads: adds the title with nothing read.
    "library:add-series": () => z.object({ type: z.literal("library:add-series"), url: z.url() }),
    "library:quick-add": () =>
        z
            .object({
                type: z.literal("library:quick-add"),
                anilistId: z.number().int().positive().optional(),
                workId: z.string().regex(WORK_ID).optional(),
                title: z.string().trim().min(1),
                coverUrl: z.string().optional(),
                genres: z.array(z.string()).optional(),
                altTitles: z.array(z.string().trim().min(1).max(300)).max(8).optional(),
                mediaType: z.enum(["manga", "manhwa", "manhua", "webtoon", "novel", "book"]).optional(),
                mode: z.enum(["read", "planning"])
            })
            .refine(r => r.anilistId !== undefined || r.workId !== undefined, "needs an AniList id or a Work id"),
    "library:covers:backfill": () =>
        z.object({
            type: z.literal("library:covers:backfill"),
            mangaId: z.string().optional(),
            // Not started by the reader, so titles asked about lately are not asked about again.
            automatic: z.boolean().optional()
        }),
    "library:metadata:backfill": () => z.object({ type: z.literal("library:metadata:backfill") }),
    "stats:get": () => z.object({ type: z.literal("stats:get") }),
    "history:list": () => z.object({ type: z.literal("history:list") }),
    "chapter:adjacent": () => z.object({ type: z.literal("chapter:adjacent"), mangaId: z.string().min(1) }),
    "chapter:resume": () => z.object({ type: z.literal("chapter:resume"), mangaId: z.string().min(1) }),
    "library:note": () => z.object({ type: z.literal("library:note"), mangaId: z.string().min(1), note: z.string() }),
    "library:reading-prefs": () =>
        z.object({
            type: z.literal("library:reading-prefs"),
            mangaId: z.string().min(1),
            readingDirection: z.union([z.enum(["ltr", "rtl", "vertical"]), z.null()]).optional(),
            pageFit: z.union([z.enum(["width", "height", "contain", "original", "actual"]), z.null()]).optional(),
            pageWidthPct: z.union([z.number().int().min(30).max(100), z.null()]).optional(),
            noGapContinuous: z.union([z.boolean(), z.null()]).optional(),
            continuousScroll: z.union([z.boolean(), z.null()]).optional(),
            readerTheme: z.union([z.enum(["auto", "light", "dark"]), z.null()]).optional()
        }),
    "activity:get": () => z.object({ type: z.literal("activity:get"), days: z.number().int().positive().optional() }),
    "data:export": () => z.object({ type: z.literal("data:export") }),
    "data:import:preview": () => z.object({ type: z.literal("data:import:preview"), envelope: z.unknown() }),
    "data:import": () =>
        z.object({
            type: z.literal("data:import"),
            envelope: z.unknown(),
            resolutions: z.record(z.string(), z.enum(["overwrite", "skip", "merge"])).optional()
        }),
    "data:seed": () => z.object({ type: z.literal("data:seed") }),
    "data:backup:list": () => z.object({ type: z.literal("data:backup:list") }),
    "data:backup:restore": () =>
        z.object({ type: z.literal("data:backup:restore"), id: z.number().int().nonnegative() }),
    "sync:status": () => z.object({ type: z.literal("sync:status") }),
    "sync:config": () =>
        z.object({
            type: z.literal("sync:config"),
            config: z.object({
                token: z.string().optional(),
                // Interpolated into /gists/<id>; GitHub gist ids are hex. Empty clears it (auto-create).
                gistId: z
                    .string()
                    .regex(/^(?:[a-f0-9]{1,64})?$/i)
                    .optional(),
                autoSync: z.boolean().optional()
            })
        }),
    "sync:push": () => z.object({ type: z.literal("sync:push") }),
    "sync:pull": () => z.object({ type: z.literal("sync:pull") }),
    "anilist:status": () => z.object({ type: z.literal("anilist:status") }),
    "anilist:config": () =>
        z.object({
            type: z.literal("anilist:config"),
            config: z.object({
                token: z.string().optional(),
                autoSync: z.boolean().optional(),
                syncMembership: z.boolean().optional(),
                statusPush: z.boolean().optional(),
                statusPull: z.boolean().optional()
            })
        }),
    "anilist:sync": () => z.object({ type: z.literal("anilist:sync") }),
    "anilist:import": () => z.object({ type: z.literal("anilist:import") }),
    "anilist:link": () => z.object({ type: z.literal("anilist:link"), mangaId: z.string().min(1) }),
    "anilist:link-answer": () =>
        z.object({
            type: z.literal("anilist:link-answer"),
            mangaId: z.string().min(1),
            from: z.number().int().positive(),
            to: z.number().int().positive(),
            answer: z.enum(["change", "keep", "undo"])
        }),
    "log:export": () => z.object({ type: z.literal("log:export") }),
    "support:rows": () => z.object({ type: z.literal("support:rows"), mangaId: z.string().min(1).optional() }),
    "manga:search": () => z.object({ type: z.literal("manga:search"), query: z.string().min(1) }),
    "manga:chapters": () => z.object({ type: z.literal("manga:chapters"), mangaId: z.string().min(1) }),
    "manga:genres": () => z.object({ type: z.literal("manga:genres"), mangaId: z.string().min(1) }),
    "source:permission:check": () => z.object({ type: z.literal("source:permission:check") }),
    "sources:list": () => z.object({ type: z.literal("sources:list") }),
    "sources:ping": () => z.object({ type: z.literal("sources:ping") }),
    "updates:check": () =>
        z.object({
            type: z.literal("updates:check"),
            sourceId: z.string().optional(),
            sourceIds: z.array(z.string().min(1)).max(500).optional(),
            // Only these titles, for "Retry now".
            mangaIds: z.array(z.string().min(1)).min(1).max(20_000).optional()
        }),
    "updates:get": () => z.object({ type: z.literal("updates:get") }),
    "updates:repair-chapter-numbers": () => z.object({ type: z.literal("updates:repair-chapter-numbers") }),
    "site-session:list": () => z.object({ type: z.literal("site-session:list") }),
    "site-session:set": () => z.object({ type: z.literal("site-session:set"), origin: z.url(), enabled: z.boolean() }),
    "extension-update:check": () =>
        z.object({ type: z.literal("extension-update:check"), force: z.boolean().optional() }),
    "extension-update:download": () => z.object({ type: z.literal("extension-update:download") }),
    "extension-update:install": () => z.object({ type: z.literal("extension-update:install") }),
    "updates:last-checked": () => z.object({ type: z.literal("updates:last-checked"), mangaId: z.string().min(1) }),
    "updates:use-listed-number": () =>
        z.object({ type: z.literal("updates:use-listed-number"), mangaId: z.string().min(1) }),
    "updates:new-chapters": () => z.object({ type: z.literal("updates:new-chapters"), mangaId: z.string().min(1) }),
    "page:current": () => z.object({ type: z.literal("page:current") }),
    "page:capture": () => z.object({ type: z.literal("page:capture"), url: z.url() }),
    "chapter:siblings": () => z.object({ type: z.literal("chapter:siblings"), url: z.url() }),
    "analytics:record": () =>
        z.object({
            type: z.literal("analytics:record"),
            event: z.enum([
                "capture_ok",
                "capture_error",
                "reader_opened",
                "on_site_track",
                "panel_action",
                "resolve_direct",
                "resolve_tab",
                "install",
                "account_linked",
                "first_title_added",
                "discover_rail_open"
            ]),
            sourceId: z.string().max(200).optional(),
            detail: z.string().max(500).optional()
        }),
    "analytics:summary": () =>
        z.object({ type: z.literal("analytics:summary"), days: z.number().int().positive().optional() }),
    "chapter:track": () =>
        z.object({
            type: z.literal("chapter:track"),
            url: z.url(),
            // The chapter label the page itself shows (selected dropdown entry, current link, document
            // title). The handler reads the chapter number from it for a source whose URL holds no number.
            label: z.string().max(200).optional()
        }),
    // A reader page the user has not followed: the panel asks the background to keep a local, tracking-only
    // record of the visit (see detected-site.ts) so the page's own chapter list has a title to attach to.
    // `markRead` marks the chapter read whatever the mark-read-on-visit setting says (Mark read, Mark & next,
    // the end-of-chapter auto-mark). Adding a title the library does not have yet always follows the
    // auto-add setting and its caps: the page can draw over the panel, so no page click may override them.
    "work:track-detected": () =>
        z.object({
            type: z.literal("work:track-detected"),
            url: z.url(),
            label: z.string().max(200).optional(),
            markRead: z.boolean().optional()
        }),
    // The on-site panel's quiet "a more complete version is available" hint.
    "work:best-for-url": () => z.object({ type: z.literal("work:best-for-url"), url: z.url() }),
    // The on-site panel's chapter dropdown. Typed (not an arch-only raw message) because the panel
    // ships to every user, so the handler must too.
    "work:chapter-list": () => z.object({ type: z.literal("work:chapter-list"), url: z.url() }),
    // The on-site panel asks which mode a page it has navigated to in-page belongs to, so a site that was
    // followed (or is no longer) since the panel was built does not keep the mode it started with.
    "panel:resolve-mode": () => z.object({ type: z.literal("panel:resolve-mode"), url: z.url() }),
    // The chapter list the on-site panel read from the user's own rendered page. Every item is
    // re-validated by the handler (own origin, own chapter URL shape, number parsed from the text).
    "work:record-chapter-list": () =>
        z.object({
            type: z.literal("work:record-chapter-list"),
            url: z.url(),
            mangaId: z.string().min(1).optional(),
            items: z.array(z.object({ url: z.string().max(2048), text: z.string().max(300) })).max(2000)
        }),
    // Record cross-source versions for a tracked title (from a mirror check), so the ranker and the
    // on-site "better version" hint have real alternatives to compare against the user's source.
    "work:record-mirrors": () =>
        z.object({
            type: z.literal("work:record-mirrors"),
            mangaId: z.string().min(1),
            mirrors: z
                .array(
                    z.object({
                        sourceId: z.string().min(1),
                        sourceMangaId: z.string().optional(),
                        url: z.url(),
                        latestChapter: z.string().optional()
                    })
                )
                .max(200)
        }),
    "community:status": () => z.object({ type: z.literal("community:status") }),
    "community:register": () =>
        z.object({
            type: z.literal("community:register"),
            username: z.string().refine(v => validateUsername(v).ok, "invalid username")
        }),
    "community:toggle": () => z.object({ type: z.literal("community:toggle"), enabled: z.boolean() }),
    "community:decline": () => z.object({ type: z.literal("community:decline") }),
    "community:delete-data": () => z.object({ type: z.literal("community:delete-data") }),
    "community:sync": () => z.object({ type: z.literal("community:sync") }),
    "community:rate": () =>
        z.object({
            type: z.literal("community:rate"),
            mangaTitle: z.string().min(1),
            rating: z.number().int().min(0).max(5)
        }),
    "community:manga-stats": () =>
        z.object({ type: z.literal("community:manga-stats"), mangaTitle: z.string().min(1) }),
    "community:announcements": () => z.object({ type: z.literal("community:announcements") }),
    "community:trending": () => z.object({ type: z.literal("community:trending") }),
    "account:status": () => z.object({ type: z.literal("account:status") }),
    "account:link": () => z.object({ type: z.literal("account:link"), token: z.string().trim().min(10).max(200) }),
    "account:unlink": () => z.object({ type: z.literal("account:unlink") }),
    "account:sync": () => z.object({ type: z.literal("account:sync") }),
    "account:wallet": () => z.object({ type: z.literal("account:wallet") }),
    // H34 link handoff, relayed by the weeb.ltd bridge content script only. The handlers re-check
    // the sender origin is exactly weeb.ltd and refuse unless the linkHandoff flag is on. The nonce
    // is 22-64 url-safe chars (what the extension itself minted); the code is the site's one-time code.
    "handoff:hello": () => z.object({ type: z.literal("handoff:hello") }),
    "handoff:code": () =>
        z.object({
            type: z.literal("handoff:code"),
            nonce: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/),
            code: z.string().min(1).max(256)
        }),
    // Sent only by the extension's own confirm page (app.html), never the bridge: read the pending
    // link's handle, confirm it (store the token), or cancel it (drop the token).
    "handoff:pending": () => z.object({ type: z.literal("handoff:pending") }),
    // The account name the confirm screen showed, so a staging that replaced it meanwhile is not linked.
    "handoff:confirm": () => z.object({ type: z.literal("handoff:confirm"), handle: z.string().max(200).optional() }),
    "handoff:cancel": () => z.object({ type: z.literal("handoff:cancel") }),
    // "Add site": detect a reader page the extension does not recognise, add it as a source from
    // the user's click, and manage the sources added that way. `url` must still be the tab's page.
    "source:detect": () =>
        z.object({ type: z.literal("source:detect"), url: z.url(), tabId: z.number().int().nonnegative().optional() }),
    // Finishes the popup's one-click setup (all-sites access plus following) once the grant is held.
    "source:follow-all": () => z.object({ type: z.literal("source:follow-all") }),
    "source:add-from-tab": () =>
        z.object({
            type: z.literal("source:add-from-tab"),
            url: z.url(),
            tabId: z.number().int().nonnegative().optional(),
            // The site's origins whose access the popup was given for this add, not held before the click: a failed
            // add gives back these alone.
            grantedOrigins: z.array(z.string().max(300)).max(8).optional()
        }),
    // Turns a switched-off library site back on from one of its pages, once the popup holds its access.
    "source:turn-on": () =>
        z.object({
            type: z.literal("source:turn-on"),
            url: z.url(),
            tabId: z.number().int().nonnegative().optional(),
            // As for an add, but every pattern the stored site reads from, its image hosts included.
            grantedOrigins: z.array(z.string().max(300)).max(200).optional()
        }),
    "source:list": () => z.object({ type: z.literal("source:list") }),
    "source:tracking-only": () => z.object({ type: z.literal("source:tracking-only") }),
    "source:host-origins": () =>
        z.object({
            type: z.literal("source:host-origins"),
            of: z.enum(["registered", "followed", "stored", "allowed"]).optional()
        }),
    "source:remove": () => z.object({ type: z.literal("source:remove"), id: z.string().min(1).max(100) }),
    "source:labels": () => z.object({ type: z.literal("source:labels") }),
    "source:rename": () =>
        z.object({
            type: z.literal("source:rename"),
            id: z.string().min(1).max(200),
            name: z.string().max(200).nullable()
        }),
    "source:move": () =>
        z.object({
            type: z.literal("source:move"),
            id: z.string().min(1).max(200),
            to: z.number().int().min(1).max(100000)
        }),
    // A title's sources: its main one plus every known version of the same work. Reads and changes are for
    // the extension's own pages (see sender-gate.ts).
    "title:sources": () => z.object({ type: z.literal("title:sources"), mangaId: z.string().min(1) }),
    "title:unresolved": () => z.object({ type: z.literal("title:unresolved") }),
    "title:source-prefer": () =>
        z.object({
            type: z.literal("title:source-prefer"),
            mangaId: z.string().min(1),
            sourceId: z.string().min(1).max(200).nullable()
        }),
    "title:source-remove": () =>
        z.object({
            type: z.literal("title:source-remove"),
            mangaId: z.string().min(1),
            versionId: z.string().min(1).max(2000)
        }),
    "title:source-link": () =>
        z.object({
            type: z.literal("title:source-link"),
            mangaId: z.string().min(1),
            url: z.string().trim().min(1).max(2048)
        }),
    "title:source-preview": () =>
        z.object({
            type: z.literal("title:source-preview"),
            mangaId: z.string().min(1),
            url: z.string().trim().min(1).max(2048).optional(),
            sourceId: z.string().min(1).max(200).optional(),
            sourceMangaId: z.string().min(1).max(2000).optional(),
            mangaUrl: z.string().trim().min(1).max(2048).optional()
        }),
    "title:source-change": () =>
        z.object({
            type: z.literal("title:source-change"),
            mangaId: z.string().min(1),
            sourceId: z.string().min(1).max(200),
            sourceMangaId: z.string().min(1).max(2000),
            mangaUrl: z.url(),
            allowTabFallback: z.boolean().optional()
        }),
    "title:source-undo": () =>
        z.object({
            type: z.literal("title:source-undo"),
            mangaId: z.string().min(1),
            backupId: z.number().int().nonnegative()
        }),
    "source:resolve": () =>
        z.object({
            type: z.literal("source:resolve"),
            anilistId: z.number().int().positive().optional(),
            title: z.string().trim().min(1),
            searchTitles: z.array(z.string().trim().min(1)).max(10).optional()
        }),
    "search:other-names": () =>
        z.object({ type: z.literal("search:other-names"), term: z.string().trim().min(1).max(200) }),
    "catalog:search": () => z.object({ type: z.literal("catalog:search"), term: z.string().trim().min(1).max(200) }),
    "discover:weeb": () => z.object({ type: z.literal("discover:weeb"), force: z.boolean().optional() }),
    "catalog:offer": () =>
        z.object({
            type: z.literal("catalog:offer"),
            id: z.union([
                z.number().int().positive(),
                z
                    .string()
                    .trim()
                    .regex(/^[A-Za-z0-9_-]{1,100}$/)
            ])
        }),
    "catalog:site-chapters": () =>
        z.object({
            type: z.literal("catalog:site-chapters"),
            sourceId: z.string().min(1).max(200),
            sourceMangaId: z.string().min(1).max(2000),
            url: z.string().trim().min(1).max(2048)
        }),
    "fixit:overview": () =>
        z.object({ type: z.literal("fixit:overview"), sourceIds: z.array(z.string().min(1).max(200)).max(200) }),
    "fixit:library-sites": () => z.object({ type: z.literal("fixit:library-sites") }),
    "fixit:enable-site": () => z.object({ type: z.literal("fixit:enable-site"), sourceId: z.string().min(1).max(200) }),
    "fixit:find": () =>
        z.object({ type: z.literal("fixit:find"), mangaIds: z.array(z.string().min(1)).min(1).max(25) }),
    "source:find-availability": () =>
        z.object({ type: z.literal("source:find-availability"), sourceId: z.string().min(1).max(200) }),
    "source:find-titles": () =>
        z.object({
            type: z.literal("source:find-titles"),
            sourceId: z.string().min(1).max(200),
            after: z.string().max(2000).optional()
        }),
    "source:find-cancel": () =>
        z.object({ type: z.literal("source:find-cancel"), sourceId: z.string().min(1).max(200) }),
    "source:add-found": () =>
        z.object({
            type: z.literal("source:add-found"),
            sourceId: z.string().min(1).max(200),
            picks: z
                .array(
                    z.object({
                        mangaId: z.string().min(1).max(2000),
                        sourceMangaId: z.string().min(1).max(2000),
                        url: z.string().trim().min(1).max(2048)
                    })
                )
                .min(1)
                .max(200)
        }),
    "fixit:names": () => z.object({ type: z.literal("fixit:names"), after: z.string().min(1).max(2000).optional() }),
    "suggestions:get": () => z.object({ type: z.literal("suggestions:get"), force: z.boolean().optional() }),
    "suggestions:continue": () => z.object({ type: z.literal("suggestions:continue") }),
    "suggestions:hide": () =>
        z
            .object({
                type: z.literal("suggestions:hide"),
                anilistId: z.number().int().positive().optional(),
                workId: z.string().regex(WORK_ID).optional(),
                title: z.string().max(300).optional(),
                altTitles: z.array(z.string().max(300)).max(8).optional(),
                coverUrl: z.string().optional()
            })
            .refine(r => r.anilistId !== undefined || r.workId !== undefined, "needs an AniList id or a Work id"),
    "suggestions:unhide": () =>
        z
            .object({
                type: z.literal("suggestions:unhide"),
                anilistId: z.number().int().positive().optional(),
                workId: z.string().regex(WORK_ID).optional()
            })
            .refine(r => r.anilistId !== undefined || r.workId !== undefined, "needs an AniList id or a Work id"),
    "suggestions:hidden": () => z.object({ type: z.literal("suggestions:hidden") }),
    "health:ping": () => z.object({ type: z.literal("health:ping"), reopen: z.boolean().optional() }),
    "settings:get": () => z.object({ type: z.literal("settings:get") }),
    "settings:update": () =>
        z.object({
            type: z.literal("settings:update"),
            settings: z.object({
                autoAdd: z.boolean().optional(),
                markReadOnVisit: z.boolean().optional(),
                autoFollowDetected: z.boolean().optional(),
                readingMode: z.enum(["continuous", "single"]).optional(),
                readingSpread: z.union([z.literal(1), z.literal(2)]).optional(),
                readingDirection: z.enum(["ltr", "rtl", "vertical"]).optional(),
                pageFit: z.enum(["width", "height", "contain", "original", "actual"]).optional(),
                showPageNumber: z.boolean().optional(),
                noGapContinuous: z.boolean().optional(),
                spreadGapPx: z.number().int().min(0).max(40).optional(),
                pageWidthPct: z.number().int().min(30).max(100).optional(),
                preloadPages: z.number().int().min(0).max(10).optional(),
                openChapterIn: z.enum(["reader", "browser"]).optional(),
                theme: z.enum(["dark", "light", "system"]).optional(),
                language: z.string().min(2).max(8).optional(),
                dailyGoal: z.number().int().min(0).max(50).optional(),
                blurNsfw: z.boolean().optional(),
                updateIntervalMinutes: z.number().refine(isUpdateIntervalMinutes).optional(),
                notifyNewChapters: z.boolean().optional(),
                showChangesAfterUpdate: z.boolean().optional(),
                autoBackup: z.boolean().optional(),
                searchDisabledSourceIds: z.array(z.string()).optional(),
                autoPauseDays: z.number().int().min(0).max(3650).optional(),
                anilistImportPaused: z.boolean().optional(),
                anilistImportDropped: z.boolean().optional(),
                anilistImportPlanning: z.boolean().optional(),
                discoverDiversify: z.boolean().optional(),
                discoverLayout: z.enum(["picks", "spotlight", "mixer", "shelf"]).optional(),
                startPage: z.enum(["discover", "library"]).optional(),
                showCommunity: z.boolean().optional(),
                usageAnalytics: z.boolean().optional(),
                readerContinuousScroll: z.boolean().optional(),
                readerFitWidth: z.boolean().optional(),
                readerNoGap: z.boolean().optional(),
                readerTheme: z.enum(["auto", "light", "dark"]).optional()
            })
        }),
    // Turns search on or off for these sites, whatever the stored list says about the others by then.
    "settings:search": () =>
        z.object({ type: z.literal("settings:search"), ids: z.array(z.string()).max(1000), on: z.boolean() }),
    "import:reader": () =>
        z.object({
            type: z.literal("import:reader"),
            format: z.string().min(1),
            dataB64: z.string().min(1),
            preview: z.boolean().optional(),
            raiseProgress: z.boolean().optional()
        }),
    "import:resolve": () =>
        z.object({
            type: z.literal("import:resolve")
        }),
    "site:open": () =>
        z.object({
            type: z.literal("site:open"),
            anilistId: z.number().int().positive(),
            title: z.string().max(500),
            coverUrl: z.string().url().max(2048).optional(),
            genres: z.array(z.string().max(100)).max(50).optional()
        })
}

// Sent by the development reader page (entrypoints/reader) only. A build without that page (wxt.config.ts) does not
// know these requests.
const readerPageSchemas = {
    "source:info": () => z.object({ type: z.literal("source:info"), sourceId: z.string().min(1).max(64) }),
    "reader:resolve": () => z.object({ type: z.literal("reader:resolve"), url: z.url() }),
    "reader:chapters": () =>
        z.object({
            type: z.literal("reader:chapters"),
            sourceId: z.string().min(1),
            sourceMangaId: z.string().min(1),
            mangaUrl: z.url(),
            mangaId: z.string().min(1)
        }),
    "reader:progress:get": () => z.object({ type: z.literal("reader:progress:get"), chapterId: z.string().min(1) }),
    "reader:progress": () =>
        z.object({
            type: z.literal("reader:progress"),
            mangaId: z.string().min(1),
            chapterId: z.string().min(1),
            pageIndex: z.number().int().nonnegative(),
            pageCount: z.number().int().positive(),
            completed: z.boolean()
        }),
    "chapter:download": () => z.object({ type: z.literal("chapter:download"), url: z.url() }),
    "chapter:download:get": () => z.object({ type: z.literal("chapter:download:get"), chapterId: z.string().min(1) }),
    "chapter:download:remove": () =>
        z.object({ type: z.literal("chapter:download:remove"), chapterId: z.string().min(1) }),
    "bookmark:toggle": () =>
        z.object({
            type: z.literal("bookmark:toggle"),
            mangaId: z.string().min(1),
            chapterId: z.string().min(1),
            pageIndex: z.number().int().nonnegative(),
            mangaTitle: z.string(),
            chapterTitle: z.string(),
            chapterUrl: z.url()
        }),
    "bookmark:pages": () => z.object({ type: z.literal("bookmark:pages"), chapterId: z.string().min(1) })
}

type RequestSchemas = typeof shippedSchemas & typeof readerPageSchemas
const requestSchemas = (
    import.meta.env.VITE_ARCH_TRACK === "A" ? { ...shippedSchemas, ...readerPageSchemas } : shippedSchemas
) as RequestSchemas

export type RuntimeRequest = {
    [K in keyof RequestSchemas]: z.infer<ReturnType<RequestSchemas[K]>>
}[keyof RequestSchemas]

export const RUNTIME_REQUEST_TYPES = Object.keys(requestSchemas) as RuntimeRequest["type"][]

const built = new Map<string, z.ZodType>()

function isRequestType(type: unknown): type is RuntimeRequest["type"] {
    return typeof type === "string" && Object.hasOwn(requestSchemas, type)
}

export function runtimeRequestSchemaFor(type: RuntimeRequest["type"]): z.ZodType {
    let schema = built.get(type)
    if (!schema) {
        schema = requestSchemas[type]()
        built.set(type, schema)
    }
    return schema
}

let everyRequest: z.ZodType | undefined

// The union of every request type, as the single schema used to be. Only a message whose type matches
// none gets here, so it is rejected with the same issues as before.
export function fullRuntimeRequestSchema(): z.ZodType {
    everyRequest ??= z.discriminatedUnion(
        "type",
        RUNTIME_REQUEST_TYPES.map(type => runtimeRequestSchemaFor(type)) as unknown as [
            z.ZodObject<{ type: z.ZodLiteral<string> }>,
            ...z.ZodObject<{ type: z.ZodLiteral<string> }>[]
        ]
    )
    return everyRequest
}

function schemaForMessage(message: unknown): z.ZodType {
    const type =
        typeof message === "object" && message !== null && !Array.isArray(message)
            ? (message as { type?: unknown }).type
            : undefined
    return isRequestType(type) ? runtimeRequestSchemaFor(type) : fullRuntimeRequestSchema()
}

export function parseRuntimeRequest(message: unknown): RuntimeRequest {
    return schemaForMessage(message).parse(message) as RuntimeRequest
}

export function safeParseRuntimeRequest(message: unknown): z.ZodSafeParseResult<RuntimeRequest> {
    return schemaForMessage(message).safeParse(message) as z.ZodSafeParseResult<RuntimeRequest>
}

export const INVALID_REQUEST = "INVALID_REQUEST"

export type InvalidRequestReason = "empty" | "too_short" | "too_long" | "missing" | "format" | "invalid"

export type RuntimeErrorInfo = {
    code: string
    message: string
    // Set for INVALID_REQUEST: the request field that was refused (dotted path) and why.
    field?: string
    reason?: InvalidRequestReason
    // Where a failed source request went and what it hit, for logs and debug copies only.
    detail?: string
}

export type RuntimeResponse<T = unknown> = { ok: true; data: T } | { ok: false; error: RuntimeErrorInfo }

// Request fields a person types or picks, named the way the page names them.
const TYPED_FIELD_LABELS: Record<string, string> = {
    token: "token",
    username: "username",
    gistId: "Gist ID",
    note: "note",
    categories: "tag",
    add: "tag",
    term: "search",
    query: "search",
    name: "name",
    title: "title",
    url: "link",
    mangaUrl: "link",
    dataB64: "file"
}

function invalidReason(issue: z.core.$ZodIssue): InvalidRequestReason {
    switch (issue.code) {
        case "too_small":
            if (issue.origin !== "string") return "invalid"
            return Number(issue.minimum) <= 1 ? "empty" : "too_short"
        case "too_big":
            return issue.origin === "string" ? "too_long" : "invalid"
        case "invalid_format":
            return "format"
        case "invalid_type":
            return /received undefined$/.test(issue.message) ? "missing" : "invalid"
        default:
            return "invalid"
    }
}

function wordedProblem(label: string, reason: InvalidRequestReason): string {
    switch (reason) {
        case "empty":
            return `The ${label} is empty.`
        case "too_short":
            return `The ${label} is too short.`
        case "too_long":
            return `The ${label} is too long.`
        case "missing":
            return `The ${label} is missing.`
        case "format":
            return label === "link"
                ? "That does not look like a full web address."
                : `The ${label} is not in the right form.`
        case "invalid":
            return `The ${label} was not accepted.`
    }
}

// A request a schema refused, as a page shows it: one short sentence, never the schema's own issue list.
export function describeInvalidRequest(issues: readonly z.core.$ZodIssue[]): RuntimeErrorInfo {
    const issue = issues[0]
    const path = (issue?.path ?? []).filter((key): key is string => typeof key === "string")
    const field = path.join(".")
    const reason = issue ? invalidReason(issue) : "invalid"
    const label = [...path]
        .reverse()
        .map(key => TYPED_FIELD_LABELS[key])
        .find(Boolean)
    const message = label
        ? wordedProblem(label, reason)
        : "That request was not accepted, so nothing changed. Reload the page and try again."
    return { code: INVALID_REQUEST, message, ...(field ? { field } : {}), reason }
}

// What sendRuntimeMessage throws when the background answers with a failure. The message is already worded for
// the page; code, field and reason let a page word a known failure its own way.
export class RuntimeRequestError extends Error {
    readonly code: string
    readonly field: string | undefined
    readonly reason: InvalidRequestReason | undefined
    readonly detail: string | undefined

    constructor(info: RuntimeErrorInfo) {
        super(info.message)
        this.name = "RuntimeRequestError"
        this.code = info.code
        this.field = info.field
        this.reason = info.reason
        this.detail = info.detail
    }
}

// Text written for a log rather than a person: a status code, a bracketed address, JSON, or the browser's own words
// for its database, a fetch, or a message that never arrived.
const TECHNICAL_TEXT = new RegExp(
    [
        String.raw`\[https?:\/\/`,
        String.raw`\brequest (failed|timed out)\b`,
        String.raw`\bstatus \d{3}\b`,
        String.raw`^\s*[[{]`,
        String.raw`\b(indexedDB|backing store|full disk|existing version)\b`,
        "Failed to fetch",
        "Could not establish connection",
        "Receiving end does not exist",
        "Extension context invalidated"
    ].join("|"),
    "i"
)

// An error's class name ("QuotaExceededError"). Case counts: "Terror" is a word.
const ERROR_NAME = /[A-Za-z]Error\b/

// The browser's words for a background that heard the request, or may have, and was stopped before it answered
// (Chromium, then Firefox). A request that changes something may have been carried out, so no page may say that it
// failed.
const CUT_OFF = /message (channel (is )?|port )closed|destroyed before query|listener went out of scope/i
const MAY_HAVE_GONE_THROUGH =
    "StoryHoard was interrupted before it could answer, so this may or may not have gone through. Check before you try again."

// The one way a page turns a failed request into words: a refused request's own sentence, a message the
// background wrote for people, or the page's fallback when the message was written for a log. The raw failure
// still goes to the console.
export function readableError(cause: unknown, fallback: string, whenCutOff = MAY_HAVE_GONE_THROUGH): string {
    if (cause instanceof RuntimeRequestError && cause.code === INVALID_REQUEST) return cause.message
    const raw = cause instanceof Error ? cause.message.trim() : ""
    const cutOff = CUT_OFF.test(raw)
    const answered = cause instanceof RuntimeRequestError
    if (!raw || cutOff || TECHNICAL_TEXT.test(raw) || ERROR_NAME.test(raw)) {
        console.warn("[StoryHoard] request failed:", cause, answered ? cause.detail : "")
        return cutOff && !answered ? whenCutOff : fallback
    }
    return raw
}

// For a request that only reads (a list, a search, a preview, an export): cut off or not, nothing changed.
export const readableReadError = (cause: unknown, fallback: string) => readableError(cause, fallback, fallback)

// The same after a lead-in such as "Merge failed", which a request that was cut off goes without.
export function readableFailure(leadIn: string, cause: unknown): string {
    const words = readableError(cause, "try again in a moment.")
    return words === MAY_HAVE_GONE_THROUGH ? words : `${leadIn}: ${words}`
}

// The full failure for a debug copy the user can paste to us: the message plus where the request went.
export function errorDebugText(cause: unknown): string {
    if (!(cause instanceof Error)) return String(cause)
    const detail = cause instanceof RuntimeRequestError ? cause.detail : undefined
    return detail ? `${cause.message} [${detail}]` : cause.message
}

// What the browser says when no background listener answered: the worker failed to start or died before it
// registered (Chromium and Firefox), or only another open page heard the message (Chromium).
const UNREACHABLE = /receiving end does not exist|could not establish connection|message port closed/i

// The background did not answer at all. A page that gets this must not show its empty defaults (an empty
// library, no backups, no account): nothing was read, so nothing is known to be empty.
export class BackgroundUnreachableError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "BackgroundUnreachableError"
    }
}

function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message
    const message = (error as { message?: unknown } | null)?.message
    return typeof message === "string" ? message : String(error)
}

// What the background said to a message it answered: which request it was, and whether its handler succeeded.
export type BackgroundAnswer = { type: RuntimeRequest["type"]; ok: boolean }
type ReachListener = (reached: boolean, answer?: BackgroundAnswer) => void
const reachListeners = new Set<ReachListener>()

// Told after every message whether the background answered it, and if it did, what it answered.
export function onBackgroundReach(listener: ReachListener): () => void {
    reachListeners.add(listener)
    return () => reachListeners.delete(listener)
}

function reached(answered: boolean, answer?: BackgroundAnswer): void {
    for (const listener of reachListeners) listener(answered, answer)
}

// A request sent before the page had its first answer: when that answer comes, and whether the request may be
// sent a second time although the background could already have it.
export type EarlyRequest = { firstAnswer: Promise<void>; mayRepeat: boolean }
let earlyRequest: ((request: RuntimeRequest) => EarlyRequest | undefined) | undefined

export function handleEarlyRequests(early: typeof earlyRequest): void {
    earlyRequest = early
}

// Whether nobody at all heard the request. Only Chromium has words for that: Firefox says the same ones when the
// background heard the request and died while answering it.
const NEVER_DELIVERED = /receiving end does not exist|could not establish connection/i
const neverDelivered = (error: BackgroundUnreachableError) =>
    !import.meta.env.FIREFOX && NEVER_DELIVERED.test(error.message)

// How long after the first answer an early request may still go unanswered. The background answers nothing before
// its startup gate opens, so by then it has had time for a read it did get.
const REPEAT_READ_AFTER_MS = 2_000
// How long after the click a refused request that is not a listed read may still be sent. Later it is not expected.
const RESEND_WITHIN_MS = 30_000

const pause = (ms: number) => new Promise<undefined>(resolve => setTimeout(resolve, ms))

async function sendOnce<T>(request: RuntimeRequest): Promise<RuntimeResponse<T> | BackgroundUnreachableError> {
    try {
        const response = (await browser.runtime.sendMessage(request)) as RuntimeResponse<T> | undefined
        // Firefox answers undefined when only another open page, never the background, heard the message.
        if (typeof response === "object" && response !== null && typeof response.ok === "boolean") return response
        return new BackgroundUnreachableError("The background did not answer")
    } catch (error) {
        const message = errorMessage(error)
        if (!UNREACHABLE.test(message)) throw error
        return new BackgroundUnreachableError(message)
    }
}

function answered<T>(said: RuntimeResponse<T> | BackgroundUnreachableError): RuntimeResponse<T> {
    if (!(said instanceof BackgroundUnreachableError)) return said
    reached(false)
    throw said
}

// While the browser registers the background, it refuses a message or loses it without a word. A refused one is sent
// again after the first answer. One without a word may be lost or only slow, and nothing tells the two apart: a read
// is asked again and the first answer counts, anything else keeps waiting for its own answer.
async function deliver<T>(request: RuntimeRequest): Promise<RuntimeResponse<T>> {
    const early = earlyRequest?.(request)
    const askedAt = Date.now()
    const first = sendOnce<T>(request)
    const outcome = await (early?.mayRepeat
        ? Promise.race([first, early.firstAnswer.then(() => pause(REPEAT_READ_AFTER_MS))])
        : first)

    if (!outcome) {
        const again = sendOnce<T>(request)
        const late = first.then(
            said => (said instanceof BackgroundUnreachableError ? again : said),
            () => again
        )
        return answered(await Promise.race([late, again]))
    }
    if (!(outcome instanceof BackgroundUnreachableError)) return outcome
    if (!early || !(early.mayRepeat || neverDelivered(outcome))) return answered(outcome)

    // A refusal heard only after the first answer is no sign of a missing background: the request goes out again now.
    const unanswered = earlyRequest?.(request) !== undefined
    if (unanswered) reached(false)
    if (early.mayRepeat) await early.firstAnswer
    else {
        // Both the pause and the clock count: the pause stands still while the computer sleeps, and the clock can be
        // set back.
        const inTime = await Promise.race([early.firstAnswer.then(() => true), pause(RESEND_WITHIN_MS)])
        if (!inTime || Date.now() - askedAt >= RESEND_WITHIN_MS) throw outcome
    }
    return answered(await sendOnce<T>(request))
}
export async function sendRuntimeMessage<T>(request: RuntimeRequest): Promise<T> {
    const response = await deliver<T>(request)
    reached(true, { type: request.type, ok: response.ok })

    if (!response.ok) {
        throw new RuntimeRequestError(response.error)
    }

    return response.data
}
