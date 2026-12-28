import { readableFailure, sendRuntimeMessage } from "../../runtime"
import type { Suggestion } from "../../features/discover/suggestions"
import { uniqueBy } from "../unique"

// The cached handler hands back up to ~60 items at once; rendering every card (and firing every cover
// fetch) up front makes the tab feel slow. Discover grows a visible slice instead, one page at a time.
export const SUGGESTIONS_PAGE = 12

// A toast stays for this long per letter when that is more than its usual time.
const READ_MS = 60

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
    shown = $state(SUGGESTIONS_PAGE)
    // "Continue the series": sequels of read titles the user doesn't own.
    nextInSeries = $state<Suggestion[]>([])
    // anilistId of the suggestion whose "More" menu is open (null = none).
    menuFor = $state<number | null>(null)
    // Transient confirmation after a quick-add. An optional action renders as a button in the toast,
    // used for "Undo" after hiding a suggestion.
    toast = $state("")
    toastAction = $state<ToastAction | null>(null)
    #toastTimer: ReturnType<typeof setTimeout> | undefined
    // anilist ids the user quick-added this session; filtered out of every suggestions fetch so a stale
    // cache can't re-surface a title they've already logged.
    readonly quickAddedIds = new Set<number>()

    readonly visibleNextInSeries = $derived(this.nextInSeries.filter(s => !this.quickAddedIds.has(s.anilistId)))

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
        this.loading = true
        this.failed = false
        this.shown = SUGGESTIONS_PAGE
        try {
            const fetched = await sendRuntimeMessage<Suggestion[]>({
                type: "suggestions:get",
                ...(force ? { force: true } : {})
            })
            // Keep just-added titles out even if the (stale-while-revalidate) cache still carries them.
            this.list = uniqueBy(fetched, s => s.anilistId).filter(s => !this.quickAddedIds.has(s.anilistId))
            this.failed = false
        } catch {
            // A failed refresh (AniList unreachable / rate-limited) must NOT blank the page - keep whatever
            // we already have. A manual Refresh gets a toast so the user knows it didn't take.
            this.failed = true
            if (force && this.list.length > 0) this.showToast("Couldn't refresh right now - showing your last picks")
        } finally {
            this.loading = false
        }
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

    // A title the user just logged leaves every list for the rest of the session.
    noteAdded(anilistId: number): void {
        this.quickAddedIds.add(anilistId)
        this.list = this.list.filter(s => s.anilistId !== anilistId)
    }

    // Quick-add a suggestion as already-read/completed or plan-to-read, without needing a source, then
    // refresh so the recommendation engine reweights against the updated taste profile.
    async quickAdd(s: Suggestion, mode: "read" | "planning"): Promise<void> {
        this.menuFor = null
        try {
            const res = await sendRuntimeMessage<{ added: boolean }>({
                type: "library:quick-add",
                anilistId: s.anilistId,
                title: s.title,
                ...(s.coverUrl ? { coverUrl: s.coverUrl } : {}),
                // s.genres is a Svelte $state proxy array; spread to a plain array so
                // runtime.sendMessage can structured-clone it ("Proxy could not be cloned").
                ...(s.genres ? { genres: [...s.genres] } : {}),
                mode
            })
            const label = mode === "read" ? "already read" : "plan-to-read"
            this.showToast(res.added ? `Added “${s.title}” to ${label}` : `“${s.title}” is already in your library`)
            this.noteAdded(s.anilistId)
            void this.load(true)
        } catch (cause) {
            this.showToast(readableFailure("Add failed", cause))
        }
    }

    // "Not interested": hide a suggestion so the engine never surfaces it again, with an Undo, since a
    // mis-click shouldn't cost the pick permanently. Undo re-shows it on the next refresh.
    async hide(s: Suggestion): Promise<void> {
        this.menuFor = null
        this.list = this.list.filter(x => x.anilistId !== s.anilistId)
        try {
            await sendRuntimeMessage<{ hidden: number }>({ type: "suggestions:hide", anilistId: s.anilistId })
            this.showToast(`Hidden “${s.title}”`, {
                label: "Undo",
                run: () => {
                    void sendRuntimeMessage({ type: "suggestions:unhide", anilistId: s.anilistId })
                        .then(() => this.load(false))
                        .catch(() => {})
                }
            })
        } catch (cause) {
            this.showToast(readableFailure("Couldn't hide", cause))
        }
    }
}

export const suggestions = new SuggestionsStore()
