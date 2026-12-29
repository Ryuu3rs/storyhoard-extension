<script lang="ts">
    import type { LinkQuestion } from "../../src/features/anilist/link-question"
    import { readableError, sendRuntimeMessage } from "../../src/runtime"
    import { openExternal } from "../../src/ui/open-external"

    // Asks on the title's own page about an AniList link that an old lookup may have put on another series.
    type Props = { mangaId: string; linkedTo?: number | undefined }
    let { mangaId, linkedTo }: Props = $props()

    let question = $state<LinkQuestion | null>(null)
    // What the reader just kept, so that they can take it back while the page is open.
    let kept = $state<LinkQuestion | null>(null)
    let isBusy = $state(false)
    let error = $state("")

    $effect(() => {
        void linkedTo
        void sendRuntimeMessage<LinkQuestion | null>({ type: "anilist:link", mangaId })
            .then(next => (question = next))
            .catch(() => undefined)
    })

    async function say(answer: "change" | "keep" | "undo", about: LinkQuestion) {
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
        } catch (cause) {
            error = readableError(cause, "That didn't work. Try again.")
        }
        isBusy = false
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
        onclick={() => void say(answer, about)}>{text}</button
    >{/snippet}

{#if question || kept}
    <section class="detail-sec" id="detail-anilist">
        <p class="detail-sec-h">AniList link</p>
        {#if question && !question.isChanged}
            <p>
                This title is linked to {@render series(question.from)} on AniList. AniList also has {@render series(
                    question.to
                )}, which has exactly this title's name. Which one is it?
            </p>
            <div class="answers">
                {@render button("Change", "change", question)}
                {@render button("Keep", "keep", question, "btn-secondary")}
            </div>
            <p class="detail-hint">
                Change sends your progress to {question.to.title} from now on. If {question.from.title} is on your AniList
                list, it stays there as it is, and you can {@render series({
                    ...question.from,
                    title: "remove it on AniList"
                })}.
            </p>
        {:else if question}
            <p role="status">
                Now linked to {@render series(question.to)}. If {question.from.title} is on your AniList list, it is still
                there, and you can {@render series({ ...question.from, title: "remove it on AniList" })}.
            </p>
            <div class="answers">{@render button("Undo", "undo", question, "btn-secondary")}</div>
        {:else if kept}
            <p role="status">
                The link to {kept.from.title} stays. You will not be asked about it again on this device.
            </p>
            <div class="answers">{@render button("Undo", "undo", kept, "btn-secondary")}</div>
        {/if}
        {#if error}<p class="detail-error" role="alert">{error}</p>{/if}
    </section>
{/if}

<style>
    p {
        margin: 0;
        overflow-wrap: anywhere;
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
