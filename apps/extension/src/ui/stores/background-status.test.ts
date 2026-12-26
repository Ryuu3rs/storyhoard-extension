import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const sendMessage = vi.fn()
vi.stubGlobal("browser", { runtime: { sendMessage } })

async function fresh() {
    vi.resetModules()
    const runtime = await import("../../runtime")
    const { backgroundStatus, BACKGROUND_DOWN_NOTICE } = await import("./background-status.svelte")
    return { ...runtime, backgroundStatus, BACKGROUND_DOWN_NOTICE }
}

const NO_LISTENER = "Could not establish connection. Receiving end does not exist."

const MINUTE = 60_000

async function expectHeldAndDown(request: Promise<unknown>, status: { down: boolean }) {
    let settled = false
    void request.finally(() => (settled = true))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(status.down).toBe(true)
    expect(settled).toBe(false)
}

beforeEach(() => {
    sendMessage.mockReset()
})
afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
})

describe("a page that cannot reach the background", () => {
    it.each([
        ["Chromium and Firefox with no background listener", new Error(NO_LISTENER)],
        ["Firefox's plain error object", { message: NO_LISTENER }],
        [
            "Chromium when only another page heard it",
            new Error("The message port closed before a response was received.")
        ]
    ])("is down after %s", async (_name, error) => {
        vi.useFakeTimers()
        const { sendRuntimeMessage, BackgroundUnreachableError, backgroundStatus } = await fresh()
        sendMessage.mockImplementation(async () => {
            throw error
        })
        await expectHeldAndDown(sendRuntimeMessage({ type: "library:list" }), backgroundStatus)

        sendMessage.mockResolvedValue({ ok: true, data: [] })
        await vi.advanceTimersByTimeAsync(MINUTE)
        sendMessage.mockImplementation(async () => {
            throw error
        })
        await expect(sendRuntimeMessage({ type: "library:list" })).rejects.toBeInstanceOf(BackgroundUnreachableError)
        expect(backgroundStatus.down).toBe(true)
    })

    it("is down when nothing but another page answered (Firefox resolves undefined)", async () => {
        vi.useFakeTimers()
        const { sendRuntimeMessage, BackgroundUnreachableError, backgroundStatus } = await fresh()
        sendMessage.mockResolvedValue(undefined)
        await expectHeldAndDown(sendRuntimeMessage({ type: "library:list" }), backgroundStatus)

        sendMessage.mockResolvedValue({ ok: true, data: [] })
        await vi.advanceTimersByTimeAsync(MINUTE)
        sendMessage.mockResolvedValue(undefined)
        await expect(sendRuntimeMessage({ type: "library:list" })).rejects.toBeInstanceOf(BackgroundUnreachableError)
        expect(backgroundStatus.down).toBe(true)
    })

    it("holds a read that found nobody until an answer comes, so empty defaults are never shown", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockRejectedValueOnce(new Error(NO_LISTENER)).mockResolvedValue({ ok: true, data: ["a"] })

        const missed = sendRuntimeMessage({ type: "library:list" })
        await sendRuntimeMessage({ type: "settings:get" })
        await expect(missed).resolves.toEqual(["a"])
        expect(backgroundStatus.down).toBe(false)
    })

    it("asks again within half a second and shows no notice when the background is there by then", async () => {
        vi.useFakeTimers()
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockRejectedValue(new Error(NO_LISTENER))
        const list = sendRuntimeMessage({ type: "library:list" })
        await vi.advanceTimersByTimeAsync(200)
        expect(backgroundStatus.down).toBe(false)

        sendMessage.mockResolvedValue({ ok: true, data: ["a"] })
        await vi.advanceTimersByTimeAsync(300)
        await expect(list).resolves.toEqual(["a"])
        expect(backgroundStatus.down).toBe(false)
    })

    it("takes the notice away by itself when the background comes late", async () => {
        vi.useFakeTimers()
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockRejectedValue(new Error(NO_LISTENER))
        const list = sendRuntimeMessage({ type: "library:list" })
        await vi.advanceTimersByTimeAsync(20_000)
        expect(backgroundStatus.blocking).toBe(true)

        sendMessage.mockResolvedValue({ ok: true, data: ["a"] })
        await vi.advanceTimersByTimeAsync(MINUTE)
        await expect(list).resolves.toEqual(["a"])
        expect(backgroundStatus.down).toBe(false)
    })

    it("keeps the notice and asks ever more seldom while the background is broken", async () => {
        vi.useFakeTimers()
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockRejectedValue(new Error(NO_LISTENER))
        void sendRuntimeMessage({ type: "library:list" })
        await vi.advanceTimersByTimeAsync(60 * MINUTE)
        expect(backgroundStatus.blocking).toBe(true)
        const requests = sendMessage.mock.calls.map(([request]) => request)
        expect(requests.filter(({ type }) => type === "library:list")).toHaveLength(1)
        expect(requests.some(({ reopen }) => reopen)).toBe(false)

        sendMessage.mockClear()
        await vi.advanceTimersByTimeAsync(60 * MINUTE)
        expect(sendMessage.mock.calls.length).toBeGreaterThan(50)
        expect(sendMessage.mock.calls.length).toBeLessThanOrEqual(60)
    })

    it("asks again after a probe that was never answered, when a read is waiting", async () => {
        vi.useFakeTimers()
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockRejectedValueOnce(new Error(NO_LISTENER)).mockReturnValue(new Promise(() => undefined))
        const list = sendRuntimeMessage({ type: "library:list" })
        await vi.advanceTimersByTimeAsync(15_300)
        expect(backgroundStatus.blocking).toBe(true)

        sendMessage.mockResolvedValue({ ok: true, data: ["a"] })
        await vi.advanceTimersByTimeAsync(MINUTE)
        await expect(list).resolves.toEqual(["a"])
        expect(backgroundStatus.down).toBe(false)
    })

    it("sends a read again whose miss is heard only after another message was answered", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        let miss: (error: Error) => void = () => {}
        sendMessage
            .mockReturnValueOnce(new Promise((_resolve, reject) => (miss = reject)))
            .mockResolvedValue({ ok: true, data: ["a"] })
        const list = sendRuntimeMessage({ type: "library:list" })
        await sendRuntimeMessage({ type: "settings:get" })
        miss(new Error(NO_LISTENER))
        await expect(list).resolves.toEqual(["a"])
        expect(backgroundStatus.down).toBe(false)
    })

    it("sends a held read once more, not for ever, when the background answers only probes", async () => {
        vi.useFakeTimers()
        const { sendRuntimeMessage, BackgroundUnreachableError } = await fresh()
        sendMessage.mockImplementation(async ({ type }: { type: string }) => {
            if (type === "health:ping") return { ok: true, data: true }
            throw new Error(NO_LISTENER)
        })
        const outcome = sendRuntimeMessage({ type: "library:list" }).catch((error: unknown) => error)
        await vi.advanceTimersByTimeAsync(MINUTE)
        expect(await outcome).toBeInstanceOf(BackgroundUnreachableError)
        expect(sendMessage.mock.calls.filter(([{ type }]) => type === "library:list")).toHaveLength(2)
    })

    it("is down when the startup probe has no answer in time, and up again once it answers", async () => {
        vi.useFakeTimers()
        const { backgroundStatus } = await fresh()
        let answer: (value: unknown) => void = () => {}
        sendMessage.mockReturnValue(new Promise(resolve => (answer = resolve)))

        const checked = backgroundStatus.check(15_000)
        await vi.advanceTimersByTimeAsync(15_000)
        await checked
        expect(backgroundStatus.down).toBe(true)
        expect(sendMessage).toHaveBeenCalledWith({ type: "health:ping" })

        answer({ ok: true, data: {} })
        await vi.advanceTimersByTimeAsync(0)
        expect(backgroundStatus.down).toBe(false)
    })

    it("says the library is safe in plain words, with no long dashes", async () => {
        const { BACKGROUND_DOWN_NOTICE } = await fresh()
        expect(BACKGROUND_DOWN_NOTICE).toContain("Your library is safe")
        expect(BACKGROUND_DOWN_NOTICE).toContain("do not remove the extension")
        expect([...BACKGROUND_DOWN_NOTICE].some(char => char === "\u2013" || char === "\u2014")).toBe(false)
    })
})

