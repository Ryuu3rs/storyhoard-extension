import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import Dexie from "dexie"
import { describe, expect, it, vi } from "vitest"
import { SourceRequestError } from "@amr/source-sdk"
import { failure } from "./background/handler-types"
import {
    RUNTIME_REQUEST_TYPES,
    RuntimeRequestError,
    errorDebugText,
    fullRuntimeRequestSchema,
    parseRuntimeRequest,
    readableError,
    readableFailure,
    readableReadError,
    runtimeRequestSchemaFor,
    safeParseRuntimeRequest,
    type RuntimeErrorInfo
} from "./runtime"

describe("source:* (Add site) schema", () => {
    const url = "https://reader.example/manga/demo/chapter-1"

    it("accepts detect and add-from-tab with a url and an optional tab id", () => {
        for (const type of ["source:detect", "source:add-from-tab"]) {
            expect(safeParseRuntimeRequest({ type, url }).success).toBe(true)
            expect(safeParseRuntimeRequest({ type, url, tabId: 12 }).success).toBe(true)
        }
    })

    it("accepts grantedOrigins only as a list of origins on add-from-tab", () => {
        const type = "source:add-from-tab"
        expect(safeParseRuntimeRequest({ type, url, grantedOrigins: ["https://reader.example/*"] }).success).toBe(true)
        expect(safeParseRuntimeRequest({ type, url, grantedOrigins: true }).success).toBe(false)
    })

    it("rejects a missing or malformed url and a bad tab id", () => {
        for (const type of ["source:detect", "source:add-from-tab"]) {
            expect(safeParseRuntimeRequest({ type }).success).toBe(false)
            expect(safeParseRuntimeRequest({ type, url: "not a url" }).success).toBe(false)
            expect(safeParseRuntimeRequest({ type, url, tabId: -1 }).success).toBe(false)
            expect(safeParseRuntimeRequest({ type, url, tabId: "7" }).success).toBe(false)
        }
    })

    it("accepts list, and remove with an id", () => {
        expect(safeParseRuntimeRequest({ type: "source:list" }).success).toBe(true)
        expect(safeParseRuntimeRequest({ type: "source:tracking-only" }).success).toBe(true)
        expect(safeParseRuntimeRequest({ type: "source:host-origins" }).success).toBe(true)
        expect(safeParseRuntimeRequest({ type: "source:remove", id: "reader.example" }).success).toBe(true)
    })

    it("rejects remove without an id", () => {
        expect(safeParseRuntimeRequest({ type: "source:remove" }).success).toBe(false)
        expect(safeParseRuntimeRequest({ type: "source:remove", id: "" }).success).toBe(false)
    })

    it("no longer accepts the retired untyped arch:* messages", () => {
        for (const type of ["arch:importProfile", "arch:listProfiles", "arch:deleteProfile", "arch:captureTab"]) {
            expect(safeParseRuntimeRequest({ type }).success).toBe(false)
        }
    })
})

describe("settings:update schema", () => {
    it("accepts the reading-preference fields", () => {
        const msg = {
            type: "settings:update",
            settings: {
                readingDirection: "rtl",
                pageFit: "contain",
                showPageNumber: false,
                preloadPages: 5
            }
        }
        expect(safeParseRuntimeRequest(msg).success).toBe(true)
    })

    it("rejects an out-of-range preload count", () => {
        const msg = { type: "settings:update", settings: { preloadPages: 99 } }
        expect(safeParseRuntimeRequest(msg).success).toBe(false)
    })

    it("rejects an unknown reading direction", () => {
        const msg = { type: "settings:update", settings: { readingDirection: "diagonal" } }
        expect(safeParseRuntimeRequest(msg).success).toBe(false)
    })

    it("rejects an unknown page fit", () => {
        const msg = { type: "settings:update", settings: { pageFit: "stretch" } }
        expect(safeParseRuntimeRequest(msg).success).toBe(false)
    })

    it("accepts openChapterIn and rejects unknown values", () => {
        expect(
            safeParseRuntimeRequest({ type: "settings:update", settings: { openChapterIn: "browser" } }).success
        ).toBe(true)
        expect(
            safeParseRuntimeRequest({ type: "settings:update", settings: { openChapterIn: "telepathy" } }).success
        ).toBe(false)
    })
})

