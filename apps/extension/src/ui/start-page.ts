import { getSettings } from "../settings"

export type StartSection = "Discover" | "Library" | "Sources"

let primed: StartSection = "Discover"

// Read once before the app mounts, so it opens on the chosen page without painting or loading Discover
// first, and a click made while the library loads is never undone. The toolbar popup asks for a page in the address,
// which stays there: a page that is loaded again shows the same again.
export async function primeStartSection(search = ""): Promise<StartSection> {
    const asked = new URLSearchParams(search).get("section")
    if (asked === "library") return (primed = "Library")
    if (asked === "sources") return (primed = "Sources")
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
