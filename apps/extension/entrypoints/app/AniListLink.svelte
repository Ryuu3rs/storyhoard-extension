<script lang="ts">
    import { tick } from "svelte"
    import type { LinkQuestion } from "../../src/features/anilist/link-question"
    import { readableError, sendRuntimeMessage } from "../../src/runtime"
    import { openExternal } from "../../src/ui/open-external"

    // Asks on the title's own page about an AniList link that an old lookup may have put on another series.
    type Props = { mangaId: string; linkedTo?: number | undefined }
    let { mangaId, linkedTo }: Props = $props()

    let question = $state<LinkQuestion | null>(null)
    // What the reader just kept, so that they can take it back while the page is open.
    let kept = $state<LinkQuestion | null>(null)
    // The change they just took back.
    let undone = $state<LinkQuestion | null>(null)
    let section = $state<HTMLElement>()
    let isBusy = $state(false)
    let error = $state("")

    $effect(() => {
        void linkedTo
        void sendRuntimeMessage<LinkQuestion | null>({ type: "anilist:link", mangaId })
            .then(next => (question = next))
            .catch(() => undefined)
    })

    const dayOf = (at: number) => new Date(at).toLocaleDateString([], { day: "numeric", month: "long" })

    async function say(answer: "change" | "keep" | "undo", about: LinkQuestion, pressed: HTMLElement) {
        isBusy = true
        error = ""
        try {
            question = await sendRuntimeMessage<LinkQuestion | null>({
                type: "anilist:link-answer",
                mangaId,
                from: about.from.id,
                to: about.to.id,
                answer
            })
            kept = answer === "keep" ? about : null
            undone = answer === "undo" && about.isChanged ? about : null
        } catch (cause) {
            error = readableError(cause, "That didn't work. Try again.")
        }
        isBusy = false
        // The buttons are others now, and one that was switched off has lost the focus.
        await tick()
        const isElsewhere = document.activeElement !== document.body && !section?.contains(document.activeElement)
        if (!isElsewhere) (error ? pressed : section)?.focus()
    }
</script>

{#snippet series({ id, title }: LinkQuestion["from"])}<button
        type="button"
        class="link-btn"
        title="Open on AniList"
        onclick={() => openExternal(`https://anilist.co/manga/${id}`)}>{title}</button
    >{/snippet}

{#snippet button(text: string, answer: "change" | "keep" | "undo", about: LinkQuestion, look = "")}<button
        type="button"
        class="btn-sm {look}"
        disabled={isBusy}
        onclick={event => void say(answer, about, event.currentTarget)}>{text}</button
    >{/snippet}

{#snippet remove({ id }: LinkQuestion["from"])}you can {@render series({ id, title: "remove it on AniList" })} once your other
    devices have synced{/snippet}

{#if question || kept || undone}
    <section
        class="detail-sec"
        id="detail-anilist"
        aria-labelledby="detail-anilist-h"
        tabindex="-1"
        bind:this={section}>
        <p class="detail-sec-h" id="detail-anilist-h">AniList link</p>
        <p role="status" class:silent={!question?.isChanged && !kept && !undone}>
            {#if question?.isChanged}
                Now linked to {@render series(question.to)}. If {question.from.title} is on your AniList list, it is still
                there, and {@render remove(question.from)}. You can undo this here until {dayOf(
                    question.undoUntil ?? 0
                )}.
            {:else if kept}
                The link to {kept.from.title} stays. You will not be asked about it again on this device.
            {:else if undone}
                Linked to {undone.from.title} again.
                {#if undone.isAdded}
                    {undone.to.title} stays on your AniList list, where Change put it, and {@render remove(undone.to)}.
                {/if}
            {/if}
        </p>
        {#if question?.isChanged}
            <div class="answers">{@render button("Undo", "undo", question, "btn-secondary")}</div>
        {:else if kept}
            <div class="answers">{@render button("Undo", "undo", kept, "btn-secondary")}</div>
        {:else if question}
            <p>
                This title is linked to {@render series(question.from)} on AniList. AniList also has {@render series(
                    question.to
                )}, {question.alsoKnownAs
                    ? `also known as ${question.alsoKnownAs}`
                    : "which has exactly this title's name"}. Which one is it?
            </p>
            <div class="answers">
                {@render button("Change", "change", question)}
                {@render button("Keep", "keep", question, "btn-secondary")}
            </div>
            <p class="detail-hint">
                Change sends your progress to {question.to.title} from now on, and you can undo it here for 30 days. If {question
                    .from.title} is on your AniList list, it stays there as it is, and {@render remove(question.from)}.
            </p>
        {/if}
        {#if error}<p class="detail-error" role="alert">{error}</p>{/if}
    </section>
{/if}

<style>
    p {
        margin: 0;
        overflow-wrap: anywhere;
    }

    .silent {
        position: absolute;
    }

    .link-btn {
        display: inline;
        min-height: 0;
        text-align: left;
        white-space: normal;
    }

    .answers {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
    }
</style>