describe("a page whose first messages are lost without a word", () => {
    const WRITE = { type: "settings:update", settings: {} } as const
    const sent = (type: string) => sendMessage.mock.calls.filter(([request]) => request.type === type).length
    const never = () => new Promise(() => undefined)

    // Loses every message sent before `from` ms, and answers the later ones at once.
    function losesUntil(from: number) {
        const start = Date.now()
        sendMessage.mockImplementation(({ type }: { type: string }) =>
            Date.now() - start < from ? never() : Promise.resolve({ ok: true, data: `${type} answered` })
        )
    }

    beforeEach(() => vi.useFakeTimers())

    it("asks for a read again and shows it, with no notice", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        losesUntil(200)
        void backgroundStatus.check()
        const list = sendRuntimeMessage({ type: "library:list" })
        for (let i = 0; i < 25; i++) {
            await vi.advanceTimersByTimeAsync(100)
            expect(backgroundStatus.down).toBe(false)
        }
        await expect(list).resolves.toBe("library:list answered")
        expect(sent("library:list")).toBe(2)
    })

    it("never sends a write without an answer twice, and never says that it failed", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        losesUntil(200)
        void backgroundStatus.check()
        const settled = vi.fn()
        void sendRuntimeMessage(WRITE).then(settled, settled)
        await vi.advanceTimersByTimeAsync(10 * MINUTE)
        expect(settled).not.toHaveBeenCalled()
        expect(sent("settings:update")).toBe(1)
        expect(backgroundStatus.down).toBe(false)
    })

    it("waits for a request the background works on for longer than 30 s", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockImplementation(
            ({ type }: { type: string }) =>
                new Promise(resolve =>
                    setTimeout(() => resolve({ ok: true, data: type }), type === "health:ping" ? 5 : 36_000)
                )
        )
        void backgroundStatus.check()
        const slow = Promise.all([sendRuntimeMessage(WRITE), sendRuntimeMessage({ type: "suggestions:continue" })])
        await vi.advanceTimersByTimeAsync(MINUTE)
        await expect(slow).resolves.toEqual(["settings:update", "suggestions:continue"])
        expect(sent("settings:update")).toBe(1)
    })

    it("gives a refused write up as not delivered after 30 s, and never sends it later", async () => {
        const { sendRuntimeMessage, BackgroundUnreachableError, readableError } = await fresh()
        vi.spyOn(console, "warn").mockImplementation(() => undefined)
        sendMessage.mockRejectedValue(new Error(NO_LISTENER))
        const saved = sendRuntimeMessage(WRITE).catch((error: unknown) => error)
        await vi.advanceTimersByTimeAsync(31_000)
        const error = await Promise.race([saved, "still waiting"])
        expect(error).toBeInstanceOf(BackgroundUnreachableError)
        expect(readableError(error, "Could not save.")).toBe("Could not save.")

        sendMessage.mockResolvedValue({ ok: true, data: "saved" })
        await vi.advanceTimersByTimeAsync(5 * MINUTE)
        expect(sent("settings:update")).toBe(1)
    })

    it("does not send a refused write after the computer slept", async () => {
        const { sendRuntimeMessage, BackgroundUnreachableError } = await fresh()
        sendMessage.mockRejectedValue(new Error(NO_LISTENER))
        const saved = sendRuntimeMessage(WRITE).catch((error: unknown) => error)
        await vi.advanceTimersByTimeAsync(100)
        vi.setSystemTime(Date.now() + 60 * MINUTE)
        sendMessage.mockResolvedValue({ ok: true, data: "saved" })
        await vi.advanceTimersByTimeAsync(MINUTE)
        expect(await saved).toBeInstanceOf(BackgroundUnreachableError)
        expect(sent("settings:update")).toBe(1)
    })

    it("does not send a refused write late when the clock was set back meanwhile", async () => {
        const { sendRuntimeMessage, BackgroundUnreachableError } = await fresh()
        sendMessage.mockRejectedValue(new Error(NO_LISTENER))
        const saved = sendRuntimeMessage(WRITE).catch((error: unknown) => error)
        await vi.advanceTimersByTimeAsync(100)
        vi.setSystemTime(Date.now() - 60 * MINUTE)
        await vi.advanceTimersByTimeAsync(31_000)
        expect(await Promise.race([saved, "still waiting"])).toBeInstanceOf(BackgroundUnreachableError)
        expect(sent("settings:update")).toBe(1)
    })

    it("never sends a refused write again in Firefox, whose worker may have died while answering it", async () => {
        vi.stubEnv("FIREFOX", "true")
        const { sendRuntimeMessage, BackgroundUnreachableError } = await fresh()
        sendMessage.mockRejectedValueOnce(new Error(NO_LISTENER)).mockRejectedValueOnce(new Error(NO_LISTENER))
        const saved = sendRuntimeMessage(WRITE).catch((error: unknown) => error)
        const list = sendRuntimeMessage({ type: "library:list" })
        sendMessage.mockResolvedValue({ ok: true, data: "answered" })
        await vi.advanceTimersByTimeAsync(MINUTE)
        expect(await saved).toBeInstanceOf(BackgroundUnreachableError)
        expect(sent("settings:update")).toBe(1)
        await expect(list).resolves.toBe("answered")
        expect(sent("library:list")).toBe(2)
    })

    it.each([WRITE, { type: "library:list" } as const])(
        "shows no notice for a refusal of $type heard after the first answer, as it is sent again",
        async request => {
            const { sendRuntimeMessage, backgroundStatus, onBackgroundReach } = await fresh()
            let refuse: (error: Error) => void = () => undefined
            sendMessage.mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)))
            const asked = sendRuntimeMessage(request)
            sendMessage.mockResolvedValue({ ok: true, data: "answered" })
            await backgroundStatus.check()
            const misses = vi.fn()
            onBackgroundReach(answered => !answered && misses())
            refuse(new Error(NO_LISTENER))
            await vi.advanceTimersByTimeAsync(1_000)
            await expect(asked).resolves.toBe("answered")
            expect(misses).not.toHaveBeenCalled()
            expect(sent(request.type)).toBe(2)
        }
    )

    it("sends a refused write once more, but not one that another page or a dying worker may have heard", async () => {
        const { sendRuntimeMessage, BackgroundUnreachableError, backgroundStatus } = await fresh()
        void backgroundStatus.check()
        sendMessage.mockRejectedValueOnce(new Error(NO_LISTENER))
        const refused = sendRuntimeMessage(WRITE)
        sendMessage.mockRejectedValueOnce(new Error("The message port closed before a response was received."))
        await expect(sendRuntimeMessage({ type: "library:clear" })).rejects.toBeInstanceOf(BackgroundUnreachableError)

        sendMessage.mockResolvedValue({ ok: true, data: "saved" })
        await vi.advanceTimersByTimeAsync(MINUTE)
        await expect(refused).resolves.toBe("saved")
        expect(sent("settings:update")).toBe(2)
        expect(sent("library:clear")).toBe(1)
    })

    it("sends nothing twice to a worker that answers everything after 4 s, and shows no notice", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockImplementation(
            ({ type }: { type: string }) =>
                new Promise(resolve => setTimeout(() => resolve({ ok: true, data: `${type} answered` }), 4_000))
        )
        void backgroundStatus.check()
        const answers = Promise.all([
            sendRuntimeMessage({ type: "library:list" }),
            sendRuntimeMessage({ type: "settings:get" }),
            sendRuntimeMessage(WRITE)
        ])
        for (let i = 0; i < 100; i++) {
            await vi.advanceTimersByTimeAsync(100)
            expect(backgroundStatus.down).toBe(false)
        }
        expect(await answers).toEqual(["library:list answered", "settings:get answered", "settings:update answered"])
        for (const type of ["library:list", "settings:get", "settings:update"]) expect(sent(type)).toBe(1)
        expect(sent("health:ping")).toBeLessThanOrEqual(4)
        await vi.advanceTimersByTimeAsync(MINUTE)
        expect(sent("settings:update")).toBe(1)
    })

    it.each(["an answer", "a refusal"])("keeps the second answer when the first message gets %s later", async late => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        let answerFirst: (said: unknown) => void = () => undefined
        let refuseFirst: (error: Error) => void = () => undefined
        sendMessage.mockReturnValueOnce(
            new Promise((resolve, reject) => {
                answerFirst = resolve
                refuseFirst = reject
            })
        )
        const list = sendRuntimeMessage({ type: "library:list" })
        sendMessage.mockResolvedValue({ ok: true, data: "newer" })
        void backgroundStatus.check()
        await vi.advanceTimersByTimeAsync(3_000)
        await expect(list).resolves.toBe("newer")

        if (late === "an answer") answerFirst({ ok: true, data: "older" })
        else refuseFirst(new Error(NO_LISTENER))
        await vi.advanceTimersByTimeAsync(MINUTE)
        await expect(list).resolves.toBe("newer")
        expect(backgroundStatus.down).toBe(false)
    })

    it("takes the first message's answer when it comes before the second one's", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        const after = (ms: number, data: string) =>
            new Promise(resolve => setTimeout(() => resolve({ ok: true, data }), ms))
        sendMessage.mockReturnValueOnce(after(3_000, "first")).mockResolvedValueOnce({ ok: true, data: true })
        sendMessage.mockReturnValue(after(9_000, "second"))
        const list = sendRuntimeMessage({ type: "library:list" })
        void backgroundStatus.check()
        await vi.advanceTimersByTimeAsync(3_100)
        expect(sent("library:list")).toBe(2)
        await expect(list).resolves.toBe("first")
    })

    it("shows the notice after 15 s and not sooner, and takes it away once a probe is answered", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        losesUntil(40_000)
        void backgroundStatus.check()
        const list = sendRuntimeMessage({ type: "library:list" })
        await vi.advanceTimersByTimeAsync(14_900)
        expect(backgroundStatus.down).toBe(false)
        await vi.advanceTimersByTimeAsync(200)
        expect(backgroundStatus.blocking).toBe(true)

        await vi.advanceTimersByTimeAsync(2 * MINUTE)
        await expect(list).resolves.toBe("library:list answered")
        expect(backgroundStatus.down).toBe(false)
    })
})