describe("library:rate schema", () => {
    it("accepts a 1-5 rating and 0 to clear", () => {
        expect(safeParseRuntimeRequest({ type: "library:rate", mangaId: "m1", rating: 4 }).success).toBe(true)
        expect(safeParseRuntimeRequest({ type: "library:rate", mangaId: "m1", rating: 0 }).success).toBe(true)
    })

    it("rejects out-of-range and non-integer ratings", () => {
        expect(safeParseRuntimeRequest({ type: "library:rate", mangaId: "m1", rating: 6 }).success).toBe(false)
        expect(safeParseRuntimeRequest({ type: "library:rate", mangaId: "m1", rating: 2.5 }).success).toBe(false)
    })
})

describe("sync schema (G5)", () => {
    it("accepts sync:config patches and action messages", () => {
        expect(
            safeParseRuntimeRequest({ type: "sync:config", config: { token: "ghp_x", autoSync: true } }).success
        ).toBe(true)
        expect(safeParseRuntimeRequest({ type: "sync:push" }).success).toBe(true)
        expect(safeParseRuntimeRequest({ type: "sync:pull" }).success).toBe(true)
        expect(safeParseRuntimeRequest({ type: "sync:status" }).success).toBe(true)
    })

    it("rejects a non-boolean autoSync", () => {
        expect(safeParseRuntimeRequest({ type: "sync:config", config: { autoSync: "yes" } }).success).toBe(false)
    })
})

describe("library:reading-prefs schema", () => {
    it("accepts valid direction and fit overrides", () => {
        expect(
            safeParseRuntimeRequest({
                type: "library:reading-prefs",
                mangaId: "m1",
                readingDirection: "rtl",
                pageFit: "width"
            }).success
        ).toBe(true)
    })

    it("accepts null to clear overrides", () => {
        expect(
            safeParseRuntimeRequest({
                type: "library:reading-prefs",
                mangaId: "m1",
                readingDirection: null,
                pageFit: null
            }).success
        ).toBe(true)
    })

    it("rejects invalid direction", () => {
        expect(
            safeParseRuntimeRequest({
                type: "library:reading-prefs",
                mangaId: "m1",
                readingDirection: "diagonal"
            }).success
        ).toBe(false)
    })

    it("accepts a boolean noGapContinuous override and null to clear it", () => {
        expect(
            safeParseRuntimeRequest({
                type: "library:reading-prefs",
                mangaId: "m1",
                noGapContinuous: true
            }).success
        ).toBe(true)
        expect(
            safeParseRuntimeRequest({
                type: "library:reading-prefs",
                mangaId: "m1",
                noGapContinuous: null
            }).success
        ).toBe(true)
    })

    it("rejects a non-boolean noGapContinuous", () => {
        expect(
            safeParseRuntimeRequest({
                type: "library:reading-prefs",
                mangaId: "m1",
                noGapContinuous: "yes"
            }).success
        ).toBe(false)
    })

    it("accepts continuousScroll + readerTheme overrides and null to clear them", () => {
        expect(
            safeParseRuntimeRequest({
                type: "library:reading-prefs",
                mangaId: "m1",
                continuousScroll: true,
                readerTheme: "dark"
            }).success
        ).toBe(true)
        expect(
            safeParseRuntimeRequest({
                type: "library:reading-prefs",
                mangaId: "m1",
                continuousScroll: null,
                readerTheme: null
            }).success
        ).toBe(true)
    })

    it("rejects an invalid readerTheme", () => {
        expect(
            safeParseRuntimeRequest({
                type: "library:reading-prefs",
                mangaId: "m1",
                readerTheme: "sepia"
            }).success
        ).toBe(false)
    })
})

