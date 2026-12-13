import { createHash } from 'node:crypto'

// Stops one chunk past the expected size, so a larger body fails the size check without being held whole.
export async function readAtMost(response: Response, limit: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = []
    let total = 0
    if (response.body) {
        for await (const chunk of response.body) {
            chunks.push(chunk)
            total += chunk.length
            if (total > limit) {
                break
            }
        }
    }
    return Buffer.concat(chunks, Math.min(total, limit + 1))
}

export function sha256(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex')
}
