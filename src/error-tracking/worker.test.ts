import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HogError } from '@/core/errors'

import { Worker, WORKER_PROTOCOL, workerPath } from './worker'

const EXECUTABLE = 0o755

const RELEASED = { version: '1.2.3', date: '2026-01-01T00:00:00.000Z' }
const hello = (version: string, protocol = WORKER_PROTOCOL): string =>
    `echo '{"type":"hello","protocol":${protocol},"version":"${version}"}'; cat > /dev/null`

function program(script: string, folder = ''): string {
    const path = join(mkdtempSync(join(tmpdir(), 'hog-worker-test-')), folder, 'hog-worker')
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, `#!/bin/sh\n${script}\n`)
    chmodSync(path, EXECUTABLE)
    return path
}

// These fake workers are shell scripts, which Windows can't start as programs.
const withScriptWorker = test.skipIf(process.platform === 'win32')

const detect = (path: string): Promise<unknown> =>
    new Worker(path).detect(
        [{ path: '/build/a.js', bundle: true, composed: false, mapOnly: false, mapping: false, native: false }],
        undefined
    )

describe('starting hog-worker', () => {
    withScriptWorker.each([
        [
            'a worker from another release',
            hello('9.9.9', WORKER_PROTOCOL + 1),
            `speaks protocol ${WORKER_PROTOCOL + 1}`,
        ],
        ['a program that is not hog-worker', 'echo hello; cat > /dev/null', "didn't answer like hog-worker"],
    ])('refuses %s', async (_name, script, message) => {
        const failure = await detect(program(script)).catch((error: unknown) => error)

        expect(failure).toMatchObject({ code: 'worker_mismatch', message: expect.stringContaining(message) })
    })

    withScriptWorker('gives up on a worker that never answers', async () => {
        const failure = await new Worker(program('exec sleep 30')).check(100).catch((error: unknown) => error)

        expect(failure).toMatchObject({ code: 'worker_mismatch' })
    })

    test('names the path when the worker is not there', async () => {
        const path = join(tmpdir(), 'hog-worker-test-missing', 'hog-worker')

        const failure = await detect(path).catch((error: unknown) => error)

        expect(failure).toMatchObject({ code: 'worker_missing', message: expect.stringContaining(path) })
    })

    withScriptWorker.each([
        ['the same version', RELEASED.version, undefined],
        ['another version', '1.2.2', "isn't from this release of hog, 1.2.3"],
    ])('a released hog checks a worker of %s by its version', async (_name, version, message) => {
        const failure = await new Worker(program(hello(version)), RELEASED).check().catch((error: Error) => error)

        expect(failure?.message).toEqual(message === undefined ? undefined : expect.stringContaining(message))
    })

    withScriptWorker.each([
        ['Cellar/hog/1.2.3/bin', 'Run `brew upgrade hog`.'],
        ['lib/node_modules/@posthog/hog-linux-x64/bin', 'Run `npm install -g hog@latest`.'],
        ['bin', 'Run `hog upgrade`.'],
    ])('a mismatched worker under %s names the command of that install', async (folder, hint) => {
        const failure = await detect(program('echo hello; cat > /dev/null', folder)).catch((error: unknown) => error)

        expect(failure).toMatchObject({ hint: expect.stringContaining(hint) })
    })

    test('sends a person who runs it to hog', async () => {
        const path = workerPath({ isDevelopment: true, execPath: process.execPath, platform: process.platform })

        const run = Bun.spawn([path, '--help'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })

        expect(await run.exited).toBe(2)
        expect(await new Response(run.stdout).text()).toBe('')
        expect(await new Response(run.stderr).text()).toContain('Use hog instead')
    })
})

describe('a build file hog-worker could not handle', () => {
    withScriptWorker.each([
        ["ENOSPC: no space left on device, write '/build/a.js'", { errno: 'ENOSPC' }, 'Free up disk space'],
        ["/build/a.js: EACCES: permission denied, open '/tmp/0.bin'", { errno: 'EACCES' }, 'read and write'],
        ['/build/x: ESECRET: Chunk ID mismatch', undefined, 'Check the file'],
    ])('%s', async (message, details, hint) => {
        const greeting = JSON.stringify({ type: 'hello', protocol: WORKER_PROTOCOL, version: '1.0.0' })
        const answer = JSON.stringify({ ok: false, error: { code: 'failed', message } })
        const script = `cat <<'END'\n${greeting}\n${answer}\nEND\ncat > /dev/null`

        const failure = await detect(program(script)).catch((error: unknown) => error)

        expect(failure).toMatchObject({ code: 'build_file_failed', message, hint: expect.stringContaining(hint) })
        expect((failure as HogError).details).toEqual(details)
    })
})
