import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

import type { ArtifactKind } from '@/core/config'
import type { Context } from '@/core/context'
import { errnoDetails, EXIT_USAGE, HogError, wrapFailure } from '@/core/errors'
import { absolutePath, canonical, findGitRoot, isInside, realPath } from '@/core/paths'
import { isCloudHost } from '@/posthog/identity'

import {
    compiledBunSkip,
    discover,
    isHermesBundlePath,
    isIgnored,
    listFiles,
    type Artifact,
    type Root,
} from './discover'
import { GitError, gitInfo, type GitInfo } from './git'
import { bundleSources, readBundle, writeMeta } from './jvm'
import { noDebugSymbolsHint, packageNative } from './native'
import {
    injectPairs,
    isBundle,
    preparePairs,
    readMapOnly,
    readPairs,
    type InjectedPairs,
    type OwnedPair,
} from './pairs'
import { resolveRelease, type Release } from './release'
import {
    DRY_RUN_RELEASE_WARNING,
    MISSING_RELEASE_WARNING,
    releaseFields,
    releaseRequested,
    resolveJsRelease,
    Session,
    type ErrorTrackingOptions,
    type InjectedReport,
    type ReleaseReport,
    type Selection,
    type Skip,
} from './session'
import type { SymbolSetFile, UploadStatus } from './upload'
import { commandWorker, type MapAnswer, type MapState, type Worker } from './worker'

export interface SymbolSetReport {
    path: string
    kind: ArtifactKind
    chunkId: string
    contentHash: string
    size: number
    status: UploadStatus | 'planned'
}

// posthog.json can come from someone else, and hog rewrites, deletes and uploads files under these
// folders. A folder on the command line is the person's own choice, so it can be anywhere.
function checkSourcesInsideProject(root: string, sources: readonly { path: string }[]): void {
    const project = canonical(root)
    for (const source of sources) {
        const folder = canonical(absolutePath(root, source.path))
        if (folder !== project && !isInside(project, folder)) {
            throw new HogError(
                'unsafe_source_path',
                `posthog.json lists ${source.path} under errorTracking.sources, which resolves outside the project, so hog won't read it.`,
                'Pass that folder on the command line instead, or list a folder inside the project in posthog.json.'
            )
        }
    }
}

// The paths given, or else the sources in posthog.json. With `only`, posthog.json sources of other
// kinds are left out, and paths given count as that kind.
export async function selectRoots(
    ctx: Context,
    paths: string[],
    options: Pick<ErrorTrackingOptions, 'kind' | 'mapId'>,
    only?: ArtifactKind
): Promise<{ roots: Root[]; cwd: string }> {
    const kind = only ?? options.kind
    if (paths.length > 0) {
        return { roots: paths.map((path) => ({ path, kind, mapId: options.mapId })), cwd: ctx.runtime.cwd() }
    }
    const loaded = await ctx.config()
    const sources = (loaded?.config.errorTracking?.sources ?? []).filter(
        (source) => only === undefined || source.kind === only
    )
    if (!loaded || sources.length === 0) {
        throw new HogError(
            'no_paths',
            only === undefined
                ? 'Pass the files or folders to process, or list them under errorTracking.sources in posthog.json.'
                : `Pass the folders to process, or list them under errorTracking.sources in posthog.json with "kind": "${only}".`,
            'Run `hog config schema` to see the posthog.json format.',
            EXIT_USAGE
        )
    }
    checkSourcesInsideProject(loaded.root, sources)
    return { roots: sources.map((source) => ({ ...source, kind: kind ?? source.kind })), cwd: loaded.root }
}

export async function select(ctx: Context, paths: string[], options: ErrorTrackingOptions): Promise<Selection> {
    const { roots, cwd } = await selectRoots(ctx, paths, options)
    const found = await discover(ctx, roots, cwd, { publicPathPrefix: options.publicPathPrefix })
    return { ...found, roots, cwd }
}

export interface UploadReport {
    dryRun: boolean
    release: ReleaseReport | null
    symbolSets: SymbolSetReport[]
    skipped: Skip[]
    warnings: string[]
    deletedMaps: string[]
    meta: string | null
}

