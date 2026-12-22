import { describe, expect, test } from 'bun:test'

import type { Context } from '@/core/context'
import { EXIT_FAILURE, HogError } from '@/core/errors'

import { withScopeHint } from './scope-hint'

// A command that never asked for credentials.
const NO_CREDENTIALS = {} as Context

function failure(code: string, status: number): HogError {
    return new HogError(code, 'No.', 'Its own hint.', EXIT_FAILURE, { http_status: status })
}

describe('withScopeHint', () => {
    test.each([
        ['a refusal a command wrapped', 'access_denied', 403, ['endpoint:read'], 'endpoint:read scope'],
        ['another failure with a 403', 'upload_failed', 403, ['endpoint:read'], 'Its own hint.'],
        ['a wrapped failure that is no 403', 'access_denied', 404, ['endpoint:read'], 'Its own hint.'],
        ['a command that declares no scopes', 'access_denied', 403, [], 'Its own hint.'],
    ])('%s', async (_name, code, status, scopes, hint) => {
        const error = (await withScopeHint(failure(code, status), scopes, NO_CREDENTIALS)) as HogError

        expect(error.code).toBe(code)
        expect(error.hint).toContain(hint)
    })
})
