import { describe, expect, test } from 'bun:test'

import { EXIT_FAILURE, EXIT_SUCCESS, EXIT_USAGE } from '@/core/errors'
import { runHog, telemetryReply, TelemetryRequest, type HogRun } from '@/testing'

const TELEMETRY = 'https://us.i.posthog.com/i/v1/analytics/events'
const ON = { telemetryToken: 'phc_test' }
const AGENT = { CLAUDECODE: '1' }
const NOT_SENT = {
    code: 'feedback_not_sent',
    message: "hog couldn't send your feedback.",
    hint: 'Check your network connection, then run the command again.',
}
const REFUSED = {
    code: 'feedback_refused',
    message: "PostHog didn't accept your feedback, and sending it again won't change that.",
    hint: 'Open an issue at https://github.com/PostHog/hog/issues instead.',
}
const NOT_STORED = {
    code: 'feedback_not_sent',
    message: "PostHog couldn't store your feedback yet.",
    hint: 'Run the command again in a minute.',
}

function feedbackEvents(result: HogRun): { distinct_id: string; properties: Record<string, unknown> }[] {
    return result.requests
        .filter((request) => request.url === TELEMETRY)
        .flatMap((request: any) => request.body.batch)
        .filter((event: any) => event.event === 'cli feedback submitted')
}

