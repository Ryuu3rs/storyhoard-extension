<script lang="ts">
    import { onDestroy } from "svelte"

    // Copies the support log, or with a title's id the info on that title.
    let { mangaId, label, plain = false }: { mangaId?: string; label: string; plain?: boolean } = $props()

    // What one Discord message can hold.
    const MESSAGE_LENGTH = 1900

    let copied = $state<"copied" | "failed">()
    let tooLong = $state(false)
    let text = $state("")
    let busy = $state(false)
    let error = $state("")
    let reset: ReturnType<typeof setTimeout> | undefined
    let alive = true
    onDestroy(() => {
        alive = false
        clearTimeout(reset)
    })
    // The text of another title is not this one's.
    $effect(() => {
        void mangaId
        text = ""
        error = ""
    })

    async function copy() {
        // Two copies begun shortly after each other can end in the other order.
        if (busy) return
        busy = true
        error = ""
        const id = mangaId
        let outcome: typeof copied
        try {
            const { supportText } = await import("../../src/features/support")
            const built = await supportText(id)
            if (!alive || id !== mangaId) return
            text = built
            tooLong = built.length > MESSAGE_LENGTH
            await navigator.clipboard.writeText(built)
            outcome = "copied"
        } catch {
            outcome = "failed"
            if (!text) error = "The log could not be made. Try again."
        } finally {
            busy = false
        }
        if (!alive || id !== mangaId) return
        copied = outcome
        clearTimeout(reset)
        reset = setTimeout(() => (copied = undefined), 1500)
    }

    function save() {
        const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }))
        const link = document.createElement("a")
        link.href = url
        link.download = `storyhoard-support-${new Date().toISOString().slice(0, 10)}.txt`
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
</script>

<div class="support-copy" class:plain>
    <button
        type="button"
        class="btn-sm {plain ? 'btn-plain' : 'btn-outline'}"
        data-support-copy
        aria-disabled={busy}
        title="Titles are included. Site names, addresses, notes and account details are not."
        onclick={() => void copy()}
        >{copied === "copied" ? "Copied ✓" : copied === "failed" ? "Copy failed" : label}</button>
    {#if text || !plain}
        <p class="support-note" role="status" data-support-note>
            {plain ? "This title's name is" : "Your titles are"} included, site names and account details are not.
            {#if text}
                {#if tooLong}Too long for one Discord message, so send it as a file.{/if}
                <button type="button" class="link-btn" onclick={save}>Save as file</button>
            {/if}
        </p>
    {/if}
    {#if error}<p class="support-note" role="alert">{error}</p>{/if}
</div>

<style>
    .support-copy {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px 10px;
    }
    /* Among the other buttons of a title. */
    .support-copy.plain {
        display: contents;
    }
    .support-note {
        flex-basis: 100%;
        margin: 4px 0 0;
        font-size: 12px;
        color: var(--muted, inherit);
    }
</style>