// Folders of JVM sources: roots of the `jvm` kind that hold no bundle `hog error-tracking bundle`
// wrote. `process` bundles them, and `upload` refuses them.
export function jvmSourceRoots(selection: Selection): Root[] {
    const withBundles = new Set(
        selection.artifacts.filter((artifact) => artifact.kind === 'jvm').map((artifact) => artifact.root)
    )
    return selection.roots.filter((root) => root.kind === 'jvm' && !withBundles.has(root))
}

interface Planned {
    artifact: Artifact
    upload: SymbolSetFile
    policy: { force: boolean; skipOnConflict: boolean; batchSize: number }
}

function proguardGit(ctx: Context, artifact: Artifact): GitInfo | undefined {
    try {
        // posthog-cli resolves symlinks first, so a link outside the repository still finds it.
        return gitInfo(ctx.runtime, dirname(realPath(artifact.path)))
    } catch (error) {
        if (error instanceof GitError) {
            throw new HogError(
                'git_failed',
                `hog couldn't read the git repository: ${error.message}`,
                'Pass --release-name and --release-version.'
            )
        }
        throw error
    }
}

export const NO_HERMES_CHUNK_IDS_DRY_RUN_WARNING =
    'None of the Hermes maps has a chunk ID, so a real upload would fail. This is expected after a dry run of `hog error-tracking clone`, which writes no chunk ID.'
export const SELF_HOSTED_PDB_WARNING =
    "This PostHog is self-hosted. If its version can't read PDB files yet, Windows stack traces stay unreadable until you update it."
const NATIVE_KINDS: ReadonlySet<ArtifactKind> = new Set(['elf', 'dsym', 'pdb'])
const CONTAINER_FOLDER_PREFIX = 'hog-upload-'
const CSS_EXTENSION = '.css'

const hasUploadId = ({ pair }: OwnedPair): boolean =>
    pair.chunkId !== null || pair.sourceDebugId !== null || pair.mapDebugId !== null
const pairIds = (pairs: OwnedPair[]): number[] => pairs.map(({ pair }) => pair.id)
const withoutRelease = ({ pair }: OwnedPair): boolean => pair.mapReleaseId === null

async function proguardUpload(
    worker: Worker,
    artifact: Artifact,
    folder: string | null
): Promise<{ file: string | null; size: number; contentHash: string }> {
    const built = await worker.proguard(artifact.path, folder)
    if (!('invalid' in built)) {
        const { path, ...container } = built
        return { ...container, file: path }
    }

    if (built.invalid === 'not_utf8') {
        throw new HogError(
            'invalid_proguard_mapping',
            `${artifact.display} isn't valid UTF-8, so it can't be a ProGuard mapping.`
        )
    }
    throw new HogError(
        'invalid_proguard_mapping',
        `${artifact.display} is not a valid ProGuard mapping file.`,
        'Pass the mapping.txt that the Android build writes, usually under app/build/outputs/mapping/.'
    )
}

function makeContainerFolder(): string {
    const parent = tmpdir()
    try {
        return mkdtempSync(join(parent, CONTAINER_FOLDER_PREFIX))
    } catch (error) {
        throw wrapFailure(
            'temp_folder_failed',
            `hog couldn't create a temporary folder in ${parent}`,
            error,
            'Make sure the disk has free space and hog can write to that folder, or set TMPDIR (TEMP on Windows) to another folder.',
            errnoDetails(error)
        )
    }
}

export async function upload(
    ctx: Context,
    selection: Selection,
    options: ErrorTrackingOptions,
    session: Session = new Session(ctx),
    injected?: InjectedPairs
): Promise<UploadReport> {
    const folder = options.dryRun ? null : makeContainerFolder()
    try {
        return await uploadFrom(ctx, selection, options, session, injected, folder)
    } finally {
        if (folder !== null) {
            rmSync(folder, { recursive: true, force: true })
        }
    }
}

