import { createHash, randomUUID } from 'node:crypto'

import { readRepository, remoteName } from '@/ci/repository'
import type { AccessKey } from '@/posthog/access-key'
import {
    deliveries,
    newCaptureRequest,
    postBatch,
    RETRY_AFTER_MS,
    type BatchEvent,
    type CaptureRequest,
    type Delivery,
} from '@/posthog/capture'
import { posthogFile, type Credentials } from '@/posthog/credentials'
import { cloudIdentity, isCloudHost } from '@/posthog/identity'
import { detectInstallMethod, type InstallKind } from '@/updates/install-method'
import { VERSION } from '@/version'

import type { Mode } from './agent'
import { ciProject, detectCi, isRunningInCI } from './ci'
import type { Runtime } from './runtime'
import { workerInput } from './telemetry-worker'

// PostHog's own project, where posthog-cli release builds send their events too.
export const DEFAULT_TELEMETRY_TOKEN = 'sTMFPsFhdP1Ssg'

const ID_FILE = 'hog-telemetry-id'

interface QueuedEvent {
    event: string
    properties: Record<string, unknown>
    timestamp: string
}

interface Sender {
    distinctId: string
    installId: string
    // Every CI job of a project has the same install ID.
    sharedInstall: boolean
    identified: boolean
    properties: Record<string, unknown>
    options: Record<string, unknown>
}

function hashedId(prefix: string, parts: readonly string[]): string {
    return `${prefix}_${createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32)}`
}

function batchEvent(sender: Sender, { event, properties, timestamp }: QueuedEvent): BatchEvent {
    return {
        event,
        uuid: randomUUID(),
        timestamp,
        distinct_id: sender.distinctId,
        properties: { ...sender.properties, ...properties },
        options: sender.options,
    }
}

export interface SentEvent {
    delivery: Delivery
    identified: boolean
}

// Usage events for the PostHog team. They belong to the PostHog Cloud user whose key hog uses, and
// to a random install ID otherwise. Events carry no argument or option values and no error messages,
// only names, counts and error codes.
export class Telemetry {
    private readonly queue: QueuedEvent[] = []
    private enabled: boolean
    private loggedIn: AccessKey | undefined
    readonly invocationId = randomUUID()
    private installKind: Promise<InstallKind | null> | undefined
    commandName: string | undefined
    credentials: (() => Promise<Credentials>) | undefined
    // Properties for this run's usage event, which src/cli/ sends when the run ends. A command adds
    // them while it runs, so they go out even when it then fails.
    private readonly run: Record<string, unknown> = {}
    // Events other code still builds, such as the API tool library's, which must be queued before
    // the batch goes out.
    private readonly pending: (() => Promise<void>)[] = []

    constructor(
        private readonly runtime: Runtime,
        private readonly mode: Mode,
        enabled: boolean
    ) {
        this.enabled = enabled && runtime.telemetryToken !== undefined
    }

    get isEnabled(): boolean {
        return this.enabled
    }

    disable(): void {
        this.enabled = false
        this.queue.length = 0
    }

    capture(event: string, properties: Record<string, unknown> = {}): void {
        if (this.enabled) {
            this.queue.push(this.queued(event, properties))
        }
    }

    describeRun(properties: Record<string, unknown>): void {
        Object.assign(this.run, properties)
    }

    get runProperties(): Readonly<Record<string, unknown>> {
        return this.run
    }

    waitBeforeSending(task: () => Promise<void>): void {
        this.pending.push(task)
    }

    // The run logged in as `key`, so its events belong to that user, and so do the install ID's
    // earlier events, such as the ones a person sent before they had an account.
    loggedInAs(key: AccessKey): void {
        this.loggedIn = key
    }

    async flush(debug = false): Promise<void> {
        if (!this.enabled) {
            return
        }

        await Promise.all(this.pending.splice(0).map((task) => task()))

        if (this.queue.length === 0) {
            return
        }

        const sender = await this.sender()
        // Linking a shared ID would give every CI job of the project to whoever logged in.
        if (this.loggedIn && sender.identified && !sender.sharedInstall) {
            this.queue.unshift(this.queued('$identify', { $anon_distinct_id: sender.installId }))
        }

        const batch = this.queue.splice(0).map((queued) => batchEvent(sender, queued))
        // Attempt to send telemetry in the background, except if:
        //   1. we're in debug mode, where we need to print the result
        //   2. we're in CI where we can just take a bit longer to avoid the job being killed
        //
        // If attempting to send it in the background fails then let's just send it inline
        if (!debug && !isRunningInCI(this.runtime.env)) {
            const backgroundJobCreated = await this.runtime.sendTelemetryInBackground?.(
                workerInput(this.runtime.telemetryToken, batch)
            )

            if (backgroundJobCreated) {
                return
            }
        }

        await this.post(batch, debug)
    }

