import { describe, expect, test } from 'bun:test'

import { EXIT_FAILURE, EXIT_NEEDS_PERSON, EXIT_SUCCESS, EXIT_USAGE, HogError } from '@/core/errors'
import type { Telemetry } from '@/core/telemetry'
import { ApiError } from '@/posthog/api'

import { captureFailure, captureRun } from './usage-events'

function sentBy(capture: (telemetry: Telemetry) => void): Record<string, any> {
    const sent: Record<string, any>[] = []
    const telemetry = { capture: (_event: string, properties: object) => sent.push(properties), runProperties: {} }
    capture(telemetry as unknown as Telemetry)
    return sent[0]!
}

function exceptionFor(error: HogError, cause: unknown): Record<string, any> {
    return sentBy((telemetry) => captureFailure(telemetry, 'endpoints list', error, cause))
}

describe('captureFailure', () => {
    test('a crash sends one frame per call, oldest first, without folders', () => {
        const crash = new TypeError('Private detail')
        crash.stack = [
            'TypeError: Private detail',
            '    at parse (C:\\Users\\me\\app\\node_modules\\zod\\parse.js:7:8)',
            '    at native',
            '    at load (/$bunfs/root/index-a1b2c3d4.js:9:10)',
            '    at /Users/me/hog/src/cli/index.ts:3:4',
        ].join('\n')

        const [exception] = exceptionFor(new HogError('internal_error', 'Private detail'), crash).$exception_list

        expect(exception.stacktrace.frames).toEqual([
            {
                platform: 'node:javascript',
                function: '<anonymous>',
                filename: 'index.ts',
                lineno: 3,
                colno: 4,
                in_app: true,
            },
            {
                platform: 'node:javascript',
                function: 'load',
                filename: 'hog',
                lineno: 9,
                colno: 10,
                in_app: true,
            },
            {
                platform: 'node:javascript',
                function: 'parse',
                filename: 'parse.js',
                lineno: 7,
                colno: 8,
                in_app: false,
            },
        ])
    })

    test("a request PostHog refused sends PostHog's error type, and groups by command and status", () => {
        const refused = new ApiError(400, 'invalid_input', 'Private detail', { type: 'validation_error' })

        expect(exceptionFor(refused, refused)).toMatchObject({
            $exception_fingerprint: 'hog:endpoints list:invalid_input:400',
            api_error_type: 'validation_error',
            http_status: 400,
        })
    })

    test('an error a command wrapped keeps the code PostHog gave', () => {
        const wrapped = new HogError('upload_failed', 'No.', undefined, EXIT_USAGE, {
            http_status: 403,
            api_error_code: 'permission_denied',
            errno: 'ECONNRESET',
        })

        expect(exceptionFor(wrapped, wrapped)).toMatchObject({
            http_status: 403,
            api_error_type: null,
            api_error_code: 'permission_denied',
            errno: 'ECONNRESET',
        })
    })
})

describe('captureRun', () => {
    const notLoggedIn = new HogError('not_authenticated', 'No.', undefined, EXIT_NEEDS_PERSON)

    test.each([
        ['a result that waits for a person', undefined, EXIT_NEEDS_PERSON, true],
        ['a result that reports a problem', undefined, EXIT_FAILURE, false],
        ['a failure that waits for a person', notLoggedIn, EXIT_NEEDS_PERSON, false],
    ])('%s under --no-fail', (_name, failure, resultCode, success) => {
        const run = sentBy((telemetry) =>
            captureRun(telemetry, { exitCode: resultCode }, { exitCode: EXIT_SUCCESS, failure, durationMs: 1 })
        )

        expect(run).toMatchObject({ exit_code: EXIT_SUCCESS, success })
    })
})