describe("a page whose background answers", () => {
    it("is not down, and passes the answer through", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockResolvedValue({ ok: true, data: ["a"] })

        await expect(sendRuntimeMessage({ type: "library:list" })).resolves.toEqual(["a"])
        expect(backgroundStatus.down).toBe(false)
    })

    it("is not down when a handler fails, and throws the handler's message", async () => {
        const { sendRuntimeMessage, BackgroundUnreachableError, backgroundStatus } = await fresh()
        sendMessage.mockResolvedValue({ ok: false, error: { code: "x", message: "nope" } })

        const error = await sendRuntimeMessage({ type: "library:list" }).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(Error)
        expect(error).not.toBeInstanceOf(BackgroundUnreachableError)
        expect((error as Error).message).toBe("nope")
        expect(backgroundStatus.down).toBe(false)
    })

    it("is not down for an unrelated send error, which is rethrown as it was", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        const other = new Error("Extension context invalidated.")
        sendMessage.mockImplementation(async () => {
            throw other
        })

        await expect(sendRuntimeMessage({ type: "library:list" })).rejects.toBe(other)
        expect(backgroundStatus.down).toBe(false)
    })

    it("never lets an older probe that failed late land over a newer one that answered", async () => {
        const { backgroundStatus } = await fresh()
        let failOld: (value: unknown) => void = () => {}
        sendMessage
            .mockReturnValueOnce(new Promise(resolve => (failOld = resolve)))
            .mockResolvedValueOnce({ ok: true, data: true })

        const older = backgroundStatus.check(15_000)
        await backgroundStatus.check(15_000)
        failOld({ ok: false, error: { code: "REQUEST_FAILED", message: "backing store" } })
        await older

        expect(backgroundStatus.down).toBe(false)
    })

    it("is not down when the startup probe answers in time", async () => {
        const { backgroundStatus } = await fresh()
        sendMessage.mockResolvedValue({ ok: true, data: {} })

        await backgroundStatus.check(15_000)
        expect(backgroundStatus.down).toBe(false)
    })
})

