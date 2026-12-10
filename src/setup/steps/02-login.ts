import {
    pendingResult,
    POLL_TIMEOUT_MS,
    refuseInCi,
    resumeApproval,
    reusablePending,
    runApproval,
    type ApprovalFlow,
    type ApprovalResult,
    type PendingResult,
} from '@/core/approval'
import type { Context } from '@/core/context'
import { EXIT_NEEDS_PERSON, EXIT_USAGE, HogError } from '@/core/errors'
import type { AccessKey } from '@/posthog/access-key'
import { KEYCHAIN_TIMEOUT_MS } from '@/posthog/credential-store/keychain'
import { CI_CREDENTIALS_HINT } from '@/posthog/credentials'
import { LOGIN_SCOPES, type PendingLogin } from '@/posthog/device-auth'
import { REGION_CHOICES, REGIONS, regionOf, sameHost, type Host } from '@/posthog/host'
import type { ProjectId } from '@/posthog/ids'
import { finishLogin } from '@/posthog/login/finish'
import { loginFlow, saveLogin } from '@/posthog/login/flow'
import type { OAuthLogin } from '@/posthog/oauth'

import { FALLBACK_PRODUCT, type ProductId } from '../products'
import type { Stop } from '../result'
import { completed, runNext, type SetupRun, type Step } from '../setup-run'
import { SETUP_COMMAND, updateState, type SetupState } from '../state'

function regionNote(host: Host, picked: SetupState['hostPicked'], named: boolean): string {
    const current = REGION_CHOICES.find((choice) => choice.value === regionOf(host))
    const other = REGION_CHOICES.find((choice) => choice.value !== current?.value)
    if (named || picked === undefined || !current || !other) {
        return ''
    }

    const where = picked === 'default' ? '' : ', where you last logged in'
    return `This uses PostHog ${current.label} (${current.hint})${where}. You need ${other.label} (${other.hint}) if your account is there, or if your data has to stay in ${other.value === 'eu' ? 'the EU' : 'the US'}.`
}

const RECORDING_NOTE = 'This also turns on session recording, which records what people do in this app.'
const DECLINE_NOTE = "If any of that isn't what you want, don't open the link. Tell me instead, and I'll change it."

const KEEP_REASON = `${SETUP_COMMAND} --no-telemetry`

function withoutReplay(picked: readonly ProductId[]): ProductId[] {
    const others = picked.filter((id) => id !== 'session-replay')
    return others.length > 0 ? others : [FALLBACK_PRODUCT]
}

function recordingPending(run: SetupRun): boolean {
    return (run.state?.products.includes('session-replay') ?? false) && !completed(run, 'project')
}

function withoutRecording(run: SetupRun): string | undefined {
    return recordingPending(run)
        ? `${SETUP_COMMAND} --products ${withoutReplay(run.state?.products ?? []).join(',')}`
        : undefined
}

function reasonPending(run: SetupRun): boolean {
    return run.state?.reasonNotice !== undefined && !completed(run, 'project')
}

function onOneLine(text: string): string {
    return text.replaceAll(/\s+/g, ' ')
}

function unsentReason(run: SetupRun): string | undefined {
    return run.state && reasonPending(run) && run.ctx.telemetry.isEnabled ? onOneLine(run.state.reason) : undefined
}

function userMessage(url: string, code: string | null, project: string, notes: readonly string[]): string {
    return [
        'To connect this app to PostHog, open this link:',
        url,
        code ? `Then approve the code ${code} on that page.` : '',
        "If you don't have a PostHog account yet, you can sign up on that page first.",
        project,
        ...notes,
        notes.length > 0 ? DECLINE_NOTE : '',
        "I'll carry on as soon as you approve it.",
    ]
        .filter(Boolean)
        .join('\n')
}

// An agent's tool call times out after a few minutes, so one `hog setup` waits this long at most and
// returns the same link for the agent to wait on again.
const AGENT_WAIT_MS = 90_000

// How long an agent keeps calling `hog setup` for one link before it hands the turn back to the person.
const KEEP_WAITING_MINUTES = 10

const AGENT_WAIT_SECONDS = AGENT_WAIT_MS / 1000
const AGENT_MAX_RUNS = Math.ceil((KEEP_WAITING_MINUTES * 60) / AGENT_WAIT_SECONDS)
// Stopping a run before it stores the tokens of its last poll loses a login PostHog already issued.
const AGENT_RUN_SECONDS = (AGENT_WAIT_MS + POLL_TIMEOUT_MS + KEYCHAIN_TIMEOUT_MS) / 1000

