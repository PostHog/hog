import { z } from 'zod'

import { HogError } from '@/core/errors'
import { parseJson, parseJsonOrUndefined } from '@/core/json'
import { escapeControls } from '@/core/output'
import type { Runtime } from '@/core/runtime'
import { ArtifactSchema, VersionText } from '@/updates/manifest'

// The Wizard publishes its archive and this manifest with every GitHub release. HOG_WIZARD_RELEASES_URL
// points hog at another copy, for tests and mirrors.
const WIZARD_RELEASES_URL = 'https://github.com/PostHog/wizard/releases'
export const MANIFEST_FILE = 'posthog-wizard.json'

// The archive shape this hog can start. The Wizard raises it when the shape changes, so an older hog
// asks for an upgrade instead of running an archive it can't start.
const WIZARD_LAYOUT = 1

const WizardManifestSchema = z.object({
    version: VersionText,
    layout: z.number().int(),
    archive: ArtifactSchema.shape.file,
    entry: ArtifactSchema.shape.file,
    size: z.number().int().positive(),
    sha256: ArtifactSchema.shape.sha256,
    commands: z.array(
        z.object({
            name: z.string().regex(/^[a-z][a-z0-9-]*$/),
            aliases: z.array(z.string()),
            description: z.string(),
        })
    ),
})

export type WizardManifest = z.infer<typeof WizardManifestSchema>

// The archive's SHA-256 comes from the manifest, so both must come over HTTPS, as `hog upgrade` requires
// for its own downloads.
function releasesUrl(runtime: Pick<Runtime, 'env'>): string {
    const url = (runtime.env.HOG_WIZARD_RELEASES_URL ?? WIZARD_RELEASES_URL).replace(/\/+$/, '')
    if (URL.parse(url)?.protocol !== 'https:') {
        throw new HogError(
            'untrusted_wizard_url',
            `HOG_WIZARD_RELEASES_URL is ${escapeControls(url)}, and hog downloads the Wizard only over HTTPS.`,
            'Set HOG_WIZARD_RELEASES_URL to an https:// address, or unset it.'
        )
    }
    return url
}

export function manifestUrl(runtime: Pick<Runtime, 'env'>): string {
    return `${releasesUrl(runtime)}/latest/download/${MANIFEST_FILE}`
}

// The archive of the manifest's own release, so a release published after hog read the manifest can't
// swap the archive under it.
export function archiveUrl(runtime: Pick<Runtime, 'env'>, manifest: WizardManifest): string {
    return `${releasesUrl(runtime)}/download/v${manifest.version}/${manifest.archive}`
}

// For a manifest hog wrote next to a Wizard it unpacked, where a broken one only means a broken folder.
export function readWizardManifest(text: string): WizardManifest | undefined {
    return parseJsonOrUndefined(text, WizardManifestSchema)
}

// Resolves to undefined when the manifest can't be downloaded, so the caller can fall back to a Wizard
// it downloaded before. A manifest that downloads but doesn't parse is an error.
export async function fetchWizardManifest(
    runtime: Pick<Runtime, 'env' | 'fetch'>
): Promise<WizardManifest | undefined> {
    const url = manifestUrl(runtime)
    let text: string
    try {
        const response = await runtime.fetch(url, { timeoutMs: 10_000, skipRateLimit: true })
        if (!response.ok) {
            return undefined
        }
        text = await response.text()
    } catch {
        return undefined
    }
    return parseJson(text, WizardManifestSchema, {
        code: 'invalid_wizard_manifest',
        hint: "The Wizard's release manifest is broken. Run the command again in a few minutes.",
    })
}

// Whether the Wizard has a command named `name`, by name or alias.
export function hasWizardCommand(manifest: WizardManifest, name: string): boolean {
    return manifest.commands.some((command) => command.name === name || command.aliases.includes(name))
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