async function uploadFrom(
    ctx: Context,
    selection: Selection,
    options: ErrorTrackingOptions,
    session: Session,
    injected: InjectedPairs | undefined,
    folder: string | null
): Promise<UploadReport> {
    const worker = commandWorker(ctx)
    const skipped: Skip[] = [...(injected?.skipped ?? selection.skipped)]
    const warnings: string[] = [...(injected?.warnings ?? [])]
    const releases = session.releases
    const fields = await releaseFields(ctx, options)
    const planned: Planned[] = []
    let reported: ReleaseReport | null = injected?.release ?? null

    const sourceRoots = jvmSourceRoots(selection)
    const jvmBundles = selection.artifacts.filter((artifact) => artifact.kind === 'jvm')
    const jvmCount = jvmBundles.length + (sourceRoots.length > 0 ? 1 : 0)
    if (options.metaOut !== undefined && jvmCount === 0) {
        throw new HogError(
            'meta_out_needs_one_jvm_bundle',
            '--meta-out writes the ID of a JVM source bundle, and hog found none to upload.',
            'Pass the folder `hog error-tracking bundle` wrote to, or source folders with --kind jvm to `hog error-tracking process`.',
            EXIT_USAGE
        )
    }
    if (options.mapping !== undefined && sourceRoots.length === 0) {
        throw new HogError(
            'mapping_needs_jvm_sources',
            '--mapping goes into the bundle of JVM source folders, and hog found none to bundle.',
            'Pass the source folders with --kind jvm, or run `hog error-tracking bundle` with --mapping.',
            EXIT_USAGE
        )
    }
    if (options.metaOut !== undefined && jvmCount > 1) {
        throw new HogError(
            'meta_out_needs_one_jvm_bundle',
            `--meta-out writes the ID of one JVM source bundle, and hog found ${jvmCount}.`,
            'Upload one bundle at a time, or leave out --meta-out.',
            EXIT_USAGE
        )
    }
    // The bundle uploads without a release, so that unchanged sources in a new release reuse the
    // stored symbol set. The release ID goes into posthog-meta.properties instead, and the server
    // SDK sends it as `$release_id` with each exception.
    const jvmPolicy = {
        force: options.force,
        skipOnConflict: options.skipOnConflict,
        batchSize: options.batchSize ?? 50,
    }
    const jvmPlan = (
        artifact: Artifact,
        bundle: { id: string; file: string | null; size: number; contentHash: string }
    ): Planned => ({
        artifact,
        upload: {
            chunkId: bundle.id,
            releaseId: null,
            file: bundle.file,
            size: bundle.size,
            contentHash: bundle.contentHash,
        },
        policy: jvmPolicy,
    })
    const jvmPlanned: Planned[] = []
    let gitStart: string | undefined
    if (sourceRoots.length > 0) {
        const bundled = await bundleSources(ctx, sourceRoots, selection.cwd, folder, options.mapping ?? null)
        skipped.push(...bundled.skipped)
        warnings.push(...bundled.warnings)
        gitStart = resolve(selection.cwd, sourceRoots[0]!.path)
        const mapping = options.mapping === undefined ? [] : [relative(ctx.runtime.cwd(), options.mapping)]
        const display = [...sourceRoots.map((root) => root.path), ...mapping].join(', ')
        jvmPlanned.push(jvmPlan({ kind: 'jvm', path: gitStart, display, root: sourceRoots[0]! }, bundled))
    }
    for (const artifact of jvmBundles) {
        const read = await readBundle(ctx, artifact.path, artifact.display)
        gitStart ??= dirname(artifact.path)
        jvmPlanned.push(jvmPlan(artifact, { ...read, file: artifact.path }))
    }
    let metaReleaseId: string | null = null
    if (options.metaOut !== undefined && gitStart !== undefined) {
        const resolved = resolveJsRelease(fields, ctx.runtime, gitStart, warnings)
        if (resolved) {
            reported = { name: resolved.name, version: resolved.version, id: null }
            if (!options.dryRun) {
                metaReleaseId = (await releases.get(resolved.name, resolved.version, resolved.git)).id
                reported.id = metaReleaseId
            }
        }
    }
    if (jvmPlanned.length > 0 && options.metaOut === undefined) {
        warnings.push(
            "hog wrote no posthog-meta.properties, because --meta-out isn't set. The PostHog SDK reads the source bundle ID and the release ID from that file, so pass --meta-out with a folder on the classpath, or write the file yourself."
        )
    }
    planned.push(...jvmPlanned)

    const mappings = selection.artifacts.filter((artifact) => artifact.kind === 'proguard')
    if (mappings.length > 0) {
        const git = proguardGit(ctx, mappings[0]!)
        const { name, version } = resolveRelease(fields, git)
        let release: Release | undefined
        if (name !== undefined && version !== undefined) {
            reported = { name, version, id: null }
            if (!options.dryRun) {
                release = await releases.get(name, version, git)
                reported.id = release.id
            }
        }
        for (const artifact of mappings) {
            const chunkId = options.mapId ?? artifact.root.mapId
            if (!chunkId) {
                throw new HogError(
                    'map_id_required',
                    `${artifact.display} is a ProGuard mapping, which needs the map ID your build injected into the app.`,
                    'Pass --map-id, or set "mapId" on the source in posthog.json.',
                    EXIT_USAGE
                )
            }
            planned.push({
                artifact,
                upload: {
                    chunkId,
                    releaseId: release?.id ?? null,
                    ...(await proguardUpload(worker, artifact, folder)),
                },
                policy: {
                    force: options.force,
                    skipOnConflict: options.skipOnConflict,
                    batchSize: options.batchSize ?? 50,
                },
            })
        }
    }

    // Metro bundles upload through their composed maps, so upload never reads their own pairs.
    const jsOnly = { ...selection, artifacts: selection.artifacts.filter((artifact) => artifact.kind === 'js') }
    const held = injected ? injected.pairs : await readPairs(ctx, jsOnly, options, skipped)
    const mapOnlyPairs = await readMapOnly(ctx, selection, held, skipped)
    const pairs = [...held.filter(({ artifact }) => artifact.kind === 'js'), ...mapOnlyPairs]
    // Inject bound the release only to the bundles it read, and the step below skips a release inject resolved.
    const injectedReleaseId = injected?.release?.id ?? null
    const unboundMaps = mapOnlyPairs.filter(withoutRelease)
    if (options.releaseMode === 'symbol-set' && injectedReleaseId !== null && unboundMaps.length > 0) {
        await worker.setRelease({ pairs: pairIds(unboundMaps) }, injectedReleaseId)
        for (const { pair } of unboundMaps) {
            pair.mapReleaseId = injectedReleaseId
        }
    }
    await worker.drop(pairIds(held.filter(({ artifact }) => artifact.kind !== 'js')))
    let targets: number[] = []
    // The pair each of `targets` fingerprints, and the chunk each pair uploads as.
    let targetPairs: number[] = []
    const pairChunks = new Map<number, string>()
    // posthog-cli stops before any cleanup when no bundle has an id to upload under.
    let jsUploadable = false
    const composed = selection.artifacts.filter(
        (artifact) => artifact.kind === 'hermes' && !isHermesBundlePath(artifact.path)
    )
    if (options.releaseMode === 'event' && options.skipOnConflict && (pairs.length > 0 || composed.length > 0)) {
        warnings.push(
            '--skip-on-conflict is ignored in event mode: every chunk is overwritten, so events never keep an old release.'
        )
    }
    if (pairs.length > 0) {
        const uploadable = pairs.filter(hasUploadId)
        jsUploadable = uploadable.length > 0
        if (!jsUploadable) {
            warnings.push(
                'No bundle has a chunk ID or a native debug ID, so there is nothing to upload. Run `hog error-tracking inject` first.'
            )
        }
        if (options.deleteAfter) {
            targetPairs = pairIds(uploadable)
            targets = await worker.fingerprint(targetPairs)
        } else if (uploadable.some(({ pair }) => pair.bunPragma)) {
            warnings.push(
                'Bun applies a sourcemap it finds next to a `// @bun` bundle when the bundle runs, so PostHog would get frames it cannot match to this upload. Add --delete-after, or leave the maps out of what you deploy.'
            )
        }
        // A Bun bundle that keeps its bytes uploads without a release, as inject leaves it.
        const releasable = uploadable.filter(({ pair }) => !pair.bunKept)
        if (
            options.releaseMode === 'symbol-set' &&
            !injected?.release &&
            (releaseRequested(fields) || releasable.some(withoutRelease))
        ) {
            const resolved = resolveJsRelease(fields, ctx.runtime, selection.cwd, warnings)
            if (resolved) {
                reported = { name: resolved.name, version: resolved.version, id: null }
                if (options.dryRun) {
                    warnings.push(DRY_RUN_RELEASE_WARNING)
                } else {
                    const release = await releases.get(resolved.name, resolved.version, resolved.git)
                    reported.id = release.id
                    await worker.setRelease({ pairs: pairIds(releasable) }, release.id)
                    for (const { pair } of releasable) {
                        pair.mapReleaseId = release.id
                    }
                }
            }
        }
        if (
            options.releaseMode === 'symbol-set' &&
            (!options.dryRun || reported === null) &&
            releasable.some(withoutRelease)
        ) {
            warnings.push(MISSING_RELEASE_WARNING)
        }
        const prepared = await preparePairs(worker, pairs, options.releaseMode, folder)
        skipped.push(...prepared.skipped)
        for (const chunkId of prepared.duplicates) {
            warnings.push(`Duplicate chunk ID ${chunkId} across symbol sets: hog uploads the first one.`)
        }
        // Event mode always replaces what PostHog has, because the payload changes with each release.
        const policy = {
            ...(options.releaseMode === 'event'
                ? { force: true, skipOnConflict: false }
                : { force: options.force, skipOnConflict: options.skipOnConflict }),
            batchSize: options.batchSize ?? 50,
        }
        for (const { owned, upload: item } of prepared.uploads) {
            planned.push({ artifact: owned.artifact, upload: item, policy })
            pairChunks.set(owned.pair.id, item.chunkId)
        }
    }

    if (composed.length > 0) {
        if (options.releaseMode === 'event' && !(fields.name && fields.version && fields.build)) {
            warnings.push(
                'In event mode, exceptions take their release from the app. Pass --release-name, --release-version and --build matching the app identifier, version and build number, or exceptions will report no release.'
            )
        }
        const loaded = await worker.loadMaps(composed.map((artifact) => artifact.path))
        const maps = composed.map((artifact, index) => {
            const map = loaded[index]!
            if ('unreadable' in map) {
                throw new Error(map.unreadable)
            }
            return { artifact, map }
        })
        // posthog-cli creates the release even in event mode, so PostHog has a row to match the
        // app metadata of an event to.
        let releaseId: string | null = null
        if (releaseRequested(fields) || maps.some(({ map }) => map.releaseId === null)) {
            const start = resolve(selection.cwd, composed[0]!.root.path)
            const resolved = resolveJsRelease(fields, ctx.runtime, start, warnings)
            if (resolved) {
                reported = { name: resolved.name, version: resolved.version, id: null }
                if (!options.dryRun) {
                    releaseId = (await releases.get(resolved.name, resolved.version, resolved.git)).id
                    reported.id = releaseId
                }
            }
        }
        const policy = {
            ...(options.releaseMode === 'event'
                ? { force: true, skipOnConflict: false }
                : { force: options.force, skipOnConflict: options.skipOnConflict }),
            batchSize: options.batchSize ?? 50,
        }
        const mapIds = maps.map(({ map }) => map.id)
        if (options.releaseMode === 'event') {
            await worker.setRelease({ maps: mapIds }, null)
        } else if (releaseId !== null) {
            await worker.setRelease({ maps: mapIds }, releaseId)
        }
        const prepared = await worker.prepareMaps(mapIds, folder)
        const artifacts = new Map(maps.map(({ artifact, map }) => [map.id, artifact]))
        for (const { id, reason } of prepared.skipped) {
            skipped.push({ path: artifacts.get(id)!.display, reason })
        }
        if (prepared.prepared.length === 0) {
            if (!options.dryRun) {
                throw new HogError(
                    'no_hermes_chunk_ids',
                    'None of the Hermes maps has a chunk ID, so nothing was uploaded.',
                    'Run `hog error-tracking inject` on the Metro bundle before the Hermes build, and `hog error-tracking clone` after it.'
                )
            }
            // A dry run of `clone` writes no chunk ID into the composed map, so a dry run of a whole
            // React Native build reaches this point with no ID on any map and must still pass.
            warnings.push(NO_HERMES_CHUNK_IDS_DRY_RUN_WARNING)
        }

        for (const { id, path, ...container } of prepared.prepared) {
            planned.push({ artifact: artifacts.get(id)!, upload: { ...container, file: path }, policy })
        }
    }

    // Keyed by the program each map names, because a native `app` can share `app.map` with a Bun `app.exe`.
    const bunMaps = new Map(
        selection.artifacts.flatMap((artifact) =>
            artifact.executable === undefined ? [] : [[join(dirname(artifact.path), artifact.executable), artifact]]
        )
    )
    const nativeArtifacts: Artifact[] = []
    for (const artifact of selection.artifacts.filter(({ kind }) => NATIVE_KINDS.has(kind))) {
        const map = bunMaps.get(artifact.path)
        if (map) {
            skipped.push(compiledBunSkip(artifact.display, map.display))
        } else {
            nativeArtifacts.push(artifact)
        }
    }
    if (nativeArtifacts.length > 0) {
        const before = skipped.length
        const project = options.includeSource
            ? ((await ctx.config())?.root ?? (await findGitRoot(ctx.runtime))?.root ?? selection.cwd)
            : selection.cwd
        const native = await packageNative(
            ctx,
            nativeArtifacts,
            selection.cwd,
            options.includeSource,
            options.sourceRoot,
            project,
            folder,
            skipped,
            warnings
        )
        if (native.length === 0 && planned.length === 0) {
            const nativeSkips = skipped.slice(before)
            const details = nativeSkips.map((skip) => `\n  ${skip.path}: ${skip.reason}`).join('')
            throw new HogError(
                'no_debug_symbols',
                `None of the native files or dSYM bundles could be uploaded:${details}`,
                noDebugSymbolsHint(nativeSkips)
            )
        }
        // Like `symbol-sets upload`, the release comes from the flags, then git around the first
        // path. A git error only drops the git metadata.
        let git: GitInfo | undefined
        try {
            git = gitInfo(ctx.runtime, resolve(selection.cwd, nativeArtifacts[0]!.root.path))
        } catch (error) {
            if (!(error instanceof GitError)) {
                throw error
            }
        }
        const { name, version } = resolveRelease(fields, git)
        let releaseId: string | null = null
        if (name !== undefined && version !== undefined) {
            reported = { name, version, id: null }
            if (!options.dryRun) {
                releaseId = (await releases.get(name, version, git)).id
                reported.id = releaseId
            }
        }
        // posthog-cli forces source bundles, because the files on disk change between runs of one build.
        const policy = {
            force: options.force || (options.includeSource && !options.skipOnConflict),
            skipOnConflict: options.skipOnConflict,
            batchSize: options.batchSize ?? 10,
        }
        for (const { artifact, upload: item } of native) {
            planned.push({ artifact, upload: { ...item, releaseId }, policy })
        }
    }

    if (
        options.releaseMode === 'symbol-set' &&
        !warnings.includes(MISSING_RELEASE_WARNING) &&
        (!options.dryRun || reported === null) &&
        planned.some(({ artifact, upload }) => artifact.kind === 'hermes' && !upload.releaseId)
    ) {
        warnings.push(MISSING_RELEASE_WARNING)
    }

    // posthog-cli's Hermes upload fails when it finds nothing to upload, so a build step that lost
    // its composed maps doesn't pass while every exception stays unreadable.
    if (composed.length === 0 && selection.artifacts.some((artifact) => artifact.kind === 'hermes')) {
        const message = 'hog found Hermes bundles but no composed Hermes sourcemaps'
        const hint =
            'Run `hog error-tracking clone` after the Hermes build, and upload the folder with its composed maps.'
        if (planned.length === 0) {
            throw new HogError('no_hermes_maps', `${message}, so nothing was uploaded.`, hint)
        }
        warnings.push(`${message}, so their stack traces stay unreadable. ${hint}`)
    }

    const report = (item: Planned, status: SymbolSetReport['status']): SymbolSetReport => ({
        path: item.artifact.display,
        kind: item.artifact.kind,
        chunkId: item.upload.chunkId,
        contentHash: item.upload.contentHash,
        size: item.upload.size,
        status,
    })
    if (options.dryRun) {
        return {
            dryRun: true,
            release: reported,
            symbolSets: planned.map((item) => report(item, 'planned')),
            skipped,
            warnings,
            deletedMaps: [],
            meta: null,
        }
    }

    const statuses = new Map<string, UploadStatus>()
    const groups = new Map<string, Planned[]>()
    for (const item of planned) {
        const key = `${item.policy.force}:${item.policy.skipOnConflict}:${item.policy.batchSize}`
        const group = groups.get(key)
        if (group) {
            group.push(item)
        } else {
            groups.set(key, [item])
        }
    }
    // posthog-cli's upload events, so its dashboards keep working. `type` was plain or hermes there.
    const kinds: Record<string, number> = {}
    for (const item of planned) {
        kinds[item.artifact.kind] = (kinds[item.artifact.kind] ?? 0) + 1
    }
    const kindNames = Object.keys(kinds)
    const uploadProperties = {
        type: kindNames.length === 1 ? (kindNames[0] === 'js' ? 'plain' : kindNames[0]) : 'mixed',
        kinds,
        file_count: planned.length,
        total_bytes: planned.reduce((sum, item) => sum + item.upload.size, 0),
    }
    ctx.telemetry.capture('error_tracking_cli_sourcemaps_upload_started', uploadProperties)
    const uploadStarted = ctx.runtime.now()
    const finished = (error?: unknown): void => {
        const counts = [...statuses.values()]
        ctx.telemetry.capture('error_tracking_cli_sourcemaps_upload_finished', {
            ...uploadProperties,
            duration_ms: ctx.runtime.now() - uploadStarted,
            success: error === undefined,
            uploaded: counts.filter((status) => status === 'uploaded').length,
            skipped_already_present: counts.filter((status) => status === 'already_present').length,
            skipped_too_large: counts.filter((status) => status === 'too_large').length,
            error_code: error === undefined ? null : error instanceof HogError ? error.code : 'internal_error',
        })
    }
    try {
        for (const group of groups.values()) {
            const client = await session.getClient()
            await client.upload(
                group.map((item) => item.upload),
                { concurrency: options.concurrency, ...group[0]!.policy, progress: statuses }
            )
        }
    } catch (error) {
        finished(error)
        throw error
    }
    finished()

    // The server stores a symbol set without reading it, so a version that can't read PDBs accepts them.
    if (kinds.pdb !== undefined && !isCloudHost((await ctx.session()).current.host)) {
        warnings.push(SELF_HOSTED_PDB_WARNING)
    }

    let meta: string | null = null
    if (options.metaOut !== undefined) {
        meta = relative(ctx.runtime.cwd(), writeMeta(options.metaOut, jvmPlanned[0]!.upload.chunkId, metaReleaseId))
    }

    let deletedMaps: string[] = []
    if (options.deleteAfter && jsUploadable) {
        const rootPaths = selection.roots.map((root) => resolve(selection.cwd, root.path))
        const ignored = (mapRealPath: string): boolean =>
            selection.roots.some((root, index) => isIgnored(root, realPath(rootPaths[index]!), mapRealPath))
        const stylesheets = await worker.cssCandidates(
            listFiles(selection.roots, selection.cwd).filter((path) => path.endsWith(CSS_EXTENSION)),
            options.publicPathPrefix
        )
        // A stylesheet whose reference can't be read has no map path, and the worker warns about it.
        const kept = stylesheets.filter(({ mapRealPath }) => mapRealPath === null || !ignored(mapRealPath))

        // Maps skipped as too large go too, as in posthog-cli, so they never ship with the build. A
        // compiled Bun program carries its own map, so the map beside it ships with nothing, and when
        // it did not upload, as when it was too large or another bundle took its chunk ID, it is the
        // only copy, so it stays.
        const mapOnlyIds = new Set(pairIds(mapOnlyPairs))
        const uploaded = (pairId: number): boolean => {
            const chunkId = pairChunks.get(pairId)
            const status = chunkId === undefined ? undefined : statuses.get(chunkId)
            return status === 'uploaded' || status === 'already_present'
        }
        const cleanup = await worker.cleanUp(
            targets.filter((_, index) => !mapOnlyIds.has(targetPairs[index]!) || uploaded(targetPairs[index]!)),
            kept.map(({ id }) => id),
            rootPaths
        )
        deletedMaps = cleanup.deletedMaps.map((path) => relative(realPath(selection.cwd), path))
        warnings.push(...cleanup.warnings)
    }
    return {
        dryRun: false,
        release: reported,
        symbolSets: planned.map((item) => report(item, statuses.get(item.upload.chunkId) ?? 'already_present')),
        skipped,
        warnings,
        deletedMaps,
        meta,
    }
}

