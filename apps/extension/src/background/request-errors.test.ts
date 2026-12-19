import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { z } from "zod"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { RUNTIME_REQUEST_TYPES, runtimeRequestSchemaFor, safeParseRuntimeRequest } from "../runtime"
import type { RuntimeResponse } from "../runtime"

vi.stubEnv("VITE_ANALYTICS_API_URL", "")

const BASE = "chrome-extension://ext/"
type Listener = (message: unknown, sender: unknown) => Promise<RuntimeResponse>
let listener: Listener | undefined

// Only storage and the message listener are real. Every other browser API accepts any call and answers with
// nothing, which is enough for the real worker entry point to start.
const inert: unknown = new Proxy(function () {}, {
    get: (_target, key) => (key === "then" ? undefined : inert),
    apply: () => Promise.resolve(undefined)
})
const runtime = new Proxy(
    {},
    {
        get: (_target, key) => {
            if (key === "getURL") return (path: string) => `${BASE}${path.replace(/^\//, "")}`
            if (key === "onMessage") return { addListener: (fn: Listener) => (listener = fn) }
            return inert
        }
    }
)
vi.stubGlobal(
    "browser",
    new Proxy(
        {},
        {
            get: (_target, key) =>
                key === "storage"
                    ? { local: fakeBrowser.storage.local, onChanged: inert }
                    : key === "runtime"
                      ? runtime
                      : inert
        }
    )
)
vi.stubGlobal("defineBackground", (main: () => void) => main)
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))

const appPage = { url: `${BASE}app.html`, tab: { id: 1, url: `${BASE}app.html` } }

beforeAll(async () => {
    vi.spyOn(console, "debug").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { default: main } = (await import("../../entrypoints/background")) as unknown as { default: () => void }
    main()
})

async function send(message: unknown): Promise<RuntimeResponse> {
    if (!listener) throw new Error("the worker did not register its message listener")
    return listener(message, appPage)
}

function expectReadable(response: RuntimeResponse, label: string) {
    expect(response.ok, label).toBe(false)
    if (response.ok) return
    const { code, message } = response.error
    expect(code, label).toBe("INVALID_REQUEST")
    expect(message, label).not.toMatch(/[[{]|"code"|"path"|"message"/)
    expect(message, label).not.toMatch(
        /too_small|too_big|invalid_type|invalid_format|invalid_union|invalid_value|unrecognized_keys|expected/i
    )
    expect(message, label).not.toMatch(/[--]/)
    expect(message.length, label).toBeLessThan(120)
    expect(message, label).toMatch(/\.$/)
}

// A value of the wrong kind for every field a request type declares, so each type's own schema refuses it.
function wrongFields(type: string): Record<string, unknown> | undefined {
    const schema = runtimeRequestSchemaFor(type as (typeof RUNTIME_REQUEST_TYPES)[number])
    if (!(schema instanceof z.ZodObject)) return undefined
    const keys = Object.keys(schema.shape).filter(key => key !== "type")
    if (keys.length === 0) return undefined
    return Object.fromEntries(keys.map(key => [key, { not: "a value" }]))
}

describe("a request the schema refuses, through the background's message listener", { timeout: 60_000 }, () => {
    it("comes back as a short sentence for a link token cut short, not the schema's issue list", async () => {
        const response = await send({ type: "account:link", token: "weeb_ab" })
        expectReadable(response, "account:link")
        expect(response).toEqual({
            ok: false,
            error: { code: "INVALID_REQUEST", message: "The token is too short.", field: "token", reason: "too_short" }
        })
    })

    it("words each typed field the way its form names it", async () => {
        const cases: Array<[unknown, string]> = [
            [
                { type: "library:link-url", mangaId: "m1", mangaUrl: "https://ex ample.test/a" },
                "That does not look like a full web address."
            ],
            [{ type: "community:register", username: "a" }, "The username was not accepted."],
            [{ type: "source:rename", id: "s1", name: "n".repeat(201) }, "The name is too long."],
            [{ type: "sync:config", config: { gistId: "not hex!" } }, "The Gist ID is not in the right form."],
            [{ type: "catalog:search", term: "   " }, "The search is empty."],
            [{ type: "title:source-link", mangaId: "m1", url: "x".repeat(2049) }, "The link is too long."],
            [{ type: "library:categories", mangaId: "m1", categories: ["ok", "  "] }, "The tag is empty."],
            [{ type: "account:link" }, "The token is missing."]
        ]
        for (const [message, expected] of cases) {
            const label = JSON.stringify(message).slice(0, 80)
            const response = await send(message)
            expectReadable(response, label)
            expect(!response.ok && response.error.message, label).toBe(expected)
        }
    })

    it("gives a plain sentence for a field no one typed, an unknown type, and a message that is not an object", async () => {
        for (const message of [
            { type: "library:merge", primaryId: "a", loserIds: Array.from({ length: 51 }, (_, i) => `m${i}`) },
            { type: "library:get", mangaId: "" },
            { type: "nope" },
            { type: "__proto__" },
            "library:list",
            null
        ]) {
            const label = String(JSON.stringify(message)).slice(0, 80)
            const response = await send(message)
            expectReadable(response, label)
            expect(!response.ok && response.error.message, label).toBe(
                "That request was not accepted, so nothing changed. Reload the page and try again."
            )
        }
    })

    it("is readable for every request type that has fields", async () => {
        let refused = 0
        for (const type of RUNTIME_REQUEST_TYPES) {
            const fields = wrongFields(type)
            if (!fields) continue
            const message = { type, ...fields }
            if (safeParseRuntimeRequest(message).success) continue
            refused++
            expectReadable(await send(message), type)
        }
        expect(refused).toBeGreaterThan(90)
    })
})

describe("linking with a full-length token, through the background's message listener", { timeout: 60_000 }, () => {
    const token = "weeb_full_length_token"

    it("says the site refused a wrong token", async () => {
        vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }))
        expect(await send({ type: "account:link", token })).toEqual({
            ok: false,
            error: { code: "ACCOUNT_AUTH", message: "This link token is no longer valid." }
        })
    })

    it("says the site could not be reached instead of the browser's fetch error", async () => {
        vi.stubGlobal("fetch", async () => {
            throw new TypeError("NetworkError when attempting to fetch resource.")
        })
        expect(await send({ type: "account:link", token })).toEqual({
            ok: false,
            error: { code: "NETWORK", message: "Could not reach weeb.ltd. Check your connection and try again." }
        })
    })
})
