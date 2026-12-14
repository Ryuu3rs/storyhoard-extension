// The Library page's state that other parts of the app page reach into: the tag and source filters a title
// or the Sources page sends the user to, and the selection that a title click, the palette and Surprise Me
// respect. The rest of the Library page's state stays inside the page.

import { isFilterTab, type FilterTab } from "../../features/library/library-controls"

const BULK_REMOVE_ARM_MS = 5000
export const FILTER_TAB_KEY = "libraryFilterTab"

class LibraryPageStore {
    categoryFilter = $state("")
    sourceFilter = $state("")
    #landing = $state(false)
    selectMode = $state(false)
    selectedIds = $state<Set<string>>(new Set())
    bulkMessage = $state("")
    // Remove is irreversible and acts on a whole selection, so it takes two clicks: the first arms it
    // against the exact id set on screen, the second runs it only if that set is unchanged. Arming lapses
    // on a timer, on Cancel, and whenever the selection changes.
    bulkRemoveArmed = $state(false)
    #armedKey = ""
    #armTimer: ReturnType<typeof setTimeout> | undefined
    // The Filter sheet's last tab, kept on this device.
    filterTab = $state<FilterTab>("status")
    #filterTabPicked = false

    // Sends the Library to every title with this tag or on this source. The page's own tab, search and filters
    // could hide them, so it drops those when it sees the landing.
    showOnly(filter: { tag: string } | { source: string }): void {
        this.categoryFilter = "tag" in filter ? filter.tag : ""
        this.sourceFilter = "source" in filter ? filter.source : ""
        this.#landing = true
    }

    takeLanding(): boolean {
        if (!this.#landing) return false
        this.#landing = false
        return true
    }

    async loadFilterTab(): Promise<void> {
        const stored = await browser.storage.local.get(FILTER_TAB_KEY).catch(() => undefined)
        const tab = stored?.[FILTER_TAB_KEY]
        if (!this.#filterTabPicked && isFilterTab(tab)) this.filterTab = tab
    }

    pickFilterTab(tab: FilterTab): void {
        this.#filterTabPicked = true
        this.filterTab = tab
        void browser.storage.local.set({ [FILTER_TAB_KEY]: tab }).catch(() => undefined)
    }

    toggleSelect = (id: string): void => {
        const next = new Set(this.selectedIds)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        this.selectedIds = next
        this.disarmBulkRemove()
    }

    clearSelection = (): void => {
        this.selectedIds = new Set()
        this.selectMode = false
        this.bulkMessage = ""
        this.disarmBulkRemove()
    }

    disarmBulkRemove = (): void => {
        this.bulkRemoveArmed = false
        this.#armedKey = ""
        if (this.#armTimer) clearTimeout(this.#armTimer)
        this.#armTimer = undefined
    }

    armBulkRemove(key: string): void {
        this.bulkRemoveArmed = true
        this.#armedKey = key
        if (this.#armTimer) clearTimeout(this.#armTimer)
        this.#armTimer = setTimeout(this.disarmBulkRemove, BULK_REMOVE_ARM_MS)
    }

    isArmedFor(key: string): boolean {
        return this.bulkRemoveArmed && key === this.#armedKey
    }
}

export const libraryPage = new LibraryPageStore()
