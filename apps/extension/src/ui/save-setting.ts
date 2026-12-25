import { readableError } from "../runtime"
import type { AppSettings } from "../settings"
import { settingsStore } from "./stores/settings.svelte"
import { suggestions } from "./stores/suggestions.svelte"

// Whether it was saved. The control goes back by itself when it was not, and this says why.
async function saved(saving: Promise<AppSettings>): Promise<boolean> {
    try {
        await saving
        return true
    } catch (cause) {
        suggestions.showToast(readableError(cause, "That change was not saved. Try again in a moment."))
        return false
    }
}

export const updateSetting = (patch: Partial<AppSettings>) => saved(settingsStore.update(patch))
export const switchSearch = (ids: string[], on: boolean) => saved(settingsStore.switchSearch(ids, on))
