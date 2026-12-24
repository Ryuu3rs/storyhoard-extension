import { handleEarlyRequests, onBackgroundReach, RuntimeRequestError, sendRuntimeMessage } from "../../runtime"
import { mayAskTwice } from "../repeatable-reads"

export const BACKGROUND_DOWN_NOTICE =
    "StoryHoard did not start properly. Your library is safe - do not remove the extension. Close and reopen the browser. If this keeps happening, report it."

export const LIBRARY_UNREADABLE_NOTICE =
    "StoryHoard could not open your library. Your library is safe - do not remove the extension. Close and reopen the browser. If this keeps happening, report it."

// Worker startup opens its source gate after at most 5 s, so a page that has heard nothing by then is not
// waiting on a slow start.
export const BACKGROUND_PROBE_TIMEOUT_MS = 15_000

// How long a click on "Try again" waits for the library to open before the page loads again regardless.
const REOPEN_TIMEOUT_MS = 5_000

// After a missed message on a page that had answers, or a probe that found the library unreadable, how long
// until the store asks again by itself, doubling up to the last value while the background stays away.
const RECHECK_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000]
const recheckDelay = (asked: number, waits = RECHECK_MS) => waits[Math.min(asked, waits.length - 1)]

// A page can load a moment before the background is registered, as a tab restored at browser start does, and its
// first messages are then refused or lost without a word. Until the first answer it asks again at these growing
// gaps, whether or not the last probe is still open. The notice shows when a probe after the quick ones is refused.
const QUICK_RECHECK_MS = [300, 700]
const FIRST_RECHECK_MS = [...QUICK_RECHECK_MS, ...RECHECK_MS]

// Reads that answer only once the library database opened, so one that succeeds proves the library readable.
const LIBRARY_READS: ReadonlySet<string> = new Set(["library:list", "library:overview", "library:rows", "library:get"])

// Whether the background answers this page. While it does not, a page shows one notice: a library that could
// not be read must never look like an empty library, or a user may remove the extension and with it the data
// that was there all along.
class BackgroundStatusStore {
    // Some message on this page was answered. Before that, the page holds only its empty defaults.
    #answered = false
    // Messages answered so far, so a probe that ran out of time can tell a slow background from a gone one.
    #answers = 0
    // A library read on this page succeeded, so what the page shows is the user's library, not empty defaults.
    #libraryRead = $state(false)
    // The browser said nobody is listening before any answer came, and still did after the quick tries. The first
    // answer clears it: no read failed meanwhile, they all wait for it, so the page then loads the user's data.
    #unreachable = $state(false)
    // The startup probe had no answer in time. Any later answer clears it.
    #silent = $state(false)
    // A message missed after the page had answers, as when the worker restarts. The next answer clears it.
    #missed = $state(false)
    // The background answered, but its library database did not open. A later probe or library read that
    // succeeds clears it.
    #unreadable = $state(false)
    // Probes started, and the newest one whose result is known. A result older than what is known is dropped,
    // so a slow failing probe never lands over a newer success.
    #probes = 0
    #known = 0
    #recheck: ReturnType<typeof setTimeout> | undefined
    #rechecks = 0
    // The probe of repeated reads. It also serves those that come up to a second after its answer.
    #sharedCheck: Promise<void> | undefined