    // Sends one event a person asked hog to send, such as feedback, at once and outside the usage
    // queue. Unless it belongs to the person's PostHog user, it goes out under an ID of its own, with
    // no install ID or invocation ID: an earlier login can have linked the install ID to that user,
    // and this run's usage event pairs the invocation ID with the install ID.
    async send(event: string, properties: Record<string, unknown>, debug = false): Promise<SentEvent> {
        if (this.runtime.telemetryToken === undefined) {
            return { delivery: 'failed', identified: false }
        }

        const known = this.enabled ? await this.sender() : undefined
        const sender: Sender = known?.identified
            ? known
            : {
                  distinctId: randomUUID(),
                  installId: '',
                  sharedInstall: false,
                  identified: false,
                  properties: {
                      ...this.commonProperties(),
                      install_method: await this.installMethod(),
                      invocation_id: undefined,
                  },
                  options: { process_person_profile: false },
              }
        const batch = [batchEvent(sender, this.queued(event, properties))]
        const request = newCaptureRequest()
        let [delivery] = await this.post(batch, debug, request)
        if (delivery === 'retry') {
            await this.runtime.sleep(RETRY_AFTER_MS)
            ;[delivery] = await this.post(batch, debug, { ...request, attempt: request.attempt + 1 })
        }
        return { delivery: delivery!, identified: delivery === 'stored' && sender.identified }
    }

    private queued(event: string, properties: Record<string, unknown>): QueuedEvent {
        return { event, properties, timestamp: new Date(this.runtime.now()).toISOString() }
    }

    private async sender(): Promise<Sender> {
        const key = this.loggedIn ?? (await this.credentials?.().catch(() => undefined))?.key
        const identity = key ? await cloudIdentity(this.runtime, key) : undefined
        const projectId = await this.ciProjectId()
        const installId = projectId ?? (await this.installId())
        const workload = key?.workload && isCloudHost(key.host) ? key.workload : undefined
        // Each CI run is a new machine, and the hash keeps the repository ID out of the event.
        const workloadId = key && workload && hashedId('workload', [key.host, workload.provider, workload.subject])
        const groups = Object.fromEntries(
            Object.entries({
                organization: identity?.organization ?? workload?.organization,
                project: identity?.project,
            }).filter(([, key]) => key !== undefined)
        )

        return {
            distinctId: identity?.distinctId ?? workloadId ?? installId,
            installId,
            sharedInstall: projectId !== undefined,
            identified: identity?.distinctId !== undefined,
            properties: {
                ...this.commonProperties(),
                install_method: await this.installMethod(),
                install_id: installId,
                // A self-hosted project ID means nothing in PostHog Cloud and would tie the install to that instance.
                env_id: key && isCloudHost(key.host) ? key.projectId : null,
                credential_type: key?.status().kind ?? null,
                ...(workload ? { workload_provider: workload.provider } : {}),
                ...(Object.keys(groups).length > 0 ? { $groups: groups } : {}),
            },
            options: identity?.distinctId ? {} : { process_person_profile: false },
        }
    }

    private async post(batch: BatchEvent[], debug: boolean, request?: CaptureRequest): Promise<Delivery[]> {
        const token = this.runtime.telemetryToken
        if (token === undefined) {
            return batch.map(() => 'failed')
        }
        try {
            const response = await postBatch(this.runtime.fetch, token, batch, request)
            const results = await deliveries(response, batch)
            if (debug) {
                const stored = results.filter((result) => result === 'stored').length
                this.runtime.writeStderr(
                    `[debug] telemetry: sent ${batch.length} events, ${response.status}, ${stored} stored\n`
                )
            }
            return results
        } catch (error) {
            if (debug) {
                this.runtime.writeStderr(
                    `[debug] telemetry: not sent: ${error instanceof Error ? error.message : error}\n`
                )
            }
            return batch.map(() => 'failed')
        }
    }

    private commonProperties(): Record<string, unknown> {
        const env = this.runtime.env
        const ci = detectCi(env)
        return {
            $lib: 'hog',
            $lib_version: VERSION,
            cli: 'hog',
            cli_version: VERSION,
            invocation_id: this.invocationId,
            command_name: this.commandName,
            os: process.platform,
            arch: process.arch,
            runtime_version: process.versions.bun,
            is_ci: isRunningInCI(env),
            ci_provider: ci.provider,
            ci_runner: ci.runner,
            is_terminal: this.runtime.stdoutIsTTY,
            agent: this.mode.agent ?? null,
            output_format: this.mode.format,
        }
    }

    // Only the kind leaves the machine: the path can hold a user name or a project's folder.
    private installMethod(): Promise<InstallKind | null> {
        this.installKind ??= detectInstallMethod(this.runtime).then(
            (method) => method.kind,
            () => null
        )
        return this.installKind
    }

    // Each CI job can be a new machine, so there the install ID is a hash of the project the job builds.
    private async ciProjectId(): Promise<string | undefined> {
        const { env } = this.runtime
        if (!isRunningInCI(env)) {
            return undefined
        }
        const project = ciProject(env)
        if (project) {
            return hashedId('ci', project)
        }
        const repository = await readRepository(this.runtime).catch(() => undefined)
        const name = repository?.remote && remoteName(repository.remote)
        return name ? hashedId('ci', [detectCi(env).provider ?? 'unknown', name]) : undefined
    }

    // A random ID kept next to the credentials, so usage counts machines instead of runs. It says
    // nothing about the person. Without a home folder, each run counts on its own.
    private async installId(): Promise<string> {
        let path: string
        try {
            path = posthogFile(this.runtime, ID_FILE)
        } catch {
            return this.invocationId
        }
        try {
            const stored = (await this.runtime.readFile(path)).trim()
            if (stored) {
                return stored
            }
        } catch {
            // No ID yet.
        }
        const id = randomUUID()
        try {
            await this.runtime.writePrivateFile(path, `${id}\n`)
        } catch {
            return this.invocationId
        }
        return id
    }
}
