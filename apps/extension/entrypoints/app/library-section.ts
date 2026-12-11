import type LibrarySectionComponent from "./sections/LibrarySection.svelte"

let loaded: typeof LibrarySectionComponent | null = null

// When the Library is the start page, main.ts loads it before the app mounts, so the first paint already
// holds it instead of an empty page while the chunk arrives.
export async function loadLibrarySection(): Promise<typeof LibrarySectionComponent> {
    loaded ??= (await import("./sections/LibrarySection.svelte")).default
    return loaded
}

export function loadedLibrarySection(): typeof LibrarySectionComponent | null {
    return loaded
}