describe('hog feedback', () => {
    test('sends a cli feedback event, with the first line as the summary', async () => {
        const result = await runHog(
            [
                'feedback',
                'hog query run cuts off long values\nA column with JSON in it ends after 40 characters.',
                '--sentiment',
                'negative',
                '--area',
                'hog query run',
                '--suggestion',
                'Wrap long values',
            ],
            { ...ON, env: AGENT, respond: (_url, body) => telemetryReply(body) }
        )

        expect(result.exitCode).toBe(EXIT_SUCCESS)
        expect(result.json()).toEqual({
            sent: true,
            dryRun: false,
            identified: false,
            type: 'cli',
            sentiment: 'negative',
            summary: 'hog query run cuts off long values',
            details: 'hog query run cuts off long values\nA column with JSON in it ends after 40 characters.',
        })
        expect(feedbackEvents(result)).toEqual([
            expect.objectContaining({
                properties: expect.objectContaining({
                    feedback_summary: 'hog query run cuts off long values',
                    feedback_details:
                        'hog query run cuts off long values\nA column with JSON in it ends after 40 characters.',
                    feedback_type: 'cli',
                    feedback_sentiment: 'negative',
                    feedback_product_area: 'hog query run',
                    feedback_suggested_improvement: 'Wrap long values',
                    cli: 'hog',
                    agent: 'claude-code',
                }),
            }),
        ])
    })

    test('sends feedback with telemetry off, without the install ID or the usage event', async () => {
        const result = await runHog(['feedback', 'The skills list is useful', '--no-telemetry'], {
            ...ON,
            env: AGENT,
            respond: (_url, body) => telemetryReply(body),
        })

        expect(result.exitCode).toBe(EXIT_SUCCESS)
        const events = result.requests.filter((request) => request.url === TELEMETRY).flatMap((r: any) => r.body.batch)
        expect(events.map((event: any) => event.event)).toEqual(['cli feedback submitted'])
        expect(events[0].properties).not.toHaveProperty('install_id')
        expect(events[0].properties).not.toHaveProperty('$groups')
        expect(result.files['/home/test/.posthog/hog-telemetry-id']).toBeUndefined()
    })

    test.each([
        ['telemetry on', []],
        ['telemetry off', ['--no-telemetry']],
    ])('anonymous feedback with %s shares no ID with the install or the usage event', async (_name, flags) => {
        const result = await runHog(['feedback', 'hog is slow to start', ...flags], {
            ...ON,
            env: AGENT,
            files: { '/home/test/.posthog/hog-telemetry-id': 'linked-install-id\n' },
            respond: (_url, body) => telemetryReply(body),
        })

        expect(result.exitCode).toBe(EXIT_SUCCESS)
        expect(result.json()).toMatchObject({ sent: true, identified: false })
        const events = result.requests.filter((request) => request.url === TELEMETRY).flatMap((r: any) => r.body.batch)
        const [feedback] = feedbackEvents(result)
        const usage = events.filter((event: any) => event.event !== 'cli feedback submitted')
        expect(feedback?.distinct_id).not.toBe('linked-install-id')
        expect(feedback?.properties).not.toHaveProperty('install_id')
        expect(feedback?.properties).not.toHaveProperty('invocation_id')
        for (const event of usage) {
            expect(event.distinct_id).not.toBe(feedback?.distinct_id)
            expect(event.properties.invocation_id).not.toBe(feedback?.distinct_id)
        }
    })

    test('feedback with telemetry off never opens the keychain', async () => {
        const host = 'https://us.posthog.com'
        let keychainReads = 0
        const result = await runHog(['feedback', 'hog is slow to start', '--no-telemetry'], {
            ...ON,
            env: AGENT,
            files: {
                '/home/test/.config/hog/settings.json': JSON.stringify({
                    logins: {
                        [host]: { '42': { store: 'keychain', type: 'personal_api_key', projectId: '42', host } },
                    },
                    host,
                }),
            },
            secrets: () => ({
                get: async () => {
                    keychainReads++
                    return null
                },
                set: async () => {},
                delete: async () => true,
            }),
            respond: (_url, body) => telemetryReply(body),
        })

        expect(result.exitCode).toBe(EXIT_SUCCESS)
        expect(keychainReads).toBe(0)
    })

    test('feedback from a stored login belongs to that PostHog user', async () => {
        const host = 'https://us.posthog.com'
        const result = await runHog(['feedback', 'hog is slow to start'], {
            ...ON,
            env: AGENT,
            files: {
                '/home/test/.config/hog/settings.json': JSON.stringify({
                    logins: {
                        [host]: { '42': { store: 'keychain', type: 'personal_api_key', projectId: '42', host } },
                    },
                    host,
                }),
            },
            keychain: { [`${host}#42`]: JSON.stringify({ apiKey: 'phx_secret' }) },
            respond: (url, body) =>
                url.endsWith('/api/users/@me/')
                    ? { status: 200, body: { distinct_id: 'user-distinct-id', organization: { id: 'org-1' } } }
                    : url.endsWith('/api/projects/42/')
                      ? { status: 200, body: { organization: 'org-1', uuid: 'project-uuid' } }
                      : telemetryReply(body),
        })

        expect(result.exitCode).toBe(EXIT_SUCCESS)
        expect(result.json()).toMatchObject({ sent: true, identified: true })
        expect(feedbackEvents(result)[0]?.distinct_id).toBe('user-distinct-id')
    })

    test('resends an event capture asks for again, as the same request', async () => {
        const attempts: { uuid: unknown; createdAt: string; requestId: string | null; attempt: string | null }[] = []
        const result = await runHog(['feedback', 'hog is slow to start'], {
            ...ON,
            env: AGENT,
            respond: (_url, body, _authorization, headers) => {
                const { created_at, batch } = TelemetryRequest.parse(body)
                if (batch[0]!.event !== 'cli feedback submitted') {
                    return telemetryReply(body)
                }
                attempts.push({
                    uuid: batch[0]!.uuid,
                    createdAt: created_at,
                    requestId: headers.get('posthog-request-id'),
                    attempt: headers.get('posthog-attempt'),
                })
                return telemetryReply(body, attempts.length === 1 ? 'retry' : 'ok')
            },
        })

        expect(result.exitCode).toBe(EXIT_SUCCESS)
        expect(result.json()).toMatchObject({ sent: true })
        expect(attempts).toHaveLength(2)
        expect(attempts[0]!.attempt).toBe('1')
        expect(attempts[1]).toEqual({ ...attempts[0]!, attempt: '2' })
    })

    test.each([
        ['answers with an error', () => ({ status: 503, body: {} }), NOT_SENT, 1],
        [
            'answers with a page that is not capture results',
            () => ({ status: 200, body: '<html></html>' }),
            NOT_SENT,
            1,
        ],
        ['drops the event', (_url: string, body: unknown) => telemetryReply(body, 'drop'), REFUSED, 1],
        ['is over quota', () => ({ status: 402, body: {} }), REFUSED, 1],
        [
            'asks for the event again after a resend',
            (_url: string, body: unknown) => telemetryReply(body, 'retry'),
            NOT_STORED,
            2,
        ],
    ])('fails when PostHog %s', async (_name, respond, expected, sends) => {
        const result = await runHog(['feedback', 'hog is slow to start'], { ...ON, env: AGENT, respond })

        expect(result.exitCode).toBe(EXIT_FAILURE)
        expect(result.error()).toMatchObject(expected)
        expect(feedbackEvents(result)).toHaveLength(sends)
    })

    test.each([
        ['no feedback', ['feedback'], 'missing_feedback'],
        ['feedback over the limit', ['feedback', 'x'.repeat(5001)], 'feedback_too_long'],
    ])('%s is a usage error and sends nothing', async (_name, argv, code) => {
        const result = await runHog(argv, { ...ON, env: AGENT, respond: () => ({ status: 200, body: {} }) })

        expect(result.exitCode).toBe(EXIT_USAGE)
        expect(result.error().code).toBe(code)
        expect(result.error().feedback).toBeUndefined()
        expect(feedbackEvents(result)).toEqual([])
    })

    test('a person at the terminal is asked for the feedback', async () => {
        const result = await runHog(['feedback'], {
            ...ON,
            stdoutIsTTY: true,
            answers: ['The login page is clear'],
            respond: (_url, body) => telemetryReply(body),
        })

        expect(result.exitCode).toBe(EXIT_SUCCESS)
        expect(result.stdout).toContain('Sent your feedback to the PostHog team')
        expect(feedbackEvents(result)[0]?.properties.feedback_summary).toBe('The login page is clear')
    })

    test('the terminal shows the question while it waits, and the command as done after', async () => {
        const result = await runHog(['feedback'], {
            ...ON,
            stdoutIsTTY: true,
            answers: ['The login page is clear'],
            respond: (_url, body) => telemetryReply(body),
        })

        expect(result.statuses).toEqual([
            { state: 'blocked', kind: 'question', app: 'hog', title: 'hog feedback', msg: expect.any(String) },
            { state: 'working', app: 'hog', title: 'hog feedback' },
            { state: 'done', app: 'hog', title: 'hog feedback' },
        ])
    })

    test('--dry-run sends nothing', async () => {
        const result = await runHog(['feedback', 'hog is slow to start', '--dry-run'], {
            ...ON,
            env: AGENT,
            respond: () => ({ status: 200, body: {} }),
        })

        expect(result.exitCode).toBe(EXIT_SUCCESS)
        expect(result.json()).toMatchObject({ sent: false, dryRun: true })
        expect(feedbackEvents(result)).toEqual([])
    })
})
