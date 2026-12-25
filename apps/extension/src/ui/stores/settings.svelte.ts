import { sendRuntimeMessage, type RuntimeRequest } from "../../runtime"
import { settingsFromStored, settingsKey, withSearch, type AppSettings } from "../../settings"
import { settledOrLate } from "../settled"

type StorageChanges = Record<string, { newValue?: unknown }>
type Choice = (settings: AppSettings) => AppSettings

class SettingsStore {
    // What is stored, as last heard, and the reader's choices that are not answered yet.
    #stored = $state.raw<AppSettings | undefined>()
    #choices = $state.raw<readonly Choice[]>([])
    // A choice shows from the click on, and is gone again when its save fails.
    readonly value = $derived(this.#stored && this.#choices.reduce((now, choice) => choice(now), this.#stored))
    // Puts saves, answers and changes heard from storage in order. An answer tells what was stored after its save was
    // sent, so it counts from then, and a setting heard of later stays.
    #clock = 0
    readonly #heard = new Map<string, number>()
    // When the saves made here are over.
    #saved: Promise<unknown> = Promise.resolve()
    #listeners = 0
    #stopListening: (() => void) | null = null

    // The settings as they are stored now.
    set(next: AppSettings): void {
        this.#clock += 1
        const before = this.#stored as Record<string, unknown> | undefined
        for (const [key, value] of Object.entries(next))
            if (JSON.stringify(value) !== JSON.stringify(before?.[key])) this.#heard.set(key, this.#clock)
        this.#stored = next
    }

    #answer(next: AppSettings, sent: number): void {
        this.#clock += 1
        const news = Object.entries(next).filter(([key]) => (this.#heard.get(key) ?? 0) <= sent)
        for (const [key] of news) this.#heard.set(key, sent)
        this.#stored = { ...(this.#stored ?? next), ...Object.fromEntries(news) }
    }

    // The stored settings, read again when they changed on the way, so an answer never undoes a newer choice.
    async read(): Promise<AppSettings> {
        for (;;) {
            await this.#saved
            const asked = this.#clock
            const next = await sendRuntimeMessage<AppSettings>({ type: "settings:get" })
            if (asked === this.#clock) return next
        }
    }

    update(patch: Partial<AppSettings>): Promise<AppSettings> {
        return this.#save({ type: "settings:update", settings: patch }, now => ({ ...now, ...patch }))
    }

    // Turns search on or off for these sites. The list itself is never sent: the one on this page may be old.
    switchSearch(ids: string[], on: boolean): Promise<AppSettings> {
        return this.#save({ type: "settings:search", ids, on }, now => withSearch(now, ids, on))
    }

    async #save(request: RuntimeRequest, choice: Choice): Promise<AppSettings> {
        const sent = ++this.#clock
        const saving = sendRuntimeMessage<AppSettings>(request)
        const over = () => (this.#choices = this.#choices.filter(other => other !== choice))
        this.#choices = [...this.#choices, choice]
        this.#saved = Promise.all([this.#saved, settledOrLate(saving).then(over)])
        try {
            const next = await saving
            this.#answer(next, sent)
            return next
        } finally {
            over()
        }
    }

    // One storage listener however many pages ask, so a change made elsewhere shows here too.
    listen(): () => void {
        if (this.#listeners === 0) {
            const onChanged = (changes: StorageChanges, area: string) => {
                if (area !== "local" || !(settingsKey in changes)) return
                this.set(settingsFromStored(changes[settingsKey]?.newValue))
            }
            browser.storage.onChanged.addListener(onChanged)
            this.#stopListening = () => browser.storage.onChanged.removeListener(onChanged)
        }
        this.#listeners += 1
        let stopped = false
        return () => {
            if (stopped) return
            stopped = true
            this.#listeners -= 1
            if (this.#listeners === 0) {
                this.#stopListening?.()
                this.#stopListening = null
            }
        }
    }
}

export const settingsStore = new SettingsStore()
