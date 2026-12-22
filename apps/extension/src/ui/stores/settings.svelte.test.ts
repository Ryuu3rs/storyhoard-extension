import { fakeBrowser } from "wxt/testing"
import { flushSync } from "svelte"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { defaultSettings, getSettings, type AppSettings } from "../../settings"

const sendRuntimeMessage = vi.hoisted(() => vi.fn())
vi.mock("../../runtime", () => ({ sendRuntimeMessage }))
vi.stubGlobal("browser", fakeBrowser)

async function freshStore() {
    vi.resetModules()
    return (await import("./settings.svelte")).settingsStore
}

const stored = (patch: Partial<AppSettings>): AppSettings => ({ ...defaultSettings, ...patch })

beforeEach(async () => {
    fakeBrowser.reset()
    sendRuntimeMessage.mockReset()
})

describe("settings store", () => {
    it("holds nothing until set, then the value it was given", async () => {
        const store = await freshStore()
        expect(store.value).toBeUndefined()
        store.set(stored({ dailyGoal: 3 }))
        expect(store.value?.dailyGoal).toBe(3)
    })

    it("saves a patch and holds what the background saved", async () => {
        const store = await freshStore()
        store.set(stored({ dailyGoal: 0 }))
        sendRuntimeMessage.mockResolvedValue(stored({ dailyGoal: 5, autoAdd: false }))

        const result = await store.update({ dailyGoal: 5 })

        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "settings:update", settings: { dailyGoal: 5 } })
        expect(result.dailyGoal).toBe(5)
        expect(store.value?.dailyGoal).toBe(5)
        expect(store.value?.autoAdd).toBe(false)
    })

    it("keeps the old value as a fresh object when a save fails, and still reports the failure", async () => {
        const store = await freshStore()
        store.set(stored({ autoAdd: true }))
        const before = store.value
        const seen: Array<AppSettings | undefined> = []
        const stop = $effect.root(() => {
            $effect(() => {
                seen.push(store.value)
            })
        })
        flushSync()
        sendRuntimeMessage.mockRejectedValue(new Error("offline"))

        await expect(store.update({ autoAdd: false })).rejects.toThrow("offline")
        flushSync()
        stop()

        expect(store.value).not.toBe(before)
        expect(store.value?.autoAdd).toBe(true)
        expect(seen).toHaveLength(2)
    })

    it("follows the settings key in local storage while listening", async () => {
        const store = await freshStore()
        const stop = store.listen()

        await fakeBrowser.storage.local.set({ settings: { dailyGoal: 7, updateIntervalHours: 2 } })
        expect(store.value?.dailyGoal).toBe(7)
        expect(store.value?.autoAdd).toBe(defaultSettings.autoAdd)
        expect(store.value).toEqual(await getSettings())

        stop()
        await fakeBrowser.storage.local.set({ settings: { dailyGoal: 9 } })
        expect(store.value?.dailyGoal).toBe(7)
    })

    it("ignores other keys and other storage areas", async () => {
        const store = await freshStore()
        const stop = store.listen()
        await fakeBrowser.storage.local.set({ updateProgress: { running: true } })
        await fakeBrowser.storage.session.set({ settings: { dailyGoal: 4 } })
        stop()
        expect(store.value).toBeUndefined()
    })

    it("registers one storage listener however many pages listen", async () => {
        const store = await freshStore()
        const add = vi.spyOn(fakeBrowser.storage.onChanged, "addListener")
        const remove = vi.spyOn(fakeBrowser.storage.onChanged, "removeListener")

        const stopA = store.listen()
        const stopB = store.listen()
        expect(add).toHaveBeenCalledTimes(1)

        stopA()
        stopA()
        expect(remove).not.toHaveBeenCalled()
        await fakeBrowser.storage.local.set({ settings: { dailyGoal: 2 } })
        expect(store.value?.dailyGoal).toBe(2)

        stopB()
        expect(remove).toHaveBeenCalledTimes(1)
        const stopC = store.listen()
        expect(add).toHaveBeenCalledTimes(2)
        stopC()
    })

    it("reads the settings again when one was saved while the answer was on its way", async () => {
        const store = await freshStore()
        let answerOld!: (settings: AppSettings) => void
        sendRuntimeMessage
            .mockImplementationOnce(() => new Promise(resolve => (answerOld = resolve)))
            .mockResolvedValue(stored({ dailyGoal: 5 }))
        const read = store.read()
        await Promise.resolve()
        await store.update({ dailyGoal: 5 })
        answerOld(stored({ dailyGoal: 0 }))

        expect((await read).dailyGoal).toBe(5)
        expect(sendRuntimeMessage.mock.calls.map(([r]) => r.type)).toEqual([
            "settings:get",
            "settings:update",
            "settings:get"
        ])
    })

    it("waits for a save on its way before it reads, also for one that fails", async () => {
        const store = await freshStore()
        let failSave!: (cause: Error) => void
        sendRuntimeMessage
            .mockImplementationOnce(() => new Promise((_, reject) => (failSave = reject)))
            .mockResolvedValue(stored({ dailyGoal: 2 }))
        const save = store.update({ dailyGoal: 5 }).catch(() => "failed")
        const read = store.read()
        await new Promise(resolve => setTimeout(resolve, 5))
        expect(sendRuntimeMessage).toHaveBeenCalledTimes(1)
        failSave(new Error("no"))
        expect(await save).toBe("failed")
        expect((await read).dailyGoal).toBe(2)
    })

    it("reads the settings in the end when a save is never answered", async () => {
        const store = await freshStore()
        vi.useFakeTimers()
        try {
            sendRuntimeMessage
                .mockImplementationOnce(() => new Promise(() => undefined))
                .mockResolvedValue(stored({ dailyGoal: 2 }))
            void store.update({ dailyGoal: 5 })
            const read = store.read()
            await vi.advanceTimersByTimeAsync(60_000)
            expect((await read).dailyGoal).toBe(2)
        } finally {
            vi.useRealTimers()
        }
    })
})
