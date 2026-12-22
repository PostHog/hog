import type { ApiToolLibrary } from '@posthog/sdk'

import type { Runtime } from '@/core/runtime'
import type { Telemetry } from '@/core/telemetry'

import { mcpServerUrl, resolveCatalog, type ResolvedCatalog } from './api-catalog'
import type { FeatureFlags } from './feature-flags'
import { cloudRegion, type Host } from './host'

const TOOL_CALL_EVENT = '$mcp_tool_call'
const WORKSPACE_PROPERTIES = ['organization_id', 'project_id', 'project_uuid', 'project_name']

function withoutWorkspace(properties: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(properties).filter(([key]) => !WORKSPACE_PROPERTIES.includes(key)))
}

interface ApiToolsOptions {
    // The PostHog that gets the calls.
    host: Host
    refresh: boolean
    // What turned TLS verification off, if anything did.
    insecureTls: string | undefined
    debug: boolean
    // hog may ask the MCP server to run tools.
    remote: boolean
    featureFlags: FeatureFlags
    telemetry: Telemetry
}

// The tools `hog api` calls, with the catalog they came from.
export async function loadApiTools(
    runtime: Runtime,
    { host, refresh, insecureTls, debug, remote, featureFlags, telemetry }: ApiToolsOptions
): Promise<{ library: ApiToolLibrary; catalog: ResolvedCatalog }> {
    const catalog = await resolveCatalog(runtime, { host, refresh, insecureTls })
    // NOTE: `$mcp_tool_call` doesn't really fit, because hog runs no MCP session. It stays for
    // consistency: posthog-cli sends it for the same calls, and per-tool MCP analytics count those, so
    // hog keeps that data flowing as people move from posthog-cli. The MCP server sends the event for a call
    // it runs, so the library sends none for it.
    // Other library events, such as an experiment's health, carry data from PostHog's answers, so
    // only the tool call goes out. A self-hosted PostHog's organization and project mean nothing
    // in PostHog Cloud, so they stay out, as they do from hog's own events.
    const selfHosted = cloudRegion(host) === undefined
    // The MCP server records each call it runs, so a person who turned telemetry off never reaches it.
    const remoteUrl = remote && catalog.catalog ? mcpServerUrl(host, catalog.catalog) : undefined
    const library = await runtime.loadApiTools({
        ...(catalog.catalog ? { catalog: catalog.catalog } : {}),
        ...(remoteUrl ? { remote: { url: remoteUrl, host } } : {}),
        featureFlags: (keys) => featureFlags.values(keys),
        onEvent: (event, properties) => {
            if (event === TOOL_CALL_EVENT) {
                telemetry.capture(event, selfHosted ? withoutWorkspace(properties) : properties)
            }
        },
    })
    telemetry.waitBeforeSending(() => library.flush())
    if (debug) {
        describeCatalog(runtime, library, catalog, remoteUrl)
    }
    return { library, catalog }
}

function describeCatalog(
    runtime: Runtime,
    library: ApiToolLibrary,
    resolved: ResolvedCatalog,
    remoteUrl: string | undefined
): void {
    const status = library.catalog()
    const source =
        status.source === 'downloaded'
            ? `${status.tools} tools from the ${resolved.origin === 'network' ? 'downloaded' : 'saved'} catalog`
            : `the tools built into hog, because ${status.rejected ?? resolved.reason}`
    runtime.writeStderr(`[debug] api catalog: ${source}\n`)
    if (status.remote > 0) {
        runtime.writeStderr(`[debug] api catalog: ${status.remote} of the tools run on ${remoteUrl}\n`)
    }
    if (resolved.retryAfter !== null) {
        const when = new Date(resolved.retryAfter).toISOString()
        runtime.writeStderr(
            resolved.downloadSkipped
                ? `[debug] api catalog: skipped the download until ${when}, because the last one failed\n`
                : `[debug] api catalog: the download failed, so hog tries again after ${when}\n`
        )
    }
    for (const dropped of status.dropped) {
        const action = dropped.builtIn ? 'kept the built-in' : 'left out'
        runtime.writeStderr(`[debug] api catalog: ${action} ${dropped.name}, because ${dropped.reason}\n`)
    }
}