function waitingStop(run: SetupRun, pending: PendingResult, projectId: ProjectId | undefined, region: string): Stop {
    const { url, code, expiresAt, next } = pending
    const project = projectId === undefined ? '' : `Pick project ${projectId} on that page.`
    const leaveOutCommand = withoutRecording(run)
    const reason = unsentReason(run)
    const notes = [
        region,
        leaveOutCommand ? RECORDING_NOTE : '',
        reason === undefined ? '' : `This also sends PostHog the reason I gave for this setup: "${reason}"`,
    ].filter(Boolean)
    const changes = [
        region ? `If they ask for the other region, run \`${SETUP_COMMAND} --region <us|eu>\`` : '',
        leaveOutCommand ? `If they don't want session recording, run \`${leaveOutCommand}\`` : '',
        reason === undefined ? '' : `If they don't want hog to send the reason, run \`${KEEP_REASON}\``,
    ]
        .filter(Boolean)
        .map((change) => ` ${change} and send the new message.`)
        .join('')

    return {
        code: 'setup_login_pending',
        next: {
            kind: 'wait',
            command: next,
            url,
            code,
            expiresAt,
            waitSeconds: AGENT_WAIT_SECONDS,
            maxRunSeconds: AGENT_RUN_SECONDS,
            pollAfterSeconds: 0,
            maxRuns: AGENT_MAX_RUNS,
            message: userMessage(url, code, project, notes),
            instructions: `Send the user \`next.message\` as it is, in a message they see now. Keep \`next.url\` on a line of its own, exactly as given, so the user can open it. Never shorten it to the host or replace it with the code. Send it once. Don't send it again when a later run returns the same link. Then run \`${SETUP_COMMAND}\` at once, without waiting for the user to reply. Each run waits up to ${AGENT_WAIT_SECONDS} seconds for the approval, and goes on with setup as soon as the user approves. Its last request to PostHog and saving the login can take longer, so give each run ${AGENT_RUN_SECONDS} seconds before you stop it. If a run returns this same link, the user hasn't approved yet. Run \`${SETUP_COMMAND}\` again right away. Don't sleep between runs. After ${AGENT_MAX_RUNS} runs in a row that return this link, about ${KEEP_WAITING_MINUTES} minutes, end your turn with a message that asks the user to tell you once they have approved. When they tell you, run \`${SETUP_COMMAND}\` again.${changes}`,
            withoutRecording: leaveOutCommand,
            sendsReason: reason,
            withoutReason: reason === undefined ? undefined : KEEP_REASON,
        },
    }
}

function sameProducts(a: readonly ProductId[], b: readonly ProductId[]): boolean {
    return a.length === b.length && a.every((id) => b.includes(id))
}

// The person approves the message they were sent, and the agent may not send a new one. So only the command
// that message gives changes the picked products, and no run puts session replay or the reason back.
export async function applyDeclines(run: SetupRun): Promise<void> {
    const { ctx, input, state } = run
    const kept = withoutReplay(state?.products ?? [])
    const noRecording = recordingPending(run) && sameProducts(input.products ?? [], kept)
    const noReason = input.next && reasonPending(run) && !ctx.telemetry.isEnabled
    if (!noRecording && !noReason) {
        return
    }

    run.state = await updateState(
        ctx,
        run.scope,
        (current) =>
            current && {
                ...current,
                ...(noRecording ? { products: kept } : {}),
                ...(noReason ? { reasonNotice: undefined } : {}),
            }
    )
    run.loginMessageChanged = true
}

// Changes the state on disk, so a person who turned the reason down while this run waited keeps it here.
async function markReasonShown(run: SetupRun): Promise<void> {
    if (unsentReason(run) === undefined) {
        return
    }

    run.state = await updateState(run.ctx, run.scope, (state) =>
        state?.reasonNotice === 'due' ? { ...state, reasonNotice: 'shown' } : state
    )
}

// A person at a terminal approves a link that doesn't show an agent's reason, so their login doesn't send it.
async function sendReason(run: SetupRun): Promise<void> {
    const reason = unsentReason(run)
    if (reason === undefined || run.state?.reasonNotice !== 'shown' || run.ctx.prompts) {
        return
    }

    run.state = await updateState(run.ctx, run.scope, (state) => state && { ...state, reasonNotice: undefined })
    run.ctx.telemetry.capture('hog setup reason shared', { reason })
}

