import type { RuntimeRequest } from "../../runtime"
import type { ReadingStatus } from "./reading-status"

// The statuses a reader picks. "reading" takes the picked one off, which leaves what the reading itself says.
export type StatusChoice = Extract<ReadingStatus, "reading" | "on-hold" | "dropped" | "planning">

// On Hold is a mark of its own next to the stored status, and either can hide the other, so every choice sets both.
export function statusRequests(mangaId: string, choice: StatusChoice): RuntimeRequest[] {
    const status = choice === "dropped" || choice === "planning" ? choice : null
    return [
        { type: "library:hold", mangaId, onHold: choice === "on-hold" },
        { type: "library:status", mangaId, status }
    ]
}
