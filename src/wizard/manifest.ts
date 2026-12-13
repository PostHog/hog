import { z } from 'zod'

import { HogError } from '@/core/errors'
import { parseJson } from '@/core/json'
import type { Runtime } from '@/core/runtime'
import { parseVersion } from '@/updates/version'

// The Wizard publishes its archive and this manifest with every GitHub release. HOG_WIZARD_RELEASES_URL
// points hog at another copy, for tests and mirrors.
export const WIZARD_RELEASES_URL = 'https://github.com/PostHog/wizard/releases'
export const MANIFEST_FILE = 'posthog-wizard.json'

// The archive shape this hog can start. The Wizard raises it when the shape changes, so an older hog
// asks for an upgrade instead of running an archive it can't start.
export const WIZARD_LAYOUT = 1

const FileName = z.string().regex(/^[\w.-]+$/)

export const WizardCommandSchema = z.object({
    name: z.string().regex(/^[a-z][a-z0-9-]*$/),
    aliases: z.array(z.string()),
    description: z.string(),
})

export const WizardManifestSchema = z.object({
    version: z.string().refine((text) => parseVersion(text) !== undefined, { error: 'Not a semver version' }),
    layout: z.number().int(),
    archive: FileName,
    entry: FileName,
    size: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    commands: z.array(WizardCommandSchema),
})

export type WizardCommand = z.infer<typeof WizardCommandSchema>
export type WizardManifest = z.infer<typeof WizardManifestSchema>

function releasesUrl(runtime: Pick<Runtime, 'env'>): string {
    return (runtime.env.HOG_WIZARD_RELEASES_URL ?? WIZARD_RELEASES_URL).replace(/\/+$/, '')
}

export function manifestUrl(runtime: Pick<Runtime, 'env'>): string {
    return `${releasesUrl(runtime)}/latest/download/${MANIFEST_FILE}`
}

// The archive of the manifest's own release, so a release published after hog read the manifest can't
// swap the archive under it.
export function archiveUrl(runtime: Pick<Runtime, 'env'>, manifest: WizardManifest): string {
    return `${releasesUrl(runtime)}/download/v${manifest.version}/${manifest.archive}`
}

export function parseWizardManifest(text: string): WizardManifest {
    return parseJson(text, WizardManifestSchema, {
        code: 'invalid_wizard_manifest',
        hint: "The Wizard's release manifest is broken. Run the command again in a few minutes.",
    })
}

// Resolves to undefined when the manifest can't be downloaded, so the caller can fall back to a Wizard
// it downloaded before. A manifest that downloads but doesn't parse is an error.
export async function fetchWizardManifest(
    runtime: Pick<Runtime, 'env' | 'fetch'>
): Promise<WizardManifest | undefined> {
    let response: Response
    try {
        response = await runtime.fetch(manifestUrl(runtime), { timeoutMs: 10_000, skipRateLimit: true })
    } catch {
        return undefined
    }
    if (!response.ok) {
        return undefined
    }
    return parseWizardManifest(await response.text())
}

// The Wizard command that `name` starts, by name or alias.
export function findWizardCommand(manifest: WizardManifest, name: string): WizardCommand | undefined {
    return manifest.commands.find((command) => command.name === name || command.aliases.includes(name))
}

export function assertLayout(manifest: WizardManifest): void {
    if (manifest.layout > WIZARD_LAYOUT) {
        throw new HogError(
            'wizard_needs_newer_hog',
            `Wizard ${manifest.version} needs a newer hog.`,
            'Run `hog upgrade`, then run the command again.'
        )
    }
}
