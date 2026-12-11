import { describe, expect, it } from "vitest"
import { runtimeRequestSchema, type RuntimeRequest } from "../runtime"
import { handlerGroups } from "./dispatch"
import { assertSenderMayRequest } from "./sender-gate"

// The gate's whole decision for every message type, from a web page and from the weeb.ltd bridge. Moving
// handler or feature files must leave this exactly as it is (ECO_EXTENSION_ARCHITECTURE.md section 8).
const BASE = "chrome-extension://ext/"
const senders = {
    webPage: { url: "https://reader.example/series/x/chapter-2", tab: { id: 9 } },
    weebBridge: { url: "https://weeb.ltd/welcome", tab: { id: 4 } }
}

const probes: Record<string, Record<string, unknown>[]> = {
    "settings:update": [{ settings: { readerTheme: "dark" } }, { settings: { usageAnalytics: false } }],
    "analytics:record": [{ event: "panel_action" }, { event: "install" }]
}

function allowedFrom(sender: (typeof senders)[keyof typeof senders]): string[] {
    const allowed: string[] = []
    for (const type of runtimeRequestSchema.options.map(option => option.shape.type.value)) {
        for (const payload of probes[type] ?? [{}]) {
            const request = { type, ...payload } as unknown as RuntimeRequest
            try {
                assertSenderMayRequest(request, sender, BASE)
                allowed.push(Object.keys(payload).length ? `${type} ${JSON.stringify(payload)}` : type)
            } catch {
                // refused
            }
        }
    }
    return allowed.sort()
}

describe("sender gate allowlist", () => {
    it("allows a web page exactly this set", () => {
        expect(allowedFrom(senders.webPage)).toMatchInlineSnapshot(`
          [
            "analytics:record {"event":"panel_action"}",
            "chapter:siblings",
            "chapter:track",
            "library:get",
            "library:reading-prefs",
            "panel:resolve-mode",
            "settings:update {"settings":{"readerTheme":"dark"}}",
            "work:best-for-url",
            "work:chapter-list",
            "work:record-chapter-list",
            "work:track-detected",
          ]
        `)
    })

    it("allows the weeb.ltd bridge exactly this set", () => {
        expect(allowedFrom(senders.weebBridge)).toMatchInlineSnapshot(`
          [
            "account:status",
            "analytics:record {"event":"panel_action"}",
            "chapter:siblings",
            "chapter:track",
            "handoff:code",
            "handoff:hello",
            "library:get",
            "library:reading-prefs",
            "panel:resolve-mode",
            "settings:update {"settings":{"readerTheme":"dark"}}",
            "site:open",
            "work:best-for-url",
            "work:chapter-list",
            "work:record-chapter-list",
            "work:track-detected",
          ]
        `)
    })

    it("routes every type a content script may send to the same handler group", () => {
        const types = new Set(
            [...allowedFrom(senders.webPage), ...allowedFrom(senders.weebBridge)].map(entry => entry.split(" ")[0]!)
        )
        const owners = Object.entries(handlerGroups).flatMap(([group, map]) =>
            Object.keys(map)
                .filter(type => types.has(type))
                .map(type => `${type} -> ${group}`)
        )
        expect(owners.sort()).toMatchInlineSnapshot(`
          [
            "account:status -> accountHandlers",
            "analytics:record -> downloadsBookmarksAnalyticsHandlers",
            "chapter:siblings -> readerHandlers",
            "chapter:track -> readerHandlers",
            "handoff:code -> handoffHandlers",
            "handoff:hello -> handoffHandlers",
            "library:get -> libraryHandlers",
            "library:reading-prefs -> libraryHandlers",
            "panel:resolve-mode -> readerHandlers",
            "settings:update -> dataSyncSettingsHandlers",
            "site:open -> importHandlers",
            "work:best-for-url -> readerHandlers",
            "work:chapter-list -> readerHandlers",
            "work:record-chapter-list -> readerHandlers",
            "work:track-detected -> readerHandlers",
          ]
        `)
    })
})