describe("reads repeated after they failed", () => {
    const DOWN = { ok: false, error: { code: "REQUEST_FAILED", message: "backing store" } }
    const HOUR = 60 * 60_000
    const pings = () => sendMessage.mock.calls.filter(([r]) => (r as { type: string }).type === "health:ping").length

    it("are not made while the library cannot be opened, and once each when it can", async () => {
        vi.useFakeTimers()
        const { backgroundStatus } = await fresh()
        sendMessage.mockResolvedValue(DOWN)
        const read = vi.fn(async () => true)
        const other = vi.fn(async () => true)
        const repeated = backgroundStatus.repeat([read, other])

        await vi.advanceTimersByTimeAsync(HOUR)
        expect(read).not.toHaveBeenCalled()
        expect(pings()).toBeGreaterThan(5)
        expect(pings()).toBeLessThan(150)

        sendMessage.mockResolvedValue({ ok: true, data: true })
        await vi.advanceTimersByTimeAsync(60_000)
        await repeated
        expect(read).toHaveBeenCalledTimes(1)
        expect(other).toHaveBeenCalledTimes(1)
    })

    it("are repeated alone when the others answered, and given up when they never do", async () => {
        vi.useFakeTimers()
        const { backgroundStatus } = await fresh()
        sendMessage.mockResolvedValue({ ok: true, data: true })
        const good = vi.fn(async () => true)
        const broken = vi.fn(async () => {
            throw new Error("bad row")
        })
        const repeated = backgroundStatus.repeat([good, broken])

        await vi.advanceTimersByTimeAsync(HOUR)
        await repeated
        expect(good).toHaveBeenCalledTimes(1)
        expect(broken).toHaveBeenCalledTimes(6)
    })

    it("send nothing when no read failed", async () => {
        vi.useFakeTimers()
        const { backgroundStatus } = await fresh()
        await backgroundStatus.repeat([])
        await vi.advanceTimersByTimeAsync(HOUR)
        expect(sendMessage).not.toHaveBeenCalled()
    })

    it("share one probe when several come at once, and one run when the same read fails again", async () => {
        vi.useFakeTimers()
        const { backgroundStatus } = await fresh()
        sendMessage.mockResolvedValue({ ok: true, data: true })
        const read = vi.fn(async () => true)
        const other = vi.fn(async () => true)
        const again = backgroundStatus.repeating(read)
        void again()
        void again()
        void backgroundStatus.repeating(other)()

        await vi.advanceTimersByTimeAsync(HOUR)
        expect(read).toHaveBeenCalledTimes(1)
        expect(other).toHaveBeenCalledTimes(1)
        expect(pings()).toBe(1)

        void again()
        await vi.advanceTimersByTimeAsync(HOUR)
        expect(read).toHaveBeenCalledTimes(2)
    })
})
