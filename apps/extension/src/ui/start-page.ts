import { getSettings } from "../settings"

export type StartSection = "Discover" | "Library"

let primed: StartSection = "Discover"

// Read once before the app mounts, so it opens on the chosen page without painting or loading Discover
// first, and a click made while the library loads is never undone. The toolbar popup asks for the library in the
// page's address, which stays there: a page that is loaded again shows the library again.
export async function primeStartSection(search = ""): Promise<StartSection> {
    if (new URLSearchParams(search).get("section") === "library") return (primed = "Library")
    try {
        primed = (await getSettings()).startPage === "library" ? "Library" : "Discover"
    } catch {
        primed = "Discover"
    }
    return primed
}

export function primedStartSection(): StartSection {
    return primed
}
