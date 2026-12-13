import { personAtTerminal } from '@/core/agent'
import { defineCommand } from '@/core/command'
import { EXIT_USAGE, HogError } from '@/core/errors'
import { escapeControls } from '@/core/output'

// The Wizard command a person typed, or undefined when the line starts with an option, such as
// `hog wizard --install-dir app`, and the Wizard picks what to set up.
function commandWord(words: readonly string[]): string | undefined {
    const [first] = words
    return first === undefined || first.startsWith('-') ? undefined : first
}

export default defineCommand({
    description: 'Set up PostHog with the Wizard, the setup agent for people at a terminal',
    args: {
        words: {
            description: 'A Wizard command, such as `error-tracking`, and its options. Without one, the Wizard picks',
            optional: true,
            variadic: true,
        },
    },
    passesUnknownOptions: true,
    writes: true,
    refusesCI: {
        reason: 'needs a person at a terminal',
        hint: 'Run `hog wizard` on your machine and commit what it writes. To let a CI job use hog, run `hog ci setup` on your machine.',
    },
    notes: [
        '`hog setup` starts the Wizard too when a person runs it. Coding agents get its step-by-step flow instead.',
        'hog downloads the latest Wizard the first time and after each release. Offline, the Wizard it downloaded last runs.',
    ].join('\n'),
    examples: ['hog wizard', 'hog wizard error-tracking'],

    async run({ args, ctx }) {
        if (!personAtTerminal(ctx.mode, ctx.runtime)) {
            throw new HogError(
                'wizard_needs_person',
                'The Wizard needs a person at a terminal.',
                'Run `hog setup` to set up PostHog step by step.',
                EXIT_USAGE
            )
        }

        const words = args.words ?? []
        const name = commandWord(words)
        const { AGENT_HINT, runWizard } = await import('@/wizard/run')
        const { findWizardCommand } = await import('@/wizard/manifest')
        const run = await runWizard(ctx, words, (manifest) => {
            if (name !== undefined && findWizardCommand(manifest, name) === undefined) {
                throw new HogError(
                    'unknown_wizard_command',
                    `The Wizard has no \`${escapeControls(name)}\` command.`,
                    `Run \`hog wizard\` to pick what to set up. ${AGENT_HINT}`,
                    EXIT_USAGE
                )
            }
        })
        return { ...run, wizardCommand: name }
    },

    // The Wizard drew its own screens, so hog adds nothing after them.
    human() {},

    exitCode: (result) => result.exitCode,

    telemetry: ({ result }) => ({
        wizard_version: result.wizardVersion,
        wizard_command: result.wizardCommand ?? 'default',
        wizard_exit_code: result.exitCode,
    }),
})
