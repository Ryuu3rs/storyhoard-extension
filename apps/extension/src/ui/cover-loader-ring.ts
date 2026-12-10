// The cover loader's ring: one wave packet travelling round a circle. Every loader on screen shares one
// animation frame loop, so the path is built once per frame however many covers are loading.
const POINTS = 120
export const RADIUS = 26
const AMPLITUDE = 7
const RIPPLES = 9
const PACKET_WIDTH = 0.7
const SPEED = 1.6

export function ring(time: number): string {
    const head = (time * SPEED) % (2 * Math.PI)
    let d = ""
    for (let i = 0; i <= POINTS; i += 1) {
        const angle = (i / POINTS) * 2 * Math.PI
        let gap = Math.abs(angle - head)
        gap = Math.min(gap, 2 * Math.PI - gap)
        const bump = Math.exp(-((gap / PACKET_WIDTH) ** 2))
        const r = RADIUS + AMPLITUDE * bump * Math.sin(RIPPLES * angle - time * 6)
        const x = 50 + r * Math.cos(angle)
        const y = 50 + r * Math.sin(angle)
        d += `${i === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`
    }
    return `${d}Z`
}

export const RESTING_RING = ring(0.6)

const listeners = new Set<(path: string) => void>()
let frame = 0
let start = 0
let current: string | undefined

function tick(now: number) {
    current = ring((now - start) / 1000)
    for (const listener of listeners) listener(current)
    frame = listeners.size > 0 ? requestAnimationFrame(tick) : 0
}

// Calls back with the ring's path every frame until the returned function is called. A loader that joins
// a running loop picks up the current path straight away.
export function followRing(listener: (path: string) => void): () => void {
    listeners.add(listener)
    if (frame === 0) {
        start = performance.now()
        current = undefined
        frame = requestAnimationFrame(tick)
    } else if (current !== undefined) {
        listener(current)
    }
    return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && frame !== 0) {
            cancelAnimationFrame(frame)
            frame = 0
        }
    }
}
