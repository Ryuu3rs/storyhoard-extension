import { vi } from "vitest"
import { ALL_SITES_ORIGIN } from "../features/sources/permissions"

export type PermissionBrowser = "chromium" | "firefox"

function covers(pattern: string, origin: string): boolean {
    if (pattern === origin) return true
    if (pattern === ALL_SITES_ORIGIN) return origin.startsWith("https://")
    const wildcard = /^https:\/\/\*(\.[^/]+)\//.exec(pattern)?.[1]
    return wildcard !== undefined && `.${new URL(origin.replace("*.", "").slice(0, -1)).hostname}`.endsWith(wildcard)
}

// Host permissions as Chromium 148 and Firefox 150 were seen to handle them, prompts on:
//  Chromium: remove() takes every access the named pattern covers, held or not, the manifest's required hosts
//   included. A request for a covered site is stored without a prompt. A site under a pattern the user once allowed
//   is given back without a prompt, a required host is not. A request may follow other awaits of the same click.
//  Firefox: remove() takes only the named patterns. A request for a covered site answers true and stores nothing.
//   A request made after the click's first wait throws.
// `click` runs a handler as a user's click; `answer` is what the user says to each prompt.
export function fakePermissions(kind: PermissionBrowser, required: readonly string[] = []) {
    const held = new Set<string>(required)
    const allowedBefore = new Set<string>()
    const prompts: string[][] = []
    type Listener = (change: { origins: string[] }) => void
    const listeners = { added: new Set<Listener>(), removed: new Set<Listener>() }
    const state = { answer: true as boolean | "never", removeFails: false, clicked: false, clickIsStale: false }
    const holds = (origin: string) => [...held].some(pattern => covers(pattern, origin))
    const tell = (which: "added" | "removed", origins: string[]) => {
        for (const listener of [...listeners[which]]) listener({ origins })
    }
    const event = (which: "added" | "removed") => ({
        addListener: (listener: Listener) => void listeners[which].add(listener),
        removeListener: (listener: Listener) => void listeners[which].delete(listener)
    })
    const allowed = (origin: string) =>
        holds(origin) ||
        (kind === "chromium" &&
            !required.includes(origin) &&
            [...allowedBefore].some(pattern => covers(pattern, origin)))

    const api = {
        getAll: vi.fn(async () => ({ origins: [...held], permissions: [] as string[] })),
        contains: vi.fn(async ({ origins = [] }: { origins?: string[] }) => origins.every(holds)),
        request: vi.fn(async ({ origins = [] }: { origins?: string[] }) => {
            if (!state.clicked || state.clickIsStale) {
                throw new Error(
                    kind === "firefox"
                        ? "permissions.request may only be called from a user input handler"
                        : "This function must be called during a user gesture"
                )
            }
            const asked = origins.filter(origin => !allowed(origin))
            if (asked.length > 0) {
                prompts.push(asked)
                if (state.answer === "never") return new Promise<boolean>(() => undefined)
                if (!state.answer) return false
            } else if (kind === "firefox") return true
            const added = origins.filter(origin => !held.has(origin))
            for (const origin of origins) {
                held.add(origin)
                allowedBefore.add(origin)
            }
            tell("added", added)
            return true
        }),
        remove: vi.fn(async ({ origins = [] }: { origins?: string[] }) => {
            if (state.removeFails) throw new Error("the browser refused")
            const removed = [...held].filter(pattern =>
                origins.some(origin => (kind === "firefox" ? origin === pattern : covers(origin, pattern)))
            )
            for (const pattern of removed) held.delete(pattern)
            tell("removed", removed)
            return true
        }),
        onAdded: event("added"),
        onRemoved: event("removed")
    }

    return {
        api,
        held,
        prompts,
        state,
        // Access the user gave earlier, each through a prompt of its own.
        allow(...origins: string[]) {
            for (const origin of origins) {
                held.add(origin)
                allowedBefore.add(origin)
            }
        },
        // Access taken away or given in the browser's own settings. Changing nothing still sends both events.
        change(act: (held: Set<string>) => void) {
            const before = [...held]
            act(held)
            const added = [...held].filter(origin => !before.includes(origin))
            const removed = before.filter(origin => !held.has(origin))
            const same = added.length === 0 && removed.length === 0
            if (same || added.length > 0) tell("added", added)
            if (same || removed.length > 0) tell("removed", removed)
        },
        // Chromium still counts the click after its first wait, Firefox does not.
        async click(act: () => void, settle: () => Promise<void>) {
            state.clicked = true
            act()
            if (kind === "firefox") state.clicked = false
            await settle()
            state.clicked = false
        }
    }
}
