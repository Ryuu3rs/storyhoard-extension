<script lang="ts">
    import { onMount, tick } from "svelte"
    import { browser } from "wxt/browser"
    import type { LibraryManga } from "../../src/ui/row-types"
    import { KEPT_APART_KEY, type SameSeriesPair } from "../../src/features/library/same-series"
    import { readableFailure, sendRuntimeMessage } from "../../src/runtime"
    import { openExternal } from "../../src/ui/open-external"

    // Asks about two titles of one site that can be one series. Nothing is joined without a yes.
    type Props = {
        pairs: SameSeriesPair[]
        sourceName: (id: string) => string
        onJoined: (goneId: string) => void
    }
    let { pairs, sourceName, onJoined }: Props = $props()

    // Nothing is asked before the answers of earlier are read, or cannot be.
    let keptApart = $state<string[]>()
    let isBusy = $state(false)
    let said = $state("")
    let error = $state("")
    let section = $state<HTMLElement>()

    const pair = $derived(keptApart && pairs.find(({ address }) => !keptApart?.includes(address)))

    const readKept = async () =>
        ((await browser.storage.local.get(KEPT_APART_KEY))[KEPT_APART_KEY] as string[] | undefined) ?? []

    onMount(() => {
        void readKept()
            .then(kept => (keptApart = kept))
            .catch(() => (keptApart = []))
    })

    async function answer(isSame: boolean, { address, plain, numbered }: SameSeriesPair, pressed: HTMLElement) {
        isBusy = true
        said = error = ""
        try {
            if (isSame) {
                await sendRuntimeMessage({
                    type: "library:merge",
                    primaryId: numbered.id,
                    loserIds: [plain.id],
                    keepsAddress: true
                })
                onJoined(plain.id)
                said = `${nameOf(numbered)} is one title now.`
            } else {
                const kept = [...new Set([...(await readKept()), address])]
                await browser.storage.local.set({ [KEPT_APART_KEY]: kept })
                keptApart = kept
                said = `Both titles stay. You will not be asked about them again on this device. To join them later, open the options of one and choose "Merge into…".`
            }
        } catch (cause) {
            error = readableFailure("Nothing was changed", cause)
        }
        isBusy = false
        await tick()
        const isElsewhere = document.activeElement !== document.body && !section?.contains(document.activeElement)
        if (!isElsewhere) (error && pressed.isConnected ? pressed : section)?.focus()
    }

    const nameOf = ({ displayTitle, title }: LibraryManga) => displayTitle ?? title
    // Without the site's own name: the Library calls a site as the reader does.
    function pathOf({ mangaUrl }: LibraryManga) {
        const path = new URL(mangaUrl!).pathname.replace(/\/$/, "")
        try {
            return decodeURI(path)
        } catch {
            return path
        }
    }
    const readTo = ({ lastReadChapterNumber: number }: LibraryManga) =>
        number === undefined ? "Not read yet" : `Read to chapter ${number}`
</script>

{#snippet copy(title: LibraryManga)}
    <li>
        {readTo(title)}:
        <button type="button" class="link-btn" title="Open this page" onclick={() => openExternal(title.mangaUrl!)}
            >{pathOf(title)}</button>
    </li>
{/snippet}

{#if pair || said || error}
    <section class="dup-panel" aria-label="Same series" tabindex="-1" bind:this={section} data-same-series>
        <p role="status" class:silent={!said}>{said}</p>
        {#if pair}
            <p><strong>Is this the same series?</strong></p>
            <p>{nameOf(pair.numbered)} is in your library twice, both from {sourceName(pair.numbered.sourceId)}:</p>
            <ul>
                {@render copy(pair.plain)}
                {@render copy(pair.numbered)}
            </ul>
            <div class="answers">
                <button
                    type="button"
                    class="btn-sm"
                    disabled={isBusy}
                    onclick={event => pair && void answer(true, pair, event.currentTarget)}
                    >{isBusy ? "Saving…" : "Yes, make it one title"}</button>
                <button
                    type="button"
                    class="btn-sm btn-secondary"
                    disabled={isBusy}
                    onclick={event => pair && void answer(false, pair, event.currentTarget)}>No, keep both</button>
            </div>
            <p class="detail-hint">
                Yes keeps the reading, tags and notes of both, and saves a restore point first. If you are not sure,
                open both pages and compare them.
            </p>
        {/if}
        {#if error}<p class="detail-error" role="alert">{error}</p>{/if}
    </section>
{/if}

<style>
    p,
    ul {
        margin: 0;
        overflow-wrap: anywhere;
    }

    ul {
        padding-left: 18px;
    }

    .silent {
        position: absolute;
    }

    .link-btn {
        display: inline;
        min-height: 0;
        text-align: left;
        white-space: normal;
        overflow-wrap: anywhere;
    }

    .answers {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
    }
</style>
