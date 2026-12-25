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

    it("shows a choice at once and the old value again when its save fails, and still reports the failure", async () => {
        const store = await freshStore()
        store.set(stored({ autoAdd: true }))
        const seen: Array<boolean | undefined> = []
        const stop = $effect.root(() => {
            $effect(() => {
                seen.push(store.value?.autoAdd)
            })
        })
        flushSync()
        sendRuntimeMessage.mockRejectedValue(new Error("offline"))

        const saving = store.update({ autoAdd: false })
        flushSync()
        await expect(saving).rejects.toThrow("offline")
        flushSync()
        stop()

        expect(seen).toEqual([true, false, true])
    })

    it("shows a choice until its save is over, also when a read did not wait that long", async () => {
        const store = await freshStore()
        store.set(stored({ autoAdd: true }))
        vi.useFakeTimers()
        try {
            let answer!: (settings: AppSettings) => void
            sendRuntimeMessage
                .mockImplementationOnce(() => new Promise(resolve => (answer = resolve)))
                .mockResolvedValue(stored({ autoAdd: true }))
            const saving = store.update({ autoAdd: false })
            const read = store.read()
            await vi.advanceTimersByTimeAsync(12_000)
            store.set(await read)
            expect(store.value?.autoAdd).toBe(false)
            answer(stored({ autoAdd: false }))
            await saving
            expect(store.value?.autoAdd).toBe(false)
        } finally {
            vi.useRealTimers()
        }
    })

    it("does not let an answer that comes late put older settings over a newer save", async () => {
        const store = await freshStore()
        store.set(stored({ dailyGoal: 0, autoPauseDays: 0 }))
        let answerFirst!: (settings: AppSettings) => void
        sendRuntimeMessage
            .mockImplementationOnce(() => new Promise(resolve => (answerFirst = resolve)))
            .mockResolvedValueOnce(stored({ dailyGoal: 3, autoPauseDays: 4 }))
        const first = store.update({ dailyGoal: 3 })
        await store.update({ autoPauseDays: 4 })
        answerFirst(stored({ dailyGoal: 3, autoPauseDays: 0 }))
        await first
        expect(store.value).toMatchObject({ dailyGoal: 3, autoPauseDays: 4 })
    })

    it("does not let an answer put a setting back that another page changed since", async () => {
        const store = await freshStore()
        const stop = store.listen()
        await fakeBrowser.storage.local.set({ settings: { dailyGoal: 1 } })
        let answer!: (settings: AppSettings) => void
        sendRuntimeMessage.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)))
        const saving = store.update({ autoAdd: false })
        await fakeBrowser.storage.local.set({ settings: { dailyGoal: 1, autoAdd: false } })
        await fakeBrowser.storage.local.set({ settings: { dailyGoal: 8, autoAdd: true } })
        answer(stored({ dailyGoal: 1, autoAdd: false }))
        await saving
        stop()
        expect(store.value).toMatchObject({ dailyGoal: 8, autoAdd: true })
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
