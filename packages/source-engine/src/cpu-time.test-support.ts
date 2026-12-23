type Usage = { user: number; system: number }
const node = globalThis as unknown as { process: { cpuUsage(): Usage } }

// Milliseconds of processor time this test process has used. A limit on how much work something takes is
// measured with this and not with a clock, which also counts the time other programs hold the processor.
export function cpuMs(): number {
    const { user, system } = node.process.cpuUsage()
    return (user + system) / 1000
}