async function switchRegion(run: SetupRun, named: boolean): Promise<void> {
    const { region } = run.input
    const current = run.state?.host
    if (region === undefined || named || current === undefined || sameHost(REGIONS[region], current)) {
        return
    }

    run.state = await updateState(
        run.ctx,
        run.scope,
        (state) => state && { ...state, host: REGIONS[region], hostPicked: undefined }
    )
}

const REJECTED_HINT = `Don't install PostHog without the login, and don't write a placeholder token. Tell the user the login was rejected in the browser, so PostHog isn't set up, and that \`${SETUP_COMMAND}\` gives them a new link when they want to try again. Then end your turn.`

// An agent's first call gets the link, and its next call waits for that link. A person at the
// terminal waits in `runApproval`.
async function approve(
    ctx: Context,
    flow: ApprovalFlow<PendingLogin, OAuthLogin>
): Promise<ApprovalResult<OAuthLogin>> {
    const pending = ctx.prompts ? undefined : await reusablePending(ctx.runtime, flow, 0)
    if (!pending) {
        return runApproval(ctx, flow)
    }

    try {
        const { value } = await resumeApproval(ctx, { ...flow, maxWaitMs: AGENT_WAIT_MS })
        return { status: 'approved', value }
    } catch (error) {
        if (error instanceof HogError && error.code === 'login_still_pending') {
            return pendingResult(flow, pending)
        }
        if (error instanceof HogError && error.code === 'login_rejected') {
            throw new HogError(
                'setup_login_rejected',
                'The login was rejected in the browser.',
                REJECTED_HINT,
                EXIT_NEEDS_PERSON
            )
        }
        throw error
    }
}

// posthog.json comes with the repository, so a login to another project must not rename its project.
async function checkProject(run: SetupRun, key: AccessKey, expected: ProjectId | undefined): Promise<void> {
    if (expected === undefined || expected === key.projectId) {
        return
    }

    // The login works for its own project, so it stays saved.
    await saveLogin(run.ctx.runtime, key)
    throw new HogError(
        'setup_project_mismatch',
        `You approved project ${key.projectId}, but this folder uses project ${expected}.`,
        `Run \`${SETUP_COMMAND}\` and pick project ${expected} on the approval page. To set up project ${key.projectId} instead, first change \`"projectId"\` in \`posthog.json\` or \`HOG_PROJECT_ID\`.`,
        EXIT_USAGE
    )
}

export const login: Step = {
    isDone: async (run) => (await run.login()) !== undefined,

    summary: async (run) => {
        const { host, projectId } = await run.requireLogin()
        return `Logged in to ${host}, project ${projectId}`
    },

    async advance(run) {
        const { ctx } = run
        const named = (await run.namedHost()) !== undefined
        await switchRegion(run, named)
        const { host, projectId } = await run.target()
        const region = regionNote(host, run.state?.hostPicked, named)
        const identity = { command: SETUP_COMMAND, resume: SETUP_COMMAND, pendingName: run.scope.pendingName }
        const flow = loginFlow(ctx.runtime, host, LOGIN_SCOPES, { identity })

        if (!run.input.next) {
            const pending = await reusablePending(ctx.runtime, flow)
            return pending
                ? waitingStop(run, pendingResult(flow, pending), projectId, region)
                : runNext(
                      'setup_login_needed',
                      `Run \`${SETUP_COMMAND}\` to get a login link for ${host}, then send the user the message it returns.`
                  )
        }

        refuseInCi(ctx, SETUP_COMMAND, CI_CREDENTIALS_HINT)
        const waiting = run.loginMessageChanged && !ctx.prompts ? await reusablePending(ctx.runtime, flow) : undefined
        const approval = waiting ? pendingResult(flow, waiting) : await approve(ctx, flow)
        if (approval.status === 'pending') {
            await markReasonShown(run)
            return waitingStop(run, approval, projectId, region)
        }

        await checkProject(run, approval.value, projectId)
        const { config } = await finishLogin(ctx, approval.value)
        if (config.status === 'failed') {
            // Commands here pick the login from posthog.json, so setup can't go on without it.
            throw new HogError(
                'setup_config_unwritable',
                `You're logged in, but hog couldn't write ${config.path}: ${config.error ?? 'unknown error'}`,
                `Make ${run.scope.folder} writable, or add \`"host": "${host}"\` and \`"projectId": ${approval.value.projectId}\` to \`posthog.json\`. Then run \`${SETUP_COMMAND}\`.`
            )
        }

        await run.complete('login')
        await sendReason(run)

        return undefined
    },
}
