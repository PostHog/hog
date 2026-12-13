import { join, resolve } from 'node:path'

import { HogError } from '@/core/errors'
import { escapeControls } from '@/core/output'
import { isInside } from '@/core/paths'
import type { Prompts } from '@/core/prompts'
import type { Runtime } from '@/core/runtime'
import { posthogPath } from '@/posthog/credentials'
import { extractAll, MAX_EXTRACTED_BYTES } from '@/updates/archive'
import { readAtMost, sha256 } from '@/updates/download'
import { compareVersions, parseVersion } from '@/updates/version'

import {
    archiveUrl,
    assertLayout,
    fetchWizardManifest,
    MANIFEST_FILE,
    manifestUrl,
    readWizardManifest,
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

const RETRY_HINT = 'Run the command again in a few minutes.'

function wizardHome(runtime: Pick<Runtime, 'env' | 'homeDir'>): string {
    const home = posthogPath(runtime, 'wizard')
    if (home === undefined) {
        throw new HogError(
            'no_home_directory',
            "hog couldn't find your home folder to keep the Wizard in.",
            'Set HOG_HOME to a folder hog can write to, then run the command again.'
        )
    }
    return resolve(home)
}

// A version folder holds a Wizard only once its manifest is in it. hog writes the manifest after the
// last file, so a folder an interrupted download left behind doesn't count.
async function readInstalled(runtime: Runtime, folder: string): Promise<WizardManifest | undefined> {
    const text = await runtime.readFile(join(folder, MANIFEST_FILE)).catch(() => undefined)
    const manifest = text === undefined ? undefined : readWizardManifest(text)
    return manifest && (await runtime.exists(join(folder, manifest.entry))) ? manifest : undefined
}

// The version folders in the Wizard folder, newest first, from their names alone.
async function versionFolders(runtime: Runtime, home: string): Promise<string[]> {
    if (!(await runtime.isDirectory(home))) {
        return []
    }
    return (await runtime.listEntries(home)).folders
        .flatMap((name) => {
            const version = parseVersion(name)
            return version ? [{ name, version }] : []
        })
        .sort((a, b) => compareVersions(b.version, a.version))
        .map(({ name }) => join(home, name))
}

async function newestInstalled(runtime: Runtime, home: string): Promise<InstalledWizard | undefined> {
    for (const folder of await versionFolders(runtime, home)) {
        const manifest = await readInstalled(runtime, folder)
        if (manifest) {
            return { folder, manifest }
        }
    }
    return undefined
}

async function download(runtime: Runtime, manifest: WizardManifest): Promise<Uint8Array> {
    const url = archiveUrl(runtime, manifest)
    let response: Response
    let archive: Uint8Array
    try {
        response = await runtime.fetch(url, { timeoutMs: ARCHIVE_TIMEOUT_MS, skipRateLimit: true })
        archive = await readAtMost(response, manifest.size)
    } catch {
        throw new HogError(
            'wizard_unreachable',
            `hog couldn't download the Wizard from ${url}.`,
            'Check your connection and run the command again.'
        )
    }
    if (!response.ok) {
        throw new HogError('wizard_unreachable', `${url} answered with HTTP ${response.status}.`, RETRY_HINT)
    }

    if (archive.byteLength !== manifest.size || sha256(archive) !== manifest.sha256) {
        throw new HogError(
            'wizard_archive_mismatch',
            `The Wizard ${manifest.version} that hog downloaded doesn't match its release.`,
            'Run the command again. If it fails again, something between you and GitHub changes downloads, such as a proxy.'
        )
    }
    return archive
}

// Every file is checked before the folder is replaced, so a bad archive leaves the folder as it was.
async function unpack(runtime: Runtime, archive: Uint8Array, folder: string): Promise<void> {
    let files: Map<string, Uint8Array>
    try {
        files = extractAll(archive, 'wizard.zip', MAX_EXTRACTED_BYTES, { keepPaths: true })
    } catch (error) {
        throw new HogError('invalid_wizard_archive', (error as Error).message, RETRY_HINT)
    }
    const entries = [...files].map(([name, bytes]) => {
        const path = resolve(folder, name)
        if (!isInside(folder, path)) {
            throw new HogError(
                'invalid_wizard_archive',
                `The Wizard's archive has a file outside its folder: ${escapeControls(name)}.`,
                RETRY_HINT
            )
        }
        return { path, bytes }
    })
    await runtime.removeFolder(folder)
    await Promise.all(entries.map(({ path, bytes }) => runtime.writeFile(path, bytes)))
}

async function removeOlder(runtime: Runtime, home: string): Promise<void> {
    for (const folder of (await versionFolders(runtime, home)).slice(KEPT_VERSIONS)) {
        await runtime.removeFolder(folder).catch(() => {})
    }
}

// The latest Wizard, downloaded once per version into the PostHog folder. Offline, or with TLS
// verification off, when nothing hog downloads can be trusted, the newest Wizard hog downloaded before
// runs instead.
export async function installWizard(
    runtime: Runtime,
    prompts: Prompts | undefined,
    { tlsOff }: { tlsOff: string | undefined }
): Promise<InstalledWizard> {
    const home = wizardHome(runtime)
    const latest = tlsOff === undefined ? await fetchWizardManifest(runtime) : undefined
    if (latest === undefined) {
        const newest = await newestInstalled(runtime, home)
        if (newest) {
            assertLayout(newest.manifest)
            return newest
        }
        if (tlsOff !== undefined) {
            throw new HogError(
                'wizard_needs_tls',
                `hog doesn't download the Wizard because ${tlsOff}, so it couldn't trust what it runs.`,
                'Run it without --skip-ssl-verification, HOG_SKIP_SSL_VERIFICATION and NODE_TLS_REJECT_UNAUTHORIZED.'
            )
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
        await unpack(runtime, await download(runtime, latest), folder)
        await runtime.replaceFile(join(folder, MANIFEST_FILE), JSON.stringify(latest))
    } catch (error) {
        spinner?.error(`Couldn't download the Wizard ${latest.version}`)
        // A Wizard that downloaded before still runs when only the new archive is out of reach. An archive
        // that doesn't match its release still fails, so a changed download is never hidden.
        const newest =
            error instanceof HogError && error.code === 'wizard_unreachable'
                ? await newestInstalled(runtime, home)
                : undefined
        if (newest === undefined) {
            throw error
        }
        assertLayout(newest.manifest)
        return newest
    }
    spinner?.stop(`Downloaded the Wizard ${latest.version}`)

    await removeOlder(runtime, home)
    return { folder, manifest: latest }
}
