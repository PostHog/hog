import { z } from 'zod'

import { CODING_AGENT_EXAMPLES, personAtTerminal } from '@/core/agent'
import { defineCommand, longFlag, type OptionSpec, type OptionValues } from '@/core/command'
import type { Context } from '@/core/context'
import { EXIT_NEEDS_PERSON, EXIT_SUCCESS, EXIT_USAGE, HogError } from '@/core/errors'
import { tlsVerificationOff } from '@/core/globals'
import { escapeControls, type Output } from '@/core/output'
import { parseOrThrow, type ParseFailure } from '@/core/schema'
import { REGION_IDS } from '@/posthog/host'
import { PRODUCT_IDS, productWords, ProductListSchema } from '@/setup/products'
import type { SetupResult } from '@/setup/result'
import type { WizardSetup } from '@/wizard/run'

const Reason = z
    .string()
    .trim()
    .min(1, { error: 'Pass a few words on what the user wants to use PostHog for.' })
    .max(1000, { error: 'Keep the reason under 1000 characters.' })

const PRODUCTS_HINT = `Pass product IDs separated by commas: ${PRODUCT_IDS.join(', ')}.`

const OPTIONS = {
    reason: {
        type: 'string',
        placeholder: 'text',
        parse: (raw: string, failure: ParseFailure) => parseOrThrow(Reason, raw, failure),
        description:
            'What the project uses PostHog for, from the conversation or the code. hog sends it to PostHog unless telemetry is off',
    },
    products: {
        type: 'string',
        placeholder: 'ids',
        parse: (raw: string, failure: ParseFailure) =>
            parseOrThrow(ProductListSchema, raw, { ...failure, hint: PRODUCTS_HINT }),
        description: `Product IDs that match the reason, separated by commas: ${PRODUCT_IDS.join(', ')}`,
    },
    region: {
        type: 'string',
        choices: REGION_IDS,
        placeholder: 'region',
        description:
            'Where PostHog hosts your data, when `posthog.json` has no host. Defaults to `us`. Pass `eu` when the user mentions the EU or data residency',
    },
    reviewed: {
        type: 'boolean',
        description:
            'You checked your changes against the install rules and fixed any that break one. Counts only once `hog setup` asks for the review',
    },
} as const satisfies Record<string, OptionSpec>

type SetupOptions = OptionValues<typeof OPTIONS>

const AGENT_LEADING_KEYS = ['step', 'status', 'code', 'next', 'done'] as const

function ranWizard(result: SetupResult | WizardSetup): result is WizardSetup {
    return 'wizardVersion' in result
}

// The steps are for agents and scripts, so `-o text` prints the same JSON. After the Wizard, hog adds
// nothing to its screens.
function printSteps({ result, out }: { result: SetupResult | WizardSetup; out: Output }): void {
    if (!ranWizard(result)) {
        const { skills } = result.context
        out.json(
            skills ? { ...result, context: { ...result.context, skills: skills.map((skill) => skill.id) } } : result,
            { first: AGENT_LEADING_KEYS }
        )
    }
}

const isSet = (value: unknown): boolean => value !== undefined && value !== false

// Options an agent passes with what it worked out from the conversation. The Wizard asks a person instead.
// `--region` is ignored instead of refused: the login tells the Wizard the region.
const AGENT_OPTIONS = ['reason', 'reviewed'] as const satisfies readonly (keyof typeof OPTIONS)[]

// `hog setup` for a person at a terminal: the Wizard sets PostHog up, one product per run. `words` start
// with products or a Wizard command, then the Wizard's options, as in `hog setup error-tracking --install-dir app`.
async function setupWithWizard(
    ctx: Context,
    next: boolean,
    words: readonly string[],
    options: SetupOptions
): Promise<WizardSetup> {
    if (!next) {
        throw new HogError(
            'setup_status_for_agents',
            '`hog setup status` shows the step a coding agent is on.',
            'Run `hog setup` to set up PostHog with the Wizard.',
            EXIT_USAGE
        )
    }
    const agentOption = AGENT_OPTIONS.find((name) => isSet(options[name]))
    if (agentOption !== undefined) {
        throw new HogError(
            'setup_option_for_agents',
            `\`${longFlag(agentOption)}\` is for coding agents.`,
            'Run `hog setup` without it. The Wizard asks you for what it needs.',
            EXIT_USAGE
        )
    }
    const { products = [], rest } = productWords(words, options.products)
    if (products.length > 1) {
        throw new HogError(
            'wizard_one_product',
            'The Wizard sets up one product at a time.',
            `Ask a coding agent, such as ${CODING_AGENT_EXAMPLES}, to run \`hog setup ${products.join(',')}\` in this folder. It sets up every product, including ones the Wizard doesn't cover.`,
            EXIT_USAGE
        )
    }
    const { requireLatestForSetup } = await import('@/updates/check')
    await requireLatestForSetup(ctx.runtime, 'setup', tlsVerificationOff(ctx.runtime.env, ctx.globals) !== undefined)
    const { runWizard } = await import('@/wizard/run')
    return runWizard(ctx, products[0], rest)
}

