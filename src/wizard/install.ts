import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { HogError } from '@/core/errors'
import type { Prompts } from '@/core/prompts'
import type { Runtime } from '@/core/runtime'
import { posthogPath } from '@/posthog/credentials'
import { compareVersions, parseVersion, type Version } from '@/updates/version'

import {
    archiveUrl,
    assertLayout,
    fetchWizardManifest,
    MANIFEST_FILE,
    manifestUrl,
    parseWizardManifest,
    type WizardManifest,
} from './manifest'

export interface InstalledWizard {
    folder: string
    manifest: WizardManifest
}

// The newest Wizard and the one before it. A Wizard that another terminal still runs reads files from
// its folder while it runs, so the version a new download replaces stays one more round.
const KEPT_VERSIONS = 2

const ARCHIVE_TIMEOUT_MS = 120_000

function wizardHome(runtime: Pick<Runtime, 'env' | 'homeDir'>): string {
    const home = posthogPath(runtime, 'wizard')
    if (home === undefined) {
        throw new HogError(
            'no_home_directory',
            "hog couldn't find your home folder to keep the Wizard in.",
            'Set HOG_HOME to a folder hog can write to, then run the command again.'
        )
    }
    return home
}

// A version folder holds a Wizard only once its manifest is in it. hog writes the manifest after the
// last file, so a folder an interrupted download left behind doesn't count.
async function readInstalled(runtime: Runtime, folder: string): Promise<WizardManifest | undefined> {
    const file = join(folder, MANIFEST_FILE)
    if (!(await runtime.exists(file))) {
        return undefined
    }
    try {
        const manifest = parseWizardManifest(await runtime.readFile(file))
        return (await runtime.exists(join(folder, manifest.entry))) ? manifest : undefined
    } catch {
        return undefined
    }
}

// Every Wizard in the folder, newest first.
async function listInstalled(runtime: Runtime, home: string): Promise<InstalledWizard[]> {
    if (!(await runtime.isDirectory(home))) {
        return []
    }
    const installed: (InstalledWizard & { version: Version })[] = []
    for (const name of (await runtime.listEntries(home)).folders) {
        const version = parseVersion(name)
        const folder = join(home, name)
        const manifest = version === undefined ? undefined : await readInstalled(runtime, folder)
        if (version !== undefined && manifest?.version === name) {
            installed.push({ folder, manifest, version })
        }
    }
    return installed
        .sort((a, b) => compareVersions(b.version, a.version))
        .map(({ folder, manifest }) => ({ folder, manifest }))
}

async function download(runtime: Runtime, manifest: WizardManifest): Promise<Uint8Array> {
    const url = archiveUrl(runtime, manifest)
    let response: Response
    try {
        response = await runtime.fetch(url, { timeoutMs: ARCHIVE_TIMEOUT_MS, skipRateLimit: true })
    } catch {
        throw new HogError(
            'wizard_unreachable',
            `hog couldn't download the Wizard from ${url}.`,
            'Check your connection and run the command again.'
        )
    }
    if (!response.ok) {
        throw new HogError(
            'wizard_unreachable',
            `${url} answered with HTTP ${response.status}.`,
            'Run the command again in a few minutes.'
        )
    }

    const archive = new Uint8Array(await response.arrayBuffer())
    const sha256 = createHash('sha256').update(archive).digest('hex')
    if (archive.byteLength !== manifest.size || sha256 !== manifest.sha256) {
        throw new HogError(
            'wizard_archive_mismatch',
            `The Wizard ${manifest.version} that hog downloaded doesn't match its release.`,
            'Run the command again. If it fails again, something between you and GitHub changes downloads, such as a proxy.'
        )
    }
    return archive
}

async function removeOlder(runtime: Runtime, home: string): Promise<void> {
    for (const { folder } of (await listInstalled(runtime, home)).slice(KEPT_VERSIONS)) {
        await runtime.removeFolder(folder).catch(() => {})
    }
}

// The latest Wizard, downloaded once per version into the PostHog folder. Offline, the newest Wizard
// hog downloaded before runs instead.
export async function installWizard(runtime: Runtime, prompts: Prompts | undefined): Promise<InstalledWizard> {
    const home = wizardHome(runtime)
    const latest = await fetchWizardManifest(runtime)
    if (latest === undefined) {
        const [newest] = await listInstalled(runtime, home)
        if (newest) {
            assertLayout(newest.manifest)
            return newest
        }
        throw new HogError(
            'wizard_unreachable',
            `hog couldn't download the Wizard from ${manifestUrl(runtime)}.`,
            'Check your connection and run the command again.'
        )
    }

    assertLayout(latest)
    const folder = join(home, latest.version)
    const installed = await readInstalled(runtime, folder)
    if (installed?.sha256 === latest.sha256) {
        return { folder, manifest: installed }
    }

    const spinner = await prompts?.spinner(`Downloading the Wizard ${latest.version}`)
    try {
        await runtime.unpackZip(await download(runtime, latest), folder)
        await runtime.replaceFile(join(folder, MANIFEST_FILE), JSON.stringify(latest))
    } catch (error) {
        spinner?.error(`Couldn't download the Wizard ${latest.version}`)
        throw error
    }
    spinner?.stop(`Downloaded the Wizard ${latest.version}`)

    await removeOlder(runtime, home)
    return { folder, manifest: latest }
}
