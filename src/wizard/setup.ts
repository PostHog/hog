import { longFlag } from '@/core/command'
import type { Context } from '@/core/context'
import { EXIT_USAGE, HogError } from '@/core/errors'
import { productLabel, type ProductId } from '@/setup/products'

import { findWizardCommand } from './manifest'
import { runWizard, type WizardRun } from './run'

export interface WizardSetup extends WizardRun {
    // The Wizard command the run started, or undefined for the Wizard's own pick.
    wizardCommand: string | undefined
}

export interface PersonSetupOptions {
    products?: ProductId[]
    reason?: string
    reviewed?: boolean
    region?: string
}

// Options an agent passes with what it worked out from the conversation. The Wizard asks a person instead.
const AGENT_OPTIONS = ['reason', 'reviewed', 'region'] as const

// The Wizard's default run sets up product analytics, so that product has no command of its own.
function wizardCommandFor(product: ProductId | undefined): string | undefined {
    return product === 'product-analytics' ? undefined : product
}

// `hog setup` for a person at a terminal: the Wizard sets PostHog up, one product per run.
export async function setupWithWizard(
    ctx: Context,
    action: 'status' | undefined,
    options: PersonSetupOptions
): Promise<WizardSetup> {
    if (action === 'status') {
        throw new HogError(
            'setup_status_for_agents',
            '`hog setup status` shows the step a coding agent is on.',
            'Run `hog setup` to set up PostHog with the Wizard.',
            EXIT_USAGE
        )
    }

    const agentOption = AGENT_OPTIONS.find((name) => options[name] !== undefined && options[name] !== false)
    if (agentOption !== undefined) {
        throw new HogError(
            'setup_option_for_agents',
            `\`${longFlag(agentOption)}\` is for coding agents.`,
            'Run `hog setup` without it. The Wizard asks you for what it needs.',
            EXIT_USAGE
        )
    }

    const products = options.products ?? []
    if (products.length > 1) {
        throw new HogError(
            'wizard_one_product',
            'The Wizard sets up one product at a time.',
            `Run \`hog setup --products <id>\` for each one, or ask your coding agent to run \`hog setup --products ${products.join(',')}\`.`,
            EXIT_USAGE
        )
    }

    const [product] = products
    const wizardCommand = wizardCommandFor(product)
    const run = await runWizard(ctx, wizardCommand === undefined ? [] : [wizardCommand], (manifest) => {
        if (
            product !== undefined &&
            wizardCommand !== undefined &&
            findWizardCommand(manifest, wizardCommand) === undefined
        ) {
            throw new HogError(
                'wizard_has_no_product',
                `The Wizard can't set up ${productLabel(product)} yet.`,
                `Ask your coding agent to run \`hog setup --products ${product}\`.`,
                EXIT_USAGE
            )
        }
    })
    return { ...run, wizardCommand }
}