    readonly down = $derived(this.#unreachable || this.#silent || this.#missed || this.#unreadable)
    // The page's content is replaced by the notice. A miss after answers, or a library that stopped opening
    // after the page read it, leaves it mounted under the notice, so open drawers and half-typed forms survive
    // a worker restart.
    readonly blocking = $derived(this.#unreachable || this.#silent || (this.#unreadable && !this.#libraryRead))
    readonly notice = $derived(
        this.#unreadable && !(this.#unreachable || this.#silent || this.#missed)
            ? LIBRARY_UNREADABLE_NOTICE
            : BACKGROUND_DOWN_NOTICE
    )

    constructor() {
        let arrived = () => {}
        const firstAnswer = new Promise<void>(resolve => (arrived = resolve))
        handleEarlyRequests(request =>
            this.#answered || request.type === "health:ping"
                ? undefined
                : { firstAnswer, mayRepeat: mayAskTwice(request) }
        )
        onBackgroundReach((answered, answer) => {
            if (answered) {
                this.#answered = true
                this.#unreachable = false
                arrived()
                this.#answers += 1
                this.#silent = false
                this.#missed = false
                if (answer?.ok && LIBRARY_READS.has(answer.type)) {
                    this.#libraryRead = true
                    this.#unreadable = false
                    this.#known = this.#probes
                }
                if (!this.#unreadable) this.#stopRechecks()
            } else if (this.#answered) {
                this.#missed = true
                this.#scheduleRecheck()
            } else {
                if (this.#rechecks > QUICK_RECHECK_MS.length) this.#unreachable = true
                this.#scheduleRecheck()
            }
        })
    }

    #stopRechecks(): void {
        this.#rechecks = 0
        clearTimeout(this.#recheck)
        this.#recheck = undefined
    }

    #scheduleRecheck(): void {
        if (this.#recheck !== undefined) return
        const wait = recheckDelay(this.#rechecks, this.#answered ? RECHECK_MS : FIRST_RECHECK_MS)
        this.#rechecks += 1
        this.#recheck = setTimeout(() => {
            this.#recheck = undefined
            if (!this.#answered) this.#scheduleRecheck()
            void this.check()
        }, wait)
    }

    // Runs reads that failed again, each by itself, until it answers true. A try waits for a probe to find the
    // library readable, so while the background stays down it is sent probes, further and further apart, and no
    // reads. A read that still fails with the background up is given up after a few tries.
    async repeat(reads: readonly (() => Promise<boolean>)[]): Promise<void> {
        await Promise.all(reads.map(read => this.#repeatOne(read)))
    }

    // Starts repeating the read, unless it is already being repeated.
    repeating(read: () => Promise<boolean>): () => Promise<void> {
        let run: Promise<void> | undefined
        return () => (run ??= this.#repeatOne(read).finally(() => (run = undefined)))
    }

    async #repeatOne(read: () => Promise<boolean>): Promise<void> {
        let tries = 0
        for (let waits = 0; tries < RECHECK_MS.length; waits += 1) {
            await new Promise(resolve => setTimeout(resolve, recheckDelay(waits)))
            await (this.#sharedCheck ??= this.check().finally(() =>
                setTimeout(() => (this.#sharedCheck = undefined), 1_000)
            ))
            if (this.down) continue
            tries += 1
            if (await read().catch(() => false)) return
        }
    }

    // The reader's click on "Try again". A background whose library did not open keeps that failure while it runs,
    // so it is asked to open the library anew first. The checks this store makes by itself never ask for that.
    async tryAgain(): Promise<void> {
        if (this.#unreadable) {
            await Promise.race([
                sendRuntimeMessage({ type: "health:ping", reopen: true }).catch(() => undefined),
                new Promise(resolve => setTimeout(resolve, REOPEN_TIMEOUT_MS))
            ])
        }
        location.reload()
    }

    // One small request that opens the library database. Resolves once it is answered, refused, or out of time.
    async check(timeoutMs = BACKGROUND_PROBE_TIMEOUT_MS): Promise<void> {
        if (!this.#answered) this.#scheduleRecheck()
        const probe = ++this.#probes
        const answersBefore = this.#answers
        let timer: ReturnType<typeof setTimeout> | undefined
        let settled = false
        const result = (unreadable: boolean) => {
            if (probe <= this.#known) return
            this.#known = probe
            this.#unreadable = unreadable
            if (unreadable) this.#scheduleRecheck()
            else this.#stopRechecks()
        }
        const asked = sendRuntimeMessage({ type: "health:ping" }).then(
            () => {
                settled = true
                result(false)
            },
            (error: unknown) => {
                settled = true
                if (error instanceof RuntimeRequestError) result(true)
            }
        )
        const timeout = new Promise<void>(resolve => {
            timer = setTimeout(() => {
                // Out of time while a newer probe is on its way, or while other messages were answered: the
                // background is there and busy, not gone, so it is asked again without a notice.
                // A page without a first answer is down after this long, however many probes are on their way.
                if (!settled && !this.#answered) this.#silent = true
                else if (!settled && probe === this.#probes) {
                    if (this.#answers === answersBefore) this.#missed = true
                    this.#scheduleRecheck()
                }
                resolve()
            }, timeoutMs)
        })
        await Promise.race([asked, timeout])
        clearTimeout(timer)
    }
}

export const backgroundStatus = new BackgroundStatusStore()