// `process`: posthog-cli creates the release first when the flags name one, so a failure there
// stops the run before any file changes. Otherwise inject resolves it from git as usual.
export async function processArtifacts(
    ctx: Context,
    selection: Selection,
    options: ErrorTrackingOptions
): Promise<UploadReport & { injected: InjectedReport[] }> {
    const session = new Session(ctx)
    const fields = await releaseFields(ctx, options)
    let preset: Release | undefined
    if (releaseRequested(fields) && !options.dryRun) {
        const resolved = resolveJsRelease(fields, ctx.runtime, selection.cwd, [])
        if (resolved) {
            preset = await session.releases.get(resolved.name, resolved.version, resolved.git)
        }
    }
    const injected = selection.artifacts.some(isBundle)
        ? await injectPairs(ctx, selection, options, session, preset, false)
        : undefined
    const report = await upload(ctx, selection, options, session, injected)
    return { ...report, injected: injected?.injected ?? [] }
}

export interface CloneReport {
    dryRun: boolean
    release: ReleaseReport | null
    warnings: string[]
    from: string
    to: string
    chunkId: string | null
    releaseId: string | null
}

function readableMap(answer: MapAnswer, path: string, role: string): MapState {
    if ('unreadable' in answer) {
        throw new HogError('map_unreadable', `hog couldn't read the ${role} map ${path}: ${answer.unreadable}`)
    }
    return answer
}

