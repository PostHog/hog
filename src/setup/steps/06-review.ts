import type { SetupRun, Step } from '../setup-run'
import { SETUP_COMMAND } from '../state'
import { readCommand, RULES_READ } from './05-install'

const ACTION_FLAG = 'hog-setup-review-action'

async function actionHint(run: SetupRun): Promise<string> {
    if (!run.startedOn('install') || !run.state?.products.includes('product-analytics')) {
        return ''
    }

    const flags = await run.ctx.featureFlags.values([ACTION_FLAG]).catch(() => undefined)
    const variant = flags?.[ACTION_FLAG]
    if (variant !== 'control' && variant !== 'test') {
        return ''
    }

    run.ctx.telemetry.describeRun({ [`$feature/${ACTION_FLAG}`]: variant })
    return variant === 'test'
        ? " If the updated app is running, use the code to suggest one safe action the user can try now and name the event it should send. Don't send test events or wait for a reply."
        : ''
}

export const review: Step = {
    summary: () => 'Checked the changes against the install rules',

    async advance(run) {
        // Passed with the install, `--reviewed` would skip reading the rules again, so it counts only on
        // a run that starts here, after this step asked for it.
        const early = run.input.reviewed === true && !run.startedOn('review')

        if (run.input.reviewed === true && !early) {
            await run.complete('review')
            return undefined
        }

        return {
            code: 'setup_not_reviewed',
            next: {
                kind: 'read',
                read: [readCommand(RULES_READ)],
                command: `${SETUP_COMMAND} --reviewed`,
                instructions: `${early ? '`--reviewed` counts only after this step asks for it. ' : ''}Read the rules again and check your changes against each one. Fix any change that breaks a rule.${await actionHint(run)} Then run \`${SETUP_COMMAND} --reviewed\`.`,
            },
        }
    },
}
