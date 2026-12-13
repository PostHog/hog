import { longFlag } from '@/core/command'
import type { Context } from '@/core/context'
import { EXIT_USAGE, HogError } from '@/core/errors'
import { escapeControls } from '@/core/output'
import { productLabel, type ProductId } from '@/setup/products'

import { findWizardCommand } from './manifest'
import { AGENT_HINT, runWizard, type WizardRun } from './run'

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

// The Wizard command in a command line, or undefined when it starts with an option, such as
// `--install-dir app`, and the Wizard picks what to set up.
function commandWord(args: readonly string[]): string | undefined {
    const [first] = args
    return first === undefined || first.startsWith('-') ? undefined : first
}

// `hog setup` for a person at a terminal: the Wizard sets PostHog up, one product per run. `words` are the
// Wizard's command and its options, as in `hog setup error-tracking --install-dir app`.
export async function setupWithWizard(
    ctx: Context,
    words: readonly string[],
    options: PersonSetupOptions
): Promise<WizardSetup> {
    if (words[0] === 'status') {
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
    const productCommand = wizardCommandFor(product)
    const args = productCommand === undefined ? [...words] : [productCommand, ...words]
    const command = commandWord(args)
    const run = await runWizard(ctx, args, (manifest) => {
        if (command === undefined || findWizardCommand(manifest, command) !== undefined) {
            return
        }
        throw product === undefined
            ? new HogError(
                  'unknown_wizard_command',
                  `The Wizard has no \`${escapeControls(command)}\` command.`,
                  `Run \`hog setup\` to pick what to set up. ${AGENT_HINT}`,
                  EXIT_USAGE
              )
            : new HogError(
                  'wizard_has_no_product',
                  `The Wizard can't set up ${productLabel(product)} yet.`,
                  `Ask your coding agent to run \`hog setup --products ${product}\`.`,
                  EXIT_USAGE
              )
    })
    return { ...run, wizardCommand: command }
}
