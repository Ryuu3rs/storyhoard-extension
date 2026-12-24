<script lang="ts">
    import { onMount, type Snippet } from "svelte"
    import { backgroundStatus } from "../../src/ui/stores/background-status.svelte"

    // A page's content, or one notice while the background does not answer. Nothing the page shows before it
    // has ever answered (an empty library, no backups, not linked) would be true. A page that had answers and
    // then misses one keeps its content under the notice until the next answer.
    let { children }: { children: Snippet } = $props()

    onMount(() => void backgroundStatus.check())
</script>

{#snippet notice(banner: boolean)}
    <div class="background-down" class:banner role="alert" data-background-down>
        <p>{backgroundStatus.notice}</p>
        <button type="button" onclick={() => void backgroundStatus.tryAgain()}>Try again</button>
    </div>
{/snippet}

{#if backgroundStatus.blocking}
    {@render notice(false)}
{:else}
    {#if backgroundStatus.down}
        {@render notice(true)}
    {/if}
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
    .background-down.banner {
        position: fixed;
        top: 0.75rem;
        left: 50%;
        z-index: 1000;
        width: calc(100% - 1.5rem);
        margin: 0;
        transform: translateX(-50%);
        background: var(--surface, #1f2937);
        box-shadow: 0 4px 16px rgb(0 0 0 / 30%);
    }
    .background-down p {
        margin: 0 0 0.75rem;
    }
</style>
