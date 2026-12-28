<script lang="ts">
    import { onMount } from "svelte"
    import { sendRuntimeMessage } from "../../src/runtime"
    import { WAITING_UPDATE_KEY, waitingUpdate } from "../../src/features/self-update/waiting-update"

    // The version that is downloaded and goes in once StoryHoard is closed.
    let { version = $bindable() }: { version?: string | undefined } = $props()
    // The update closes this page. One that is still here after this long was not closed by it.
    const CLOSED_WITHIN_MS = 10_000
    let installing = $state(false)
    let note = $state("")

    async function read() {
        version = await waitingUpdate().catch(() => undefined)
    }

    onMount(() => {
        const changed = (changes: Record<string, unknown>) => {
            if (WAITING_UPDATE_KEY in changes) void read()
        }
        browser.storage.onChanged.addListener(changed)
        void read()
        return () => browser.storage.onChanged.removeListener(changed)
    })

    async function install() {
        installing = true
        note = ""
        try {
            const { started } = await sendRuntimeMessage<{ started: boolean }>({ type: "extension-update:install" })
            if (started) await new Promise(resolve => setTimeout(resolve, CLOSED_WITHIN_MS))
            note = started
                ? "The update did not go in. Close the browser completely and open it again."
                : "StoryHoard is still busy. Try again in a minute."
        } catch {
            note = "StoryHoard did not answer. Try again."
        }
        installing = false
        await read()
    }
</script>

{#if version}
    <div class="update-banner" role="status" data-testid="waiting-update">
        <span>
            StoryHoard <strong>v{version}</strong> is ready. It goes in once StoryHoard is closed. Save what you are typing
            first.
        </span>
        <button type="button" class="btn-sm" disabled={installing} onclick={() => void install()}>
            {installing ? "Updating..." : "Update now"}
        </button>
        {#if note}
            <span class="update-hint">{note}</span>
        {/if}
    </div>
{/if}
