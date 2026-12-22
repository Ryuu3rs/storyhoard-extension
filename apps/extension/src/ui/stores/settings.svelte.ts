import { sendRuntimeMessage } from "../../runtime"
import { settingsFromStored, settingsKey, type AppSettings } from "../../settings"
import { settledOrLate } from "../settled"

type StorageChanges = Record<string, { newValue?: unknown }>

class SettingsStore {
    value = $state<AppSettings | undefined>()
    // Changes heard so far, and when the saves made here are over.
    #changes = 0
    #saved: Promise<unknown> = Promise.resolve()
    #listeners = 0
    #stopListening: (() => void) | null = null

    set(next: AppSettings): void {
        this.value = next
    }

    // The stored settings, read again when they changed on the way, so an answer never undoes a newer choice.
    async read(): Promise<AppSettings> {
        for (;;) {
            await this.#saved
            const changes = this.#changes
            const next = await sendRuntimeMessage<AppSettings>({ type: "settings:get" })
            if (changes === this.#changes) return next
        }
    }

    // A failed save hands controls a fresh copy of the last known value, so a toggle the user flipped
    // springs back to what is really stored.
    async update(patch: Partial<AppSettings>): Promise<AppSettings> {
        const saving = sendRuntimeMessage<AppSettings>({ type: "settings:update", settings: patch })
        this.#changes += 1
        this.#saved = Promise.all([this.#saved, settledOrLate(saving)])
        try {
            const next = await saving
            this.value = next
            return next
        } catch (cause) {
            if (this.value) this.value = { ...this.value }
            throw cause
        }
    }

    // One storage listener however many pages ask, so a change made elsewhere shows here too.
    listen(): () => void {
        if (this.#listeners === 0) {
            const onChanged = (changes: StorageChanges, area: string) => {
                if (area !== "local" || !(settingsKey in changes)) return
                this.#changes += 1
                this.value = settingsFromStored(changes[settingsKey]?.newValue)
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
