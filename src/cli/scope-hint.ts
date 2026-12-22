import type { Context } from '@/core/context'
import { HogError } from '@/core/errors'
import { ApiError } from '@/posthog/api'
import { addToKeyHint, canStepUp, stepUpCommand, workloadScopesHint } from '@/posthog/scope-challenge'

import { httpStatus } from './errors'

// An access_denied failure is a request PostHog refused that a command wrapped, keeping the status in details.
function refusedByPostHog(error: unknown): error is HogError {
    return error instanceof ApiError || (error instanceof HogError && error.code === 'access_denied')
}

// A 403 without a step-up challenge names the scopes the command declares, which the API client doesn't know about.
export async function withScopeHint(
    error: unknown,
    scopes: readonly string[] | undefined,
    ctx: Context
): Promise<unknown> {
    if (!refusedByPostHog(error) || httpStatus(error) !== 403 || error.code === 'step_up_required' || !scopes?.length) {
        return error
    }
    const credentials = await ctx.requestedCredentials?.catch(() => undefined)
    if (credentials?.source === 'workload') {
        return error.withHint(workloadScopesHint(scopes))
    }
    if (credentials?.key.status().kind === 'personal_api_key') {
        return error.withHint(`${addToKeyHint(scopes)} Check that the key can access this project too.`)
    }
    if (!canStepUp(credentials)) {
        return error.withHint(
            `Check that your credentials have the ${scopes.join(', ')} scope and access to this project.`
        )
    }
    const { scopesNotCovered } = await import('@/posthog/scopes')
    const missing = scopesNotCovered(credentials?.key.status().scopes ?? [], scopes)
    return error.withHint(
        missing.length > 0
            ? `Run \`${stepUpCommand(missing, credentials?.key.host)}\` to add the scopes to your login, and check that you can access this project.`
            : 'Check that you can access this project.'
    )
}
