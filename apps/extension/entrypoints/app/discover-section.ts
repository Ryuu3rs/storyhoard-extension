import type DiscoverSectionComponent from "./sections/DiscoverSection.svelte"

let loaded: typeof DiscoverSectionComponent | null = null

// Discover is the default start page, so main.ts loads it before the app mounts when it opens first: the
// first paint then already holds it instead of an empty page while the chunk arrives.
export async function loadDiscoverSection(): Promise<typeof DiscoverSectionComponent> {
    loaded ??= (await import("./sections/DiscoverSection.svelte")).default
    return loaded
}

export function loadedDiscoverSection(): typeof DiscoverSectionComponent | null {
    return loaded
}