describe("manual tracking schema (G2)", () => {
    it("accepts library:manual toggles", () => {
        expect(safeParseRuntimeRequest({ type: "library:manual", mangaId: "m1", manual: true }).success).toBe(true)
    })

    it("accepts library:hold toggles", () => {
        expect(safeParseRuntimeRequest({ type: "library:hold", mangaId: "m1", onHold: true }).success).toBe(true)
    })

    it("accepts library:numbers with values or null to clear", () => {
        expect(
            safeParseRuntimeRequest({ type: "library:numbers", mangaId: "m1", latestChapterNumber: 161 }).success
        ).toBe(true)
        expect(
            safeParseRuntimeRequest({ type: "library:numbers", mangaId: "m1", lastReadChapterNumber: null }).success
        ).toBe(true)
    })

    it("rejects negative chapter numbers", () => {
        expect(
            safeParseRuntimeRequest({ type: "library:numbers", mangaId: "m1", latestChapterNumber: -3 }).success
        ).toBe(false)
    })

    it("accepts library:categories arrays", () => {
        expect(
            safeParseRuntimeRequest({ type: "library:categories", mangaId: "m1", categories: ["a", "b"] }).success
        ).toBe(true)
        expect(safeParseRuntimeRequest({ type: "library:categories", mangaId: "m1", categories: [] }).success).toBe(
            true
        )
    })
})

describe("library:quick-add schema", () => {
    const base = { type: "library:quick-add", title: "A Title", mode: "planning" }

    it("takes an AniList id, a Work id, or both", () => {
        expect(safeParseRuntimeRequest({ ...base, anilistId: 7 }).success).toBe(true)
        expect(safeParseRuntimeRequest({ ...base, workId: "w_7-a" }).success).toBe(true)
        expect(safeParseRuntimeRequest({ ...base, anilistId: 7, workId: "w_7" }).success).toBe(true)
    })

    it("refuses a request with neither id", () => {
        expect(safeParseRuntimeRequest(base).success).toBe(false)
    })

    it("refuses a malformed AniList id or Work id", () => {
        for (const anilistId of [0, -1, 1.5, "7"]) {
            expect(safeParseRuntimeRequest({ ...base, anilistId }).success).toBe(false)
        }
        for (const workId of ["", "../x", "has space", "w:1", "a".repeat(101), 7]) {
            expect(safeParseRuntimeRequest({ ...base, workId }).success).toBe(false)
            expect(safeParseRuntimeRequest({ ...base, anilistId: 7, workId }).success).toBe(false)
        }
    })
})

describe("per-type request schemas", () => {
    it("lists every request type once", () => {
        expect(RUNTIME_REQUEST_TYPES.length).toBe(140)
        expect(new Set(RUNTIME_REQUEST_TYPES).size).toBe(RUNTIME_REQUEST_TYPES.length)
    })

    it("builds each type's schema once and reuses it", () => {
        expect(runtimeRequestSchemaFor("library:get")).toBe(runtimeRequestSchemaFor("library:get"))
        expect(runtimeRequestSchemaFor("library:get")).not.toBe(runtimeRequestSchemaFor("library:remove"))
    })

    // The single discriminated union these replaced is still what an unmatched message is checked against, so
    // every message gets exactly the result it did before: same data on success, same issues on failure.
    it("parses every message exactly as the whole union does", () => {
        const url = "https://reader.example/manga/demo/chapter-1"
        const messages: unknown[] = [
            ...RUNTIME_REQUEST_TYPES.map(type => ({ type })),
            { type: "library:get", mangaId: "m1", extra: "dropped" },
            { type: "library:get", mangaId: "" },
            { type: "library:rate", mangaId: "m1", rating: 2.5 },
            { type: "settings:update", settings: { readerTheme: "dark", unknownKey: 1 } },
            { type: "settings:update", settings: { preloadPages: 99 } },
            { type: "library:quick-add", title: "T", mode: "read" },
            { type: "library:quick-add", title: "T", mode: "read", anilistId: 7 },
            { type: "source:detect", url, tabId: -1 },
            { type: "analytics:record", event: "panel_action", detail: "x".repeat(501) },
            { type: "nope" },
            { type: 5 },
            { type: "toString" },
            { type: "__proto__" },
            { type: "constructor" },
            {},
            [],
            [{ type: "library:list" }],
            null,
            undefined,
            "library:list",
            42
        ]
        for (const message of messages) {
            const label = JSON.stringify(message) ?? String(message)
            const expected = fullRuntimeRequestSchema().safeParse(message)
            const actual = safeParseRuntimeRequest(message)
            expect(actual.success, label).toBe(expected.success)
            if (expected.success) {
                expect(actual.data, label).toEqual(expected.data)
                expect(parseRuntimeRequest(message), label).toEqual(expected.data)
            } else {
                expect(actual.error?.issues, label).toEqual(expected.error.issues)
                expect(() => parseRuntimeRequest(message), label).toThrow(expected.error.message)
            }
        }
    })

    it("refuses a type that is only on Object.prototype", () => {
        for (const type of ["toString", "__proto__", "constructor", "hasOwnProperty"]) {
            const result = safeParseRuntimeRequest({ type })
            expect(result.success, type).toBe(false)
            expect(result.error?.issues[0]?.code, type).toBe("invalid_union")
        }
    })
})