export async function cloneMaps(
    ctx: Context,
    fromPath: string,
    toPath: string,
    options: ErrorTrackingOptions
): Promise<CloneReport> {
    const worker = commandWorker(ctx)
    const cwd = ctx.runtime.cwd()
    const fromFile = resolve(cwd, fromPath)
    const answers = await worker.loadMaps([fromFile, resolve(cwd, toPath)])
    const from = readableMap(answers[0]!, fromPath, 'packager')
    const to = readableMap(answers[1]!, toPath, 'composed')

    const warnings: string[] = []
    let reported: ReleaseReport | null = null
    let releaseId: string | null = null
    if (options.releaseMode === 'symbol-set') {
        // Without release flags, the release `inject` stamped stays, and the upload binds to it.
        releaseId = from.releaseId
        const fields = await releaseFields(ctx, options)
        if (releaseRequested(fields) || from.releaseId === null) {
            const resolved = resolveJsRelease(fields, ctx.runtime, fromFile, warnings)
            if (resolved) {
                reported = { name: resolved.name, version: resolved.version, id: null }
                if (!options.dryRun) {
                    releaseId = (await new Session(ctx).releases.get(resolved.name, resolved.version, resolved.git)).id
                    reported.id = releaseId
                }
            }
        }
    }
    if (options.releaseMode === 'symbol-set' && releaseId === null && reported === null) {
        warnings.push(MISSING_RELEASE_WARNING)
    }

    const fromChanged = from.releaseId !== releaseId
    if (fromChanged) {
        await worker.setRelease({ maps: [from.id] }, releaseId)
    }
    const cloned = await worker.cloneMetadata(from.id, to.id)
    if (!options.dryRun) {
        await worker.writeMaps(fromChanged ? [from.id, to.id] : [to.id])
    }

    return {
        dryRun: options.dryRun,
        release: reported,
        warnings,
        from: fromPath,
        to: toPath,
        chunkId: cloned.chunkId,
        releaseId: cloned.releaseId,
    }
}
