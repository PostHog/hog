export function uploadStalled(): Error {
    return new DOMException('The connection stopped moving data.', 'TimeoutError')
}

const ANSWER_BODY_TIMEOUT_MS = 30_000

// Sends a stream and gives up once no data moved for `silenceMs`, which is asked again after each chunk
// with the bytes sent so far. A slow upload can take any time, and a dead one fails soon.
export async function fetchWhileMoving(
    input: string | URL | Request,
    init: RequestInit,
    silenceMs: (sentBytes: number) => number
): Promise<Response> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const abortAfter = (ms: number): void => {
        clearTimeout(timer)
        timer = setTimeout(() => controller.abort(uploadStalled()), ms)
    }
    let sentBytes = 0
    const body = (init.body as ReadableStream<Uint8Array>).pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>(
            {
                transform(chunk, output) {
                    sentBytes += chunk.byteLength
                    abortAfter(silenceMs(sentBytes))
                    output.enqueue(chunk)
                },
            },
            undefined,
            // The stream reads no chunk ahead, so each one counts when the connection takes it.
            { highWaterMark: 0 }
        )
    )
    abortAfter(silenceMs(0))
    try {
        // Bun ends a request that is idle for 5 minutes, which can be shorter than `silenceMs`.
        const response = await fetch(input, { ...init, body, signal: controller.signal, timeout: false })
        // Unlike the answer's headers, its body can still stall. The timer must not keep hog running.
        abortAfter(ANSWER_BODY_TIMEOUT_MS)
        timer?.unref()
        return response
    } catch (error) {
        clearTimeout(timer)
        throw error
    }
}