describe("failed request wording", () => {
    it("keeps where a source request went out of the message and in the detail", () => {
        const error = new SourceRequestError("Request failed with status 403", 403, {
            url: "https://reader.example/series/x",
            cause: "TypeError: NetworkError when attempting to fetch resource."
        })
        expect(failure(error)).toEqual({
            ok: false,
            error: {
                code: "REQUEST_FAILED",
                message: "Request failed with status 403",
                detail: "https://reader.example/series/x - TypeError: NetworkError when attempting to fetch resource."
            }
        })
    })

    it("passes an upper-case error code through and falls back for any other", () => {
        expect(failure(Object.assign(new Error("Nope."), { code: "ACCOUNT_AUTH" }))).toMatchObject({
            error: { code: "ACCOUNT_AUTH", message: "Nope." }
        })
        expect(failure(Object.assign(new Error("Nope."), { code: "not-found" }))).toMatchObject({
            error: { code: "REQUEST_FAILED" }
        })
        expect(failure("thrown string")).toMatchObject({
            error: { code: "REQUEST_FAILED", message: "The request failed" }
        })
    })

    it("shows a message written for people and the fallback for one written for a log", () => {
        vi.spyOn(console, "warn").mockImplementation(() => {})
        const fallback = "Could not do that."
        expect(
            readableError(
                new RuntimeRequestError({ code: "REQUEST_FAILED", message: "No chapters on that mirror" }),
                fallback
            )
        ).toBe("No chapters on that mirror")
        for (const raw of [
            "Request failed with status 403",
            "Request failed with status 403 [https://reader.example/x]",
            '[{"origin":"string","code":"too_small","minimum":10,"path":["token"]}]',
            "TypeError: Failed to fetch",
            "NetworkError when attempting to fetch resource.",
            "Could not establish connection. Receiving end does not exist.",
            ""
        ]) {
            expect(readableError(new Error(raw), fallback), raw).toBe(fallback)
        }
        expect(readableError("not an error", fallback)).toBe(fallback)
        expect(
            readableError(
                new RuntimeRequestError({
                    code: "INVALID_REQUEST",
                    message: "The name is too long.",
                    field: "name",
                    reason: "too_long"
                }),
                fallback
            )
        ).toBe("The name is too long.")
    })

    it.each([
        new Dexie.QuotaExceededError("Encountered full disk while committing transaction."),
        new Dexie.VersionError("The requested version (10) is less than the existing version (20)."),
        new Dexie.DatabaseClosedError(
            new Dexie.UnknownError("Internal error opening backing store for indexedDB.open.")
        ),
        new Dexie.BulkError("manga.bulkPut(): 1 of 2 operations failed", [new Error("The key is taken")]),
        new Dexie.AbortError("Transaction aborted"),
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        new DOMException(
            "A mutation operation was attempted on a database that did not allow it.",
            "InvalidStateError"
        ),
        new TypeError("Cannot read properties of undefined (reading 'id')"),
        new RangeError("Invalid array length")
    ])("never shows a page what the browser or its database said (%s)", error => {
        vi.spyOn(console, "warn").mockImplementation(() => {})
        const answer = failure(error) as { error: RuntimeErrorInfo }
        expect(answer.error.message).toContain(error.message)
        const cause = new RuntimeRequestError(answer.error)
        expect(readableError(cause, "The note could not be saved.")).toBe("The note could not be saved.")
        expect(readableFailure("Merge failed", cause)).toBe("Merge failed: try again in a moment.")
    })

    it("still shows a sentence of ours that has the word terror or error in it", () => {
        for (const words of ["Tower of Terror is already in your library.", "The site answered with an error."])
            expect(readableError(new Error(words), "fallback")).toBe(words)
    })

    it("never says a request failed when the background was stopped half way, as it may have been carried out", () => {
        vi.spyOn(console, "warn").mockImplementation(() => {})
        const words =
            "StoryHoard was interrupted before it could answer, so this may or may not have gone through. Check before you try again."
        for (const raw of [
            "A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received",
            "The page keeping the extension port is moved into back/forward cache, so the message channel is closed.",
            "Actor 'Conduits' destroyed before query 'RuntimeMessage' was resolved",
            "Promised response from onMessage listener went out of scope",
            "The message port closed before a response was received."
        ]) {
            expect(readableError(new Error(raw), "Could not do that."), raw).toBe(words)
            expect(readableFailure("Merge failed", new Error(raw)), raw).toBe(words)
        }
        expect(readableFailure("Merge failed", new Error("Failed to fetch"))).toBe(
            "Merge failed: try again in a moment."
        )
        expect(readableFailure("Merge failed", new Error("That title is gone."))).toBe(
            "Merge failed: That title is gone."
        )
    })

    it("says a cut-off request may have gone through only when it could have changed something", () => {
        vi.spyOn(console, "warn").mockImplementation(() => {})
        const cutOff = new Error("the message channel closed before a response was received")
        expect(readableReadError(cutOff, "The chapter could not be loaded")).toBe("The chapter could not be loaded")
        expect(readableReadError(new Error("That title is gone."), "Scan failed.")).toBe("That title is gone.")

        // The background answered: what was cut off is its own message to a page.
        const answer = failure(new Error("Actor 'ExtensionContent' destroyed before query 'Execute' was resolved"))
        const answered = new RuntimeRequestError((answer as { error: RuntimeErrorInfo }).error)
        expect(readableError(answered, "The site could not be added.")).toBe("The site could not be added.")
        expect(readableFailure("Merge failed", answered)).toBe("Merge failed: try again in a moment.")
    })

    it.each([
        ["app/TitleSources.svelte", 1],
        ["app/ChangeSourceDialog.svelte", 1],
        ["app/FindSource.svelte", 1],
        ["app/ImportReconcile.svelte", 1],
        ["app/sections/DataSection.svelte", 4],
        ["app/sections/SourcesSection.svelte", 2],
        ["reader/App.svelte", 2]
    ])("words what %s only reads as a read", (page, reads) => {
        const code = readFileSync(fileURLToPath(new URL(`../entrypoints/${page}`, import.meta.url)), "utf8")
        expect(code.match(/readableReadError\(/g)).toHaveLength(reads)
    })

    it("keeps the detail in a debug copy", () => {
        const error = new RuntimeRequestError({
            code: "REQUEST_FAILED",
            message: "blocked",
            detail: "https://reader.example/x"
        })
        expect(errorDebugText(error)).toBe("blocked [https://reader.example/x]")
        expect(errorDebugText(new Error("plain"))).toBe("plain")
        expect(errorDebugText("thrown")).toBe("thrown")
    })
})
