import { EXIT_USAGE, HogError } from '@/core/errors'
import { REGIONS, regionOf, type Host } from '@/posthog/host'
import { fallbackHost, readSettings } from '@/posthog/settings'

import { PRODUCT_IDS, productLabel } from '../products'
import type { Step } from '../setup-run'
import { SETUP_COMMAND } from '../state'

const COMMAND = `${SETUP_COMMAND} --reason "<what the project uses PostHog for>" --products <id,id>`

function instructions(region: string): string {
    return [
        "Don't ask the user what PostHog is for. Work it out from the conversation and the code.",
        `Run \`${COMMAND}\` with a short reason and the matching products in \`context.products\`.`,
        'If nothing points to a product, pass `--products product-analytics`.',
        region,
    ]
        .filter(Boolean)
        .join(' ')
}

function regionInstructions(named: Host | undefined, lastLogin: Host | undefined): string {
    if (named !== undefined) {
        return ''
    }
    return lastLogin === undefined
        ? 'hog logs in to US Cloud unless you add `--region eu`. Add it only if the user already asked for the EU. The login step tells you how to offer the other region.'
        : `hog logs in to ${lastLogin}, where the user last logged in with hog, unless you add \`--region us\` or \`--region eu\`. Add it only if the user already asked for the other region.`
}

export const purpose: Step = {
    isDone: async (run) => run.state !== undefined,

    summary: (run) => {
        const picked = (run.state?.products ?? []).map(productLabel)
        return picked.length > 0 ? `Picked ${picked.join(', ')}` : 'Said what PostHog is for'
    },

    async advance(run) {
        const { ctx, input } = run
        const named = await run.namedHost()
        const lastLogin = named === undefined ? fallbackHost(await readSettings(ctx.runtime)) : undefined
        const { reason, products, region } = input

        if (reason === undefined || products === undefined) {
            if ([reason, products, region].some((answer) => answer !== undefined)) {
                const missing = reason === undefined ? '--reason' : '--products'
                // Without the region, an agent that runs the suggested command logs in to the wrong cloud.
                const command = region === undefined ? COMMAND : `${COMMAND} --region ${region}`
                throw new HogError(
                    'setup_needs_answers',
                    `Pass ${missing} too.`,
                    `Run \`${command}\` with both. Product IDs: ${PRODUCT_IDS.join(', ')}.`,
                    EXIT_USAGE
                )
            }

            run.context.products = await run.productsContext()
            if (lastLogin !== undefined) {
                run.context.lastLoginHost = lastLogin
            }
            return {
                code: 'setup_needs_answers',
                next: {
                    kind: 'run',
                    command: COMMAND,
                    instructions: instructions(regionInstructions(named, lastLogin)),
                },
            }
        }

        const host = named ?? (region === undefined ? lastLogin : REGIONS[region]) ?? REGIONS.us
        const hostPicked =
            named !== undefined || region !== undefined ? undefined : lastLogin === undefined ? 'default' : 'last_login'
        run.state = {
            folder: run.scope.folder,
            startedAt: ctx.runtime.now(),
            reason,
            products,
            host,
            hostPicked,
            reads: [],
            completed: [],
        }

        // The reason is the one free text telemetry carries. The `--reason` help says so.
        ctx.telemetry.capture('hog setup started', { reason, products, region: regionOf(host) ?? null })
        await run.complete('purpose')

        return undefined
    },
}
