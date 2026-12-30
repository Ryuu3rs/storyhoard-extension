import { tick } from "svelte"

// For a button that takes its own card off the page: call it before, and the returned function after. The keyboard then
// goes on with the same button of the next card, or of the one before it, instead of starting over at the top.
export function focusAfterRemoval(button: HTMLElement, same: string): () => Promise<void> {
    const all = [...document.querySelectorAll<HTMLElement>(same)]
    const at = all.indexOf(button)
    const neighbours = [...all.slice(at + 1), ...all.slice(0, Math.max(at, 0)).reverse()]
    return async () => {
        await tick()
        if (button.isConnected || document.activeElement !== document.body) return
        neighbours.find(other => other.isConnected)?.focus({ preventScroll: true })
    }
}
