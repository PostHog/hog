import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createApiToolLibrary } from '@posthog/sdk'

import { EXIT_FAILURE, EXIT_NEEDS_PERSON, EXIT_SUCCESS } from '@/core/errors'
import { runHog, telemetryReply, TEST_CREDENTIALS, type HogRun } from '@/testing'
import { VERSION } from '@/version'

import { SMALL_MAPPING } from '../../test/upload-hashes/fixtures'
import { detectCi } from './ci'
import { parseJsonOrUndefined } from './json'
import { WorkerInput } from './telemetry-worker'

const TELEMETRY = 'https://us.i.posthog.com/i/v1/analytics/events'
const ON = { telemetryToken: 'phc_test' }
const AGENT = { ...TEST_CREDENTIALS, CLAUDECODE: '1' }

function events(result: HogRun): {
    event: string
    uuid: string
    distinct_id: string
    timestamp: string
    properties: Record<string, any>
    options: Record<string, any>
}[] {
    return result.requests.filter((request) => request.url === TELEMETRY).flatMap((request: any) => request.body.batch)
}

describe('telemetry', () => {
    test('a command sends one usage event with option names and no values', async () => {
        const headers: Headers[] = []
        const result = await runHog(['endpoints', 'run', 'by-type', '--var', 'secret=hunter2'], {
            ...ON,
            env: AGENT,
            respond: (url, body, _authorization, sent) => {
                if (url !== TELEMETRY) {
                    return { status: 200, body: { columns: ['n'], results: [[1]] } }
                }
                headers.push(sent)
                return telemetryReply(body)
            },
        })
        expect(headers.map((sent) => [sent.get('authorization'), sent.get('posthog-sdk-info')])).toEqual([
            ['Bearer phc_test', `hog/${VERSION}`],
        ])
        expect(events(result)).toEqual([
            {
                event: 'posthog cli command run',
                uuid: expect.any(String),
                distinct_id: expect.any(String),
                timestamp: expect.any(String),
                options: { process_person_profile: false },
                properties: expect.objectContaining({
                    command_name: 'endpoints_run',
                    command_path: 'endpoints run',
                    success: true,
                    exit_code: EXIT_SUCCESS,
                    options: ['var'],
                    source: 'endpoint',
                    variable_count: 1,
                    env_id: null,
                    agent: 'claude-code',
                }),
            },
        ])
        expect(events(result)[0]!.properties).not.toHaveProperty('$process_person_profile')
        expect(JSON.stringify(result.requests.filter((request) => request.url === TELEMETRY))).not.toContain('hunter2')
    })

    test.each([
        ['stores', 'ok', 1],
        ['drops', 'drop', 0],
    ])('the --debug line counts the events capture %s', async (_name, answer, stored) => {
        const result = await runHog(['commands', '--debug'], {
            ...ON,
            env: AGENT,
            respond: (url, body) => (url === TELEMETRY ? telemetryReply(body, answer) : { status: 200, body: {} }),
        })
        expect(result.stderr).toContain(`[debug] telemetry: sent 1 events, 200, ${stored} stored`)
    })

    test.each([
        ['a query that starts with dashes', ['query', 'run', '--secret-customer query']],
        ['a value that starts with dashes', ['et', 'release', '--release-version', '--secret-customer']],
    ])('%s never reaches telemetry', async (_name, argv) => {
        const result = await runHog(argv, { ...ON, env: AGENT, respond: () => ({ status: 200, body: {} }) })
        expect(events(result).length).toBeGreaterThan(0)
        expect(JSON.stringify(events(result))).not.toContain('secret-customer')
    })

    test.each([
        ['homebrew', '/opt/homebrew/Cellar/hog/1.0.0/bin/hog', 'Cellar'],
        ['project', '/home/test/secret-customer-app/node_modules/@posthog/hog-linux-x64/bin/hog', 'secret-customer'],
    ])('the usage event says hog came from %s and leaves out where it lives', async (kind, execPath, privatePart) => {
        const result = await runHog(['commands'], {
            ...ON,
            env: AGENT,
            execPath,
            respond: () => ({ status: 200, body: {} }),
        })

        expect(events(result)).toEqual([
            expect.objectContaining({
                event: 'posthog cli command run',
                properties: expect.objectContaining({ install_method: kind }),
            }),
        ])
        expect(JSON.stringify(events(result))).not.toContain(privatePart)
    })

    test.each([
        ['with no identity cache', {}],
        // A broken cache must not fail the command.
        ['with a cache that is not an object', { '/home/test/.posthog/hog-telemetry-identity.json': 'null' }],
        ['with a broken cache entry', { '/home/test/.posthog/hog-telemetry-identity.json': '{"other": null}' }],
    ])(
        'a PostHog Cloud key ties events to its user and groups, and hog looks them up once, %s',
        async (_name, files) => {
            const cloud = { ...AGENT, HOG_HOST: 'https://us.posthog.com' }
            const respond = (url: string): { status: number; body: unknown } =>
                url.endsWith('/api/users/@me/')
                    ? { status: 200, body: { distinct_id: 'user-1', organization: { id: 'org-current' } } }
                    : url.endsWith('/api/projects/7/')
                      ? { status: 200, body: { uuid: 'project-uuid', organization: 'org-1' } }
                      : { status: 200, body: {} }
            const first = await runHog(['commands'], { ...ON, env: cloud, respond, files })
            const second = await runHog(['commands'], { ...ON, env: cloud, respond, files: first.files })

            for (const result of [first, second]) {
                const [event] = events(result)
                expect(event!.distinct_id).toBe('user-1')
                expect(event!.properties).toMatchObject({
                    env_id: '7',
                    $groups: { organization: 'org-1', project: 'project-uuid' },
                })
                expect(event!.properties).not.toHaveProperty('$process_person_profile')
                expect(event!.options).toEqual({})
            }
            expect(second.requests.filter((request) => request.url !== TELEMETRY)).toEqual([])
        }
    )

    test.each([
        [
            'an EU Cloud host in posthog.json gets the key',
            ['commands'],
            { host: 'https://eu.posthog.com' },
            ['https://eu.posthog.com'],
        ],
        [
            'a self-hosted host in posthog.json never gets the key',
            ['commands'],
            { host: 'https://posthog.corp.example' },
            [],
        ],
        [
            'hog config check, which runs on any posthog.json, reads it too',
            ['config', 'check'],
            { host: 'https://posthog.corp.example' },
            [],
        ],
        ['an invalid posthog.json sends no key', ['config', 'check'], '{ "host": ', []],
    ])(
        'telemetry looks up who a key without HOG_HOST belongs to only where posthog.json allows: %s',
        async (_name, argv, posthogJson, origins) => {
            const { HOG_HOST: _, ...noHost } = AGENT
            const respond = (url: string): { status: number; body: unknown } =>
                url.endsWith('/api/users/@me/')
                    ? { status: 200, body: { distinct_id: 'user-1', organization: { id: 'org-1' } } }
                    : { status: 200, body: {} }

            const result = await runHog(argv, {
                ...ON,
                env: noHost,
                respond,
                files: {
                    '/work/posthog.json': typeof posthogJson === 'string' ? posthogJson : JSON.stringify(posthogJson),
                },
            })

            const lookups = result.requests.map((request) => request.url).filter((url) => url !== TELEMETRY)
            expect([...new Set(lookups.map((url) => new URL(url).origin))]).toEqual(origins)
        }
    )

    test.each([
        [
            'a GitHub-hosted job',
            { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' },
            'github-actions',
            'github-hosted',
        ],
        [
            'a Blacksmith runner',
            { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted', BLACKSMITH_VM_ID: 'vm' },
            'github-actions',
            'blacksmith',
        ],
        ['a Depot runner', { GITHUB_ACTIONS: 'true', RUNNER_NAME: 'depot-abc123' }, 'github-actions', 'depot'],
        [
            'Depot CI, which looks like GitHub Actions too',
            { DEPOT_JOB_URL: 'https://depot.dev/x', GITHUB_ACTIONS: 'true' },
            'depot-ci',
            null,
        ],
        ['Harness, which also sets Drone variables', { HARNESS_BUILD_ID: '1', DRONE: 'true' }, 'harness', null],
        ['a Vercel build', { VERCEL: '1', CI: '1' }, 'vercel', null],
        ['a Vercel function, which is not CI', { VERCEL: '1' }, null, null],
        ['Cloudflare Workers Builds', { WORKERS_CI: '1' }, 'cloudflare-workers', null],
    ])('detects %s', (_name, env, provider, runner) => {
        expect(detectCi(env)).toEqual({ provider, runner })
    })

    test('the install ID stays the same across runs', async () => {
        const first = await runHog(['commands'], { ...ON, env: AGENT })
        const second = await runHog(['commands'], { ...ON, env: AGENT, files: first.files })
        expect(events(second)[0]!.distinct_id).toBe(events(first)[0]!.distinct_id)
        expect(first.files['/home/test/.posthog/hog-telemetry-id']).toBe(`${events(first)[0]!.distinct_id}\n`)
    })

    test.each([
        ['GitHub Actions', { GITHUB_ACTIONS: 'true', GITHUB_SERVER_URL: 'https://github.com' }, 'GITHUB_REPOSITORY_ID'],
        ['Vercel', { VERCEL: '1', CI: '1' }, 'VERCEL_PROJECT_ID'],
    ])('%s jobs of one project share an ID on fresh machines', async (_name, env, variable) => {
        const jobOf = async (project: string | undefined) => {
            const result = await runHog(['commands'], { ...ON, env: { ...AGENT, ...env, [variable]: project } })
            return events(result)[0]!
        }
        const [first, second, other, unnamed, unnamedAgain] = await Promise.all(
            ['project-one', 'project-one', 'project-two', undefined, undefined].map(jobOf)
        )

        expect(first!.distinct_id).toMatch(/^ci_[0-9a-f]{32}$/)
        expect(first!.properties.install_id).toBe(first!.distinct_id)
        expect(second!.distinct_id).toBe(first!.distinct_id)
        expect(other!.distinct_id).not.toBe(first!.distinct_id)
        expect(unnamedAgain!.distinct_id).not.toBe(unnamed!.distinct_id)
        expect(JSON.stringify(first)).not.toContain('project-one')
    })

    test('jobs of a provider that names no project share an ID by git remote, in any form it takes', async () => {
        const jobWith = async (remote: string) => {
            const result = await runHog(['commands'], {
                ...ON,
                env: { ...AGENT, CI: 'true', WORKERS_CI: '1' },
                files: { '/work/.git/config': `[remote "origin"]\n\turl = ${remote}\n` },
            })
            return events(result)[0]!
        }
        const https = await jobWith('https://x-access-token:SECRET@GitHub.com/example/shop.git')
        const ssh = await jobWith('git@github.com:example/shop')
        const other = await jobWith('https://github.com/example/blog.git')
        const otherCase = await jobWith('https://github.com/example/Shop.git')
        const onDisk = await jobWith('/workspace/repo')
        const onDiskElsewhere = await jobWith('/workspace/repo')

        expect(https.distinct_id).toMatch(/^ci_[0-9a-f]{32}$/)
        expect(ssh.distinct_id).toBe(https.distinct_id)
        expect(other.distinct_id).not.toBe(https.distinct_id)
        expect(otherCase.distinct_id).not.toBe(https.distinct_id)
        expect(onDiskElsewhere.distinct_id).not.toBe(onDisk.distinct_id)
        expect(JSON.stringify(https)).not.toMatch(/SECRET|shop/)
    })

    test.each([
        [
            'a run at a terminal or in an agent hands usage events to a background process',
            ['commands'],
            {},
            true,
            'background',
        ],
        ['a run in CI sends usage events itself', ['commands'], { GITHUB_ACTIONS: 'true' }, true, 'inline'],
        ['a run with --debug sends usage events itself', ['commands', '--debug'], {}, true, 'inline'],
        ['a run with --debug that fails to parse sends usage events itself', ['nope', '--debug'], {}, true, 'inline'],
        ['a run whose background process fails to start sends usage events itself', ['commands'], {}, false, 'inline'],
    ])('%s', async (_name, argv, env, started, expected) => {
        const background: string[] = []
        const result = await runHog(argv, {
            ...ON,
            env: { ...AGENT, ...env },
            respond: () => ({ status: 200, body: {} }),
            sendTelemetryInBackground: async (body) => {
                background.push(body)
                return started
            },
        })

        const handedOff = background.flatMap((body) => parseJsonOrUndefined(body, WorkerInput)?.batch ?? [])
        if (expected === 'background') {
            expect(handedOff).toEqual([expect.objectContaining({ event: 'posthog cli command run' })])
            expect(events(result)).toEqual([])
        } else {
            expect(events(result)).toEqual([expect.objectContaining({ event: 'posthog cli command run' })])
        }
    })

    test.each([
        ['HOG_NO_TELEMETRY', ['commands'], { HOG_NO_TELEMETRY: '1' }, {}],
        ['DO_NOT_TRACK', ['commands'], { DO_NOT_TRACK: '1' }, {}],
        ['--no-telemetry', ['commands', '--no-telemetry'], {}, {}],
        ['--no-telemetry on a usage error', ['nope', '--no-telemetry'], {}, {}],
        ['cli.telemetry in posthog.json', ['commands'], {}, { '/work/posthog.json': '{"cli":{"telemetry":false}}' }],
        ['cli.telemetry on a usage error', ['nope'], {}, { '/work/posthog.json': '{"cli":{"telemetry":false}}' }],
        [
            'cli.telemetry in a posthog.json with an unknown key',
            ['commands'],
            {},
            { '/work/posthog.json': '{"cli":{"telemetry":false},"newerSetting":1}' },
        ],
        ['DO_NOT_TRACK with a value hog does not know', ['commands'], { DO_NOT_TRACK: 'please' }, {}],
    ])('%s turns telemetry off', async (_name, argv, env, files) => {
        const result = await runHog(argv, { ...ON, env: { ...AGENT, ...env }, files })
        expect(events(result)).toEqual([])
        expect(result.files['/home/test/.posthog/hog-telemetry-id']).toBeUndefined()
    })

    test.each([
        ['a missing endpoint', 404, 'not_found', 'hog:endpoints get:not_found:404'],
        ['a key without the scope', 403, 'permission_denied', 'hog:endpoints get:permission_denied:403'],
    ])('%s sends its code and status, never the message', async (_name, status, code, fingerprint) => {
        const result = await runHog(['endpoints', 'get', 'missing'], {
            ...ON,
            env: AGENT,
            respond: (url) =>
                url === TELEMETRY
                    ? { status: 200, body: {} }
                    : { status, body: { type: 'invalid_request', code, detail: 'Private detail /Users/me/app' } },
        })

        const [exception, run] = events(result)
        expect(exception!.properties).toMatchObject({
            $exception_list: [{ type: code, value: code }],
            $exception_fingerprint: fingerprint,
            http_status: status,
        })
        expect(JSON.stringify(events(result))).not.toContain('Private detail')
        expect(run!.properties).toMatchObject({ success: false, error_code: code, exit_code: EXIT_FAILURE })
    })

    test.each([
        [
            'an OAuth refusal',
            { error: 'invalid_grant', error_description: 'Private detail' },
            { api_error_code: 'invalid_grant' },
        ],
        ['an answer whose error is no OAuth code', { error: 'Private detail /Users/me/app' }, {}],
    ])('a login that ends with %s sends the status and only a code', async (_name, body, details) => {
        const pending = {
            host: 'https://eu.posthog.com',
            deviceCode: 'device-code',
            userCode: 'BCDF-GHJK',
            url: 'https://eu.posthog.com/device?code=BCDF-GHJK',
            expiresAt: Date.UTC(2026, 0, 1) + 1_800_000,
            intervalSeconds: 5,
            scopes: ['openid'],
        }
        const result = await runHog(['auth', 'login', '--wait'], {
            ...ON,
            env: { CLAUDECODE: '1' },
            files: { '/home/test/.config/hog/pending-auth-login.json': JSON.stringify(pending) },
            respond: (url) => (url.endsWith('/oauth/token/') ? { status: 400, body } : { status: 200, body: {} }),
        })

        expect(result.exitCode).toBe(EXIT_FAILURE)
        expect(result.error()).toEqual({
            code: 'login_failed',
            message: 'PostHog rejected the login with HTTP 400.',
            hint: 'Run `hog auth login` to start again.',
            feedback: expect.any(String),
            http_status: 400,
            ...details,
        })
        expect(events(result)[0]!.properties).toMatchObject({
            $exception_fingerprint: 'hog:auth login:login_failed:400',
            http_status: 400,
            api_error_code: null,
            ...details,
        })
        expect(JSON.stringify(events(result))).not.toContain('Private detail')
    })

    test('a crash sends its stack with file names only, and never the message', async () => {
        const result = await runHog(['skills', 'list'], {
            ...ON,
            env: AGENT,
            skills: () => {
                throw new TypeError('Private detail /Users/me/app')
            },
            respond: () => ({ status: 200, body: {} }),
        })

        const [exception] = events(result)
        const [crash] = exception!.properties.$exception_list
        expect(crash).toMatchObject({ type: 'TypeError', value: 'internal_error', mechanism: { handled: false } })
        expect(crash.stacktrace.frames.at(-1)).toMatchObject({
            filename: 'telemetry.test.ts',
            lineno: expect.any(Number),
            in_app: true,
        })
        expect(crash.stacktrace.frames.map((frame: { filename: string }) => frame.filename).join()).not.toMatch(/[\\/]/)
        expect(exception!.properties).not.toHaveProperty('$exception_fingerprint')
        expect(JSON.stringify(events(result))).not.toContain('Private detail')
    })

    test('a posthog.json hog cannot parse stops the command, and telemetry still reports it', async () => {
        const result = await runHog(['endpoints', 'list'], {
            ...ON,
            env: AGENT,
            files: { '/work/posthog.json': '{"cli":' },
            respond: () => ({ status: 200, body: {} }),
        })
        expect(result.exitCode).toBe(EXIT_FAILURE)
        expect(events(result).map((event) => [event.event, event.properties.error_code])).toEqual([
            ['$exception', 'invalid_config'],
            ['posthog cli command run', 'invalid_config'],
        ])
    })

    test.each([
        [
            'a missing login',
            ['et', 'release', '--release-name', 'app', '--release-version', '1'],
            {},
            'not_authenticated',
            EXIT_NEEDS_PERSON,
        ],
        ['a region only a person can pick', ['auth', 'login'], {}, 'region_required', EXIT_NEEDS_PERSON],
        [
            'a destructive tool without --confirm',
            ['api', 'call', 'delete-feature-flag', '{"id":1}'],
            TEST_CREDENTIALS,
            'needs_confirmation',
            EXIT_FAILURE,
        ],
        [
            'a push without --yes',
            ['endpoints', 'push', 'new.yaml'],
            TEST_CREDENTIALS,
            'confirmation_required',
            EXIT_FAILURE,
        ],
    ])('%s sends its code with the usage event, and no exception', async (_name, argv, credentials, code, exitCode) => {
        const result = await runHog(argv, {
            ...ON,
            env: { ...credentials, CLAUDECODE: '1' },
            files: { '/work/new.yaml': 'name: new\nquery: SELECT 1\n' },
            apiTools: createApiToolLibrary,
            respond: () => ({ status: 200, body: { results: [], next: null } }),
        })

        expect(result.exitCode).toBe(exitCode)
        expect(events(result).map((event) => [event.event, event.properties.error_code])).toEqual([
            ['posthog cli command run', code],
        ])
    })

    test('an upload sends the posthog-cli upload events', async () => {
        const folder = mkdtempSync(join(tmpdir(), 'hog-telemetry-'))
        writeFileSync(join(folder, 'mapping.txt'), SMALL_MAPPING)
        const result = await runHog(
            ['et', 'upload', 'mapping.txt', '--map-id', 'map-1', '--release-name', 'app', '--release-version', '1'],
            {
                ...ON,
                env: AGENT,
                cwd: folder,
                useDisk: true,
                respond: (url) => {
                    if (url.includes('/releases/hash/')) {
                        return { status: 200, body: { id: 'release-1', hash_id: 'h', version: '1', project: 'app' } }
                    }
                    return url.endsWith('/bulk_check_upload/')
                        ? { status: 200, body: { chunk_ids_to_upload: [] } }
                        : { status: 200, body: {} }
                },
            }
        )
        expect(result.exitCode).toBe(EXIT_SUCCESS)
        const uploads = events(result).filter((event) => event.event.startsWith('error_tracking_cli'))
        expect(uploads.map((event) => [event.event, event.properties.type, event.properties.file_count])).toEqual([
            ['error_tracking_cli_sourcemaps_upload_started', 'proguard', 1],
            ['error_tracking_cli_sourcemaps_upload_finished', 'proguard', 1],
        ])
        expect(uploads[1]!.properties).toMatchObject({ success: true, skipped_already_present: 1, uploaded: 0 })
    })

    test('a command that needs no credentials never opens the keychain for telemetry', async () => {
        let keychainReads = 0
        const result = await runHog(['commands'], {
            ...ON,
            env: { CLAUDECODE: '1' },
            files: {
                '/home/test/.config/hog/settings.json': JSON.stringify({
                    logins: {
                        'https://us.posthog.com': {
                            store: 'keychain',
                            type: 'personal_api_key',
                            projectId: '1',
                            host: 'https://us.posthog.com',
                        },
                    },
                    host: 'https://us.posthog.com',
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
            respond: () => ({ status: 200, body: {} }),
        })

        expect(result.exitCode).toBe(EXIT_SUCCESS)
        expect(events(result).length).toBeGreaterThan(0)
        expect(keychainReads).toBe(0)
    })
})
