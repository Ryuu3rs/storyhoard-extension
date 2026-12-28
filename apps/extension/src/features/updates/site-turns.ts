// When each site was last asked. A turn is looked up and taken in one go, so no two askers get the same one.
export class SiteTurns {
    private readonly takenAt = new Map<string, number>()

    // How much of the pause since the last turn is left.
    left(key: string, pauseMs: number): number {
        const now = Date.now()
        const last = this.takenAt.get(key)
        if (last === undefined) return 0
        // A stamp ahead of the clock means the clock moved back, and costs one full pause at most.
        if (last > now) this.takenAt.set(key, now)
        return Math.max(0, Math.min(last, now) + pauseMs - now)
    }

    // The answer gives the turn back, for when nothing was sent after all.
    take(...keys: string[]): () => void {
        const now = Date.now()
        const before = keys.map(key => this.takenAt.get(key))
        for (const key of keys) this.takenAt.set(key, now)
        return () =>
            keys.forEach((key, i) => {
                if (this.takenAt.get(key) !== now) return
                if (before[i] === undefined) this.takenAt.delete(key)
                else this.takenAt.set(key, before[i])
            })
    }

    isLaterThan(other: SiteTurns, key: string): boolean {
        return (this.takenAt.get(key) ?? -Infinity) > (other.takenAt.get(key) ?? -Infinity)
    }
}