export default defineCommand({
    description: 'Set up PostHog in this folder: the Wizard for a person, one step at a time for a coding agent',
    args: {
        words: {
            description:
                'Product IDs, like `--products`, as in `error-tracking,logs`. `status` shows the current step and changes nothing. A person can pass a Wizard command and its options instead, as in `audit --install-dir app`',
            optional: true,
            variadic: true,
        },
    },
    options: OPTIONS,
    passesUnknownOptions: true,
    writes: true,
    refusesCI: {
        reason: 'sets up a folder with a person',
        hint: 'Run `hog setup` on your machine and commit what it writes. To let a CI job use hog, run `hog ci setup` on your machine.',
    },
    scopes: ['project:read', 'query:read'],
    notes: [
        'A person at a terminal gets the Wizard, the setup agent, which hog downloads and runs. `--products` with one product starts the Wizard for that product. `hog wizard`, `hog install` and `hog init` are the same command. The rest of this help is for coding agents and scripts, which get JSON.',
        '`hog setup` guides you through setting up PostHog step by step. It does the current step and keeps going until a step needs you or your agent. Its output names that step and what to do before you run it again.',
        '`hog setup status` shows the current step and changes nothing.',
        "In a folder that is already set up, `--products` adds those products: hog logs in to the project in posthog.json if it needs to, turns them on, and gives their skills. It doesn't install PostHog again.",
        'The setup belongs to the folder of the closest posthog.json, or to this folder when there is none, so each app in a monorepo has its own.',
        'An agent works out the answers from the conversation and the code, and passes them as options. It runs `hog setup` again only when a step stops.',
    ].join('\n'),
    examples: [
        'hog setup',
        'hog setup --reason "See where users drop off" --products product-analytics,session-replay',
        'hog setup --reason "Track errors in our EU app" --products error-tracking --region eu',
        'hog setup error-tracking',
        'hog setup --reviewed',
        'hog setup status',
    ],

    async run({ args, options, ctx }): Promise<SetupResult | WizardSetup> {
        const words = args.words ?? []
        const next = words[0] !== 'status'
        if (personAtTerminal(ctx.mode, ctx.runtime)) {
            return setupWithWizard(ctx, next, words, options)
        }

        const { products, rest } = productWords(next ? words : words.slice(1), options.products)
        if (rest.length > 0) {
            throw new HogError(
                'invalid_setup_command',
                `There is no \`hog setup ${escapeControls(words.join(' '))}\`.`,
                `Pass product IDs, as in \`hog setup error-tracking,logs\`: ${PRODUCT_IDS.join(', ')}. Run \`hog setup status\` to see where setup is.`,
                EXIT_USAGE
            )
        }
        if (!next && (products !== undefined || Object.values(options).some(isSet))) {
            throw new HogError(
                'setup_status_takes_no_options',
                '`hog setup status` takes no options.',
                'Run `hog setup` with the same options.',
                EXIT_USAGE
            )
        }

        const { requireLatestForSetup } = await import('@/updates/check')
        const hog = await requireLatestForSetup(
            ctx.runtime,
            next ? 'setup' : 'setup status',
            tlsVerificationOff(ctx.runtime.env, ctx.globals) !== undefined
        )

        const { runSetup } = await import('@/setup/run')
        return { ...(await runSetup(ctx, { next, ...options, products })), hog }
    },

    human: printSteps,
    agent: printSteps,

    // The agent does `run` and `read` itself, so only an approval waits on the person.
    exitCode: (result) => {
        if (ranWizard(result)) {
            return result.exitCode
        }
        return result.next.kind === 'wait' ? EXIT_NEEDS_PERSON : EXIT_SUCCESS
    },

    telemetry: ({ args, result }) =>
        ranWizard(result)
            ? {
                  setup_action: 'wizard',
                  wizard_version: result.wizardVersion,
                  wizard_command: result.wizardCommand ?? 'default',
                  wizard_exit_code: result.exitCode,
              }
            : {
                  setup_action: args.words?.[0] === 'status' ? 'status' : 'run',
                  setup_step: result.step,
                  setup_status: result.status,
                  setup_code: result.code,
              },
})
