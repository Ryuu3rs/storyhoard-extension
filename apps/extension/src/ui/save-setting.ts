import { readableError } from "../runtime"
import type { AppSettings } from "../settings"
import { settingsStore } from "./stores/settings.svelte"
import { suggestions } from "./stores/suggestions.svelte"

// The page shows what is stored again, and this says why.
export function tellNotSaved(cause: unknown): void {
    suggestions.showToast(readableError(cause, "That change was not saved. Try again in a moment."))
}

export async function saved(saving: Promise<unknown>): Promise<boolean> {
    try {
        await saving
        return true
    } catch (cause) {
        tellNotSaved(cause)
        return false
    }
}

export const updateSetting = (patch: Partial<AppSettings>) => saved(settingsStore.update(patch))
export const switchSearch = (ids: string[], on: boolean) => saved(settingsStore.switchSearch(ids, on))
