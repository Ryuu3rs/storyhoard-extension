import { parseHTML } from "linkedom"
import { vi } from "vitest"

// Puts a parsed document in the globals so a test can mount a real page. Call it before Svelte is imported.
export function stubDocument(): void {
    const dom = parseHTML("<!doctype html><html><head></head><body></body></html>")
    for (const name of [
        "window",
        "document",
        "navigator",
        "Node",
        "Element",
        "HTMLElement",
        "Text",
        "Comment",
        "Event"
    ])
        vi.stubGlobal(name, (dom as unknown as Record<string, unknown>)[name])
    // Svelte reads firstChild and nextSibling through the getters on Node.prototype; linkedom answers them only on
    // its subclasses, so the base getters are pointed there.
    for (const key of ["firstChild", "nextSibling"]) {
        Object.defineProperty(dom.Node.prototype, key, {
            configurable: true,
            get(this: object) {
                for (let proto = Object.getPrototypeOf(this); proto && proto !== dom.Node.prototype; ) {
                    const getter = Object.getOwnPropertyDescriptor(proto, key)?.get
                    if (getter) return getter.call(this)
                    proto = Object.getPrototypeOf(proto)
                }
                return null
            }
        })
    }
}

// linkedom calls Svelte's one shared listener with the element as its own, which Svelte ignores, so the handler it
// keeps on the element is called instead.
export function press(element: HTMLElement, event = "click", more: object = {}): void {
    // The other symbols on it are linkedom's, and lead to elements beside it that have a click() of their own.
    const events = Object.getOwnPropertySymbols(element).find(({ description }) => description === "events")
    const handler =
        events &&
        (element as unknown as Record<symbol, Record<string, (e: unknown) => void> | undefined>)[events]?.[event]
    if (!handler) throw new Error(`the element has no ${event} handler`)
    handler.call(element, { currentTarget: element, target: element, ...more })
}
