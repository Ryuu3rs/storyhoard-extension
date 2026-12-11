// mark(true) for a moment after a successful copy, so the button can say Copied.
export async function copyText(value: string, mark: (copied: boolean) => void): Promise<void> {
    try {
        await navigator.clipboard.writeText(value)
        mark(true)
        setTimeout(() => mark(false), 1500)
    } catch {
        // Clipboard can be denied; the value is visible for manual copy anyway.
    }
}
