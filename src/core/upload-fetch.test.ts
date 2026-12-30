import { afterEach, expect, test } from 'bun:test'

import { fetchWhileMoving } from './upload-fetch'

const CHUNK = new Uint8Array(1000)
const CHUNKS = 8
const LIMIT_MS = 400

let server: ReturnType<typeof Bun.serve> | undefined

afterEach(() => server?.stop(true))

function listen(answer: (request: Request) => Promise<Response>): URL {
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: answer })
    return server.url
}

function body(chunkEveryMs: number): RequestInit {
    let sent = 0
    const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
            await Bun.sleep(chunkEveryMs)
            controller.enqueue(CHUNK)
            if (++sent === CHUNKS) {
                controller.close()
            }
        },
    })
    return { method: 'PUT', body: stream, headers: { 'Content-Length': String(CHUNK.length * CHUNKS) } }
}

test('an upload whose data keeps moving finishes, although it takes longer than the limit', async () => {
    const url = listen(async (request) => new Response(String((await request.arrayBuffer()).byteLength)))
    const startedAt = performance.now()

    const response = await fetchWhileMoving(url, body(100), () => LIMIT_MS)

    expect(await response.text()).toBe(String(CHUNK.length * CHUNKS))
    expect(performance.now() - startedAt).toBeGreaterThan(LIMIT_MS)
})

test('an upload that gets no answer fails once nothing moved for the limit of the bytes sent', async () => {
    const url = listen(() => new Promise(() => {}))
    const asked: number[] = []

    const upload = fetchWhileMoving(url, body(0), (sentBytes) => {
        asked.push(sentBytes)
        return LIMIT_MS
    })

    await expect(upload).rejects.toMatchObject({ name: 'TimeoutError', message: 'The connection stopped moving data.' })
    expect(asked[0]).toBe(0)
    expect(asked.at(-1)).toBe(CHUNK.length * CHUNKS)
})
