// The login message quotes the reason, and Claude Code can drop the link from a message of 200 characters or more.
export const AGENT_REASON_LENGTH = 35

export function shortenReason(reason: string): string {
    const line = reason.replaceAll(/\s+/g, ' ')
    if (line.length <= AGENT_REASON_LENGTH) {
        return line
    }

    const lastSpace = line.lastIndexOf(' ', AGENT_REASON_LENGTH - 1)
    return `${line.slice(0, lastSpace > 0 ? lastSpace : AGENT_REASON_LENGTH - 1)}…`
}
