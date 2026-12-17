<script lang="ts">
    import { onMount, type Snippet } from "svelte"
    import { BACKGROUND_DOWN_NOTICE, backgroundStatus } from "../../src/ui/stores/background-status.svelte"

    // A page's content, or one notice while the background does not answer. Nothing the page shows while it
    // is down (an empty library, no backups, not linked) would be true.
    let { children }: { children: Snippet } = $props()

    onMount(() => void backgroundStatus.check())
</script>

{#if backgroundStatus.down}
    <div class="background-down" role="alert" data-background-down>
        <p>{BACKGROUND_DOWN_NOTICE}</p>
        <button type="button" onclick={() => location.reload()}>Try again</button>
    </div>
{:else}
    {@render children()}
{/if}

<style>
    .background-down {
        max-width: 32rem;
        margin: 3rem auto;
        padding: 1rem 1.25rem;
        border: 1px solid var(--color-warn, #f59e0b);
        border-radius: 8px;
        background: var(--surface, transparent);
        color: var(--text, inherit);
        line-height: 1.5;
    }
    .background-down p {
        margin: 0 0 0.75rem;
    }
</style>
