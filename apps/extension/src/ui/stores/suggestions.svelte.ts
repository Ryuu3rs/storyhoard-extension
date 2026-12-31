import { readableFailure, sendRuntimeMessage } from "../../runtime"
import type { Suggestion } from "../../features/discover/suggestions"
import { catalogKey, type CatalogTitle } from "../../features/discover/catalog-search"
import { planToReadRequest } from "../../features/discover/weeb-discover"
import { uniqueBy } from "../unique"

// A toast stays for this long per letter when that is more than its usual time.
const READ_MS = 60

const RELEARN_MS = 4000

// The longest other name a message may carry.
const MAX_NAME = 300

type ToastAction = { label: string; run: () => void }

// Discover's recommendations and the Library's "Next in your series", shared because a quick-add or a
// hide from either one changes what both show.
class SuggestionsStore {
    // Content-based (AniList co-recommendations + local genre/author overlap) computed in the background
    // handler; community "readers also read" picks arrive folded into the same list with a `community`
    // marker. Empty/unreachable AniList degrades to an empty state, never an error.
    list = $state<Suggestion[]>([])
    loading = $state(false)
    failed = $state(false)
    // Whether the picks were asked for and that ended, with or without an answer.
    asked = $state(false)
    // Goes up when an Undo has to bring back a title that the lists were loaded without.
    undone = $state(0)
    #loads = 0
    // "Continue the series": sequels of read titles the user doesn't own.
    nextInSeries = $state<Suggestion[]>([])
    // Transient confirmation after a quick-add. An optional action renders as a button in the toast,
    // used for "Undo" after hiding a suggestion.
    toast = $state("")
    toastAction = $state<ToastAction | null>(null)
    #toastTimer: ReturnType<typeof setTimeout> | undefined
    // anilist ids the user quick-added this session; filtered out of every suggestions fetch so a stale
    // cache can't re-surface a title they've already logged.
    readonly quickAddedIds = new Set<number>()
    // Titles answered on a card this session, by catalog key.
    answered = $state.raw<ReadonlySet<string>>(new Set())

    readonly visibleNextInSeries = $derived(
        this.nextInSeries.filter(s => !this.quickAddedIds.has(s.anilistId) && !this.answered.has(`al:${s.anilistId}`))
    )

    showToast(message: string, action: ToastAction | null = null): void {
        this.toast = message
        this.toastAction = action
        clearTimeout(this.#toastTimer)
        this.#toastTimer = setTimeout(
            () => {
                this.toast = ""
                this.toastAction = null
            },
            Math.max(action ? 6000 : 2800, message.length * READ_MS)
        )
    }

    async load(force: boolean): Promise<void> {
        this.#loads += 1
        this.loading = true
        try {
            this.list = await this.#fetch(force)
            this.failed = false
        } catch {
            // A failed refresh (AniList unreachable / rate-limited) must NOT blank the page - keep whatever
            // we already have. A manual Refresh gets a toast so the user knows it didn't take.
            this.failed = true
            if (force) {
                // What was worked out after the last answer is stored, but the page does not have it yet.
                const stored = await this.#fetch(false).catch(() => [])
                if (stored.length > 0) this.list = stored
                this.showToast("Couldn't refresh right now.")
            }
        } finally {
            this.loading = false
            this.asked = true
        }
    }

    async #fetch(force: boolean): Promise<Suggestion[]> {
        const fetched = await sendRuntimeMessage<Suggestion[]>({
            type: "suggestions:get",
            ...(force ? { force: true } : {})
        })
        // Keep just-added titles out even if the (stale-while-revalidate) cache still carries them.
        return uniqueBy(fetched, s => s.anilistId).filter(s => !this.quickAddedIds.has(s.anilistId))
    }

    async loadNextInSeries(): Promise<void> {
        try {
            this.nextInSeries = uniqueBy(
                await sendRuntimeMessage<Suggestion[]>({ type: "suggestions:continue" }),
                s => s.anilistId
            )
        } catch {
            // A failed load just means no rail this visit - never blocks the rest of Discover.
        }
    }

    // A title added on its own page. The library has it now, which takes it off the page.
    noteAdded(anilistId: number): void {
        this.quickAddedIds.add(anilistId)
    }

    // Adds a title as already read or plan to read, without needing a site. Only the answered title leaves the page:
    // the rest keeps its place, and the answer counts in the picks of the next visit.
    async quickAdd(title: CatalogTitle, mode: "read" | "planning"): Promise<boolean> {
        const request = planToReadRequest(title, mode)
        if (!request) {
            this.showToast(`Couldn't add “${title.title}”: open it and add it from a site instead`)
            return false
        }
        try {
            const res = await sendRuntimeMessage<{ added: boolean }>(request)
            const label = mode === "read" ? "already read" : "plan-to-read"
            this.showToast(
                res.added ? `Added “${title.title}” to ${label}` : `“${title.title}” is already in your library`
            )
            this.#answered(title)
            return true
        } catch (cause) {
            this.showToast(readableFailure("Add failed", cause))
            return false
        }
    }

    // "Not interested": Discover never shows the title again, with an Undo for a wrong click.
    async hide(title: CatalogTitle): Promise<boolean> {
        const ids = {
            ...(title.anilistId !== null ? { anilistId: title.anilistId } : {}),
            ...(title.workId !== null ? { workId: title.workId } : {})
        }
        try {
            await sendRuntimeMessage<{ hidden: number }>({
                type: "suggestions:hide",
                ...ids,
                title: title.title,
                altTitles: title.altTitles.filter(name => name.length <= MAX_NAME).slice(0, 8),
                ...(title.cover ? { coverUrl: title.cover } : {})
            })
            this.#answered(title)
            const loads = this.#loads
            this.showToast(`Hidden “${title.title}”`, {
                label: "Undo",
                run: () => {
                    void sendRuntimeMessage({ type: "suggestions:unhide", ...ids })
                        .then(() => {
                            this.forget(ids)
                            if (this.#loads === loads) return
                            this.undone += 1
                            void this.load(false)
                        })
                        .catch((cause: unknown) => this.showToast(readableFailure("Couldn't undo", cause)))
                }
            })
            return true
        } catch (cause) {
            this.showToast(readableFailure("Couldn't hide", cause))
            return false
        }
    }

    // A title put back from the Library's "Not interested" list.
    forget(id: { anilistId?: number | undefined; workId?: string | undefined }): void {
        if (id.anilistId !== undefined) this.quickAddedIds.delete(id.anilistId)
        this.answered = new Set(
            [...this.answered].filter(key => key !== `al:${id.anilistId}` && key !== `w:${id.workId}`)
        )
        this.#relearn()
    }

    #answered(title: CatalogTitle): void {
        this.answered = new Set([
            ...this.answered,
            catalogKey(title),
            ...(title.anilistId !== null ? [`al:${title.anilistId}`] : [])
        ])
        if (title.anilistId !== null) this.quickAddedIds.add(title.anilistId)
        this.#relearn()
    }

    // Has the background work the picks out again once the reader is done answering. The page is left as it is.
    #relearnTimer: ReturnType<typeof setTimeout> | undefined
    #relearn(): void {
        clearTimeout(this.#relearnTimer)
        this.#relearnTimer = setTimeout(() => {
            void sendRuntimeMessage({ type: "suggestions:get", force: true }).catch(() => {})
        }, RELEARN_MS)
    }
}

export const suggestions = new SuggestionsStore()
