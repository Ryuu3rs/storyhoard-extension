import type { RuntimeRequest } from "../runtime"

// The requests a page may send a second time when the first one, sent while the browser was still registering the
// background, got no answer: it may have been lost, or be only slow. A request belongs here only if being answered
// twice leaves everything the background stores as being answered once does, and calls no site or server more often.
// background/repeatable-reads.worker.test.ts checks that for each of them. A few do more than read, all safely:
// library:list brings the cached list of each title's own source up to date, handoff:pending drops a link offer
// that has expired, and the three Discover lists are fetched and cached by one run that all who ask share.
export const STORED_READS = [
    "settings:get",
    "library:list",
    "library:rows",
    "library:overview",
    "source:list",
    "source:tracking-only",
    "fixit:library-sites",
    "site-session:list",
    "handoff:pending",
    "account:status",
    "sync:status",
    "anilist:status",
    "data:backup:list",
    "analytics:summary",
    "stats:get",
    "activity:get",
    "history:list"
] as const satisfies readonly RuntimeRequest["type"][]
export const SHARED_FETCHES = [
    "suggestions:get",
    "suggestions:continue",
    "discover:weeb"
] as const satisfies readonly RuntimeRequest["type"][]

const REPEATABLE: ReadonlySet<string> = new Set([...STORED_READS, ...SHARED_FETCHES])

// A forced refresh is never repeated: each one starts a run of its own.
export const mayAskTwice = (request: RuntimeRequest): boolean =>
    REPEATABLE.has(request.type) && !("force" in request && request.force)
