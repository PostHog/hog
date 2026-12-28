import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPOSITORY = join(import.meta.dir, '..', '..')
const EXACT = '='

// hog-worker pins newer versions of these crates than the recording CLI resolves:
// posthog-symbol-data because only 0.6.0 writes JVM bundles, and libz-sys for the zlib fix in
// RUSTSEC-2026-0544. The container goldens in worker/src/upload_hashes.rs check that the other symbol
// sets still hash the same.
const NEWER_THAN_RECORDED = new Set(['libz-sys', 'posthog-symbol-data'])

interface Manifest {
    dependencies: Record<string, string | { version?: string }>
}

interface Lockfile {
    package: { name: string; version: string }[]
}

const readToml = <T>(path: string): T => Bun.TOML.parse(readFileSync(join(REPOSITORY, path), 'utf8')) as T

// Another version of a crate that decides a byte can change the hash of an upload. So these crates must
// resolve to the versions the goldens were recorded with, which recording-cli.Cargo.lock lists. A bump in
// worker/ fails here until it is listed above.
describe('hog-worker pins the crates that decide an upload hash', () => {
    const manifest = readToml<Manifest>('worker/Cargo.toml')
    const lockfile = readToml<Lockfile>('test/upload-hashes/recording-cli.Cargo.lock')
    const pinned = Object.entries(manifest.dependencies).flatMap(([name, spec]) => {
        const version = typeof spec === 'string' ? spec : spec.version
        return version?.startsWith(EXACT) ? [[name, version.slice(EXACT.length)] as const] : []
    })

    const recordedVersions = (name: string): string[] =>
        lockfile.package.filter((entry) => entry.name === name).map((entry) => entry.version)

    test('some crates are pinned', () => {
        expect(pinned.length).toBeGreaterThan(0)
    })

    test.each(pinned.filter(([name]) => !NEWER_THAN_RECORDED.has(name)))('%s %s', (name, version) => {
        expect(recordedVersions(name)).toContain(version)
    })

    test.each(pinned.filter(([name]) => NEWER_THAN_RECORDED.has(name)))(
        '%s %s is not older than the recorded version',
        (name, version) => {
            const resolved = recordedVersions(name)

            expect(resolved.length).toBeGreaterThan(0)
            expect(resolved.every((recorded) => Bun.semver.order(version, recorded) >= 0)).toBe(true)
        }
    )
})
