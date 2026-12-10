import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createChangeBus } from "./bus"
import { CHANGES_MESSAGE, forwardChangesToPages, subscribeChanges, type ChangesMessage } from "./pages"

type MessageListener = (message: unknown) => void

let listeners: Set<MessageListener>

beforeEach(() => {
    listeners = new Set()
    // @ts-expect-error -- test-only global shim for the WXT `browser` global
    globalThis.browser = {
        runtime: {
            onMessage: {
                addListener: (listener: MessageListener) => listeners.add(listener),
                removeListener: (listener: MessageListener) => listeners.delete(listener)
            }
        }
    }
})

afterEach(() => {
    // @ts-expect-error -- remove the shim
    delete globalThis.browser
})

function deliver(message: unknown) {
    for (const listener of [...listeners]) listener(message)
}

describe("page change transport", () => {
    it("forwards each merged batch from the bus as one runtime message", () => {
        const bus = createChangeBus()
        const sent: ChangesMessage[] = []
        forwardChangesToPages(bus, async message => {
            sent.push(message)
        })

        bus.emit([
            { table: "manga", ids: ["a"] },
            { table: "manga", ids: ["b"] }
        ])
        bus.flush()

        expect(sent).toEqual([{ type: CHANGES_MESSAGE, batch: [{ table: "manga", ids: ["a", "b"] }] }])
    })

    it("swallows the rejection when no page is open", async () => {
        const bus = createChangeBus()
        const send = vi.fn().mockRejectedValue(new Error("Receiving end does not exist."))
        forwardChangesToPages(bus, send)

        bus.emit({ table: "manga" })
        expect(() => bus.flush()).not.toThrow()
        await Promise.resolve()
        expect(send).toHaveBeenCalledTimes(1)
    })

    it("hands a page only the tables it asked for", () => {
        const listener = vi.fn()
        subscribeChanges(["chapters"], listener)

        deliver({ type: CHANGES_MESSAGE, batch: [{ table: "manga", ids: ["a"] }] })
        deliver({
            type: CHANGES_MESSAGE,
            batch: [
                { table: "manga", ids: ["a"] },
                { table: "chapters", ids: ["c"], titleIds: ["a"] }
            ]
        })

        expect(listener).toHaveBeenCalledTimes(1)
        expect(listener).toHaveBeenCalledWith([{ table: "chapters", ids: ["c"], titleIds: ["a"] }])
    })

    it("ignores other messages and malformed batches", () => {
        const listener = vi.fn()
        subscribeChanges(["manga"], listener)

        deliver({ type: "library:list" })
        deliver({ type: CHANGES_MESSAGE, batch: "manga" })
        deliver({ type: CHANGES_MESSAGE, batch: [{ table: "not-a-table" }] })
        deliver({ type: CHANGES_MESSAGE, batch: [{ table: "manga", ids: [1] }] })
        deliver(null)

        expect(listener).not.toHaveBeenCalled()
    })

    it("stops listening after unsubscribe", () => {
        const listener = vi.fn()
        const unsubscribe = subscribeChanges(["manga"], listener)
        unsubscribe()

        deliver({ type: CHANGES_MESSAGE, batch: [{ table: "manga" }] })

        expect(listener).not.toHaveBeenCalled()
        expect(listeners.size).toBe(0)
    })
})
