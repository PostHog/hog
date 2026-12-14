import type { Runtime } from '@/core/runtime'

// No imports, so the release scripts can use it without installing hog's dependencies. HOG_RELEASES_URL
// points it at another bucket, for tests and mirrors.
export const RELEASES_URL = 'https://releases.posthog.com/hog'
export const GITHUB_REPOSITORY = 'PostHog/hog'
// Releases up to 1.2.1 were published from the PostHog monorepo, and their manifests still name its
// GitHub releases as the mirror, so `hog upgrade` keeps trusting that location for them.
export const LEGACY_GITHUB_REPOSITORY = 'PostHog/posthog'

// The command README.md gives to install hog. It names PostHog's bucket even under HOG_RELEASES_URL,
// because a mirror holds releases and may not serve the install scripts.
export function installCommand(platform: NodeJS.Platform, version?: string): string {
    if (platform === 'win32') {
        return `${version ? `$env:HOG_VERSION='${version}'; ` : ''}irm ${RELEASES_URL}/install.ps1 | iex`
    }
    return `curl -fsSL ${RELEASES_URL}/install.sh | sh${version ? ` -s -- --version ${version}` : ''}`
}

export function releasesUrl(runtime: Pick<Runtime, 'env'>): string {
    return (runtime.env.HOG_RELEASES_URL ?? RELEASES_URL).replace(/\/+$/, '')
}

// latest names the newest stable release, and beta the newest release of any kind.
export function manifestUrl(
    runtime: Pick<Runtime, 'env'>,
    version?: string,
    channel: 'stable' | 'beta' = 'stable'
): string {
    if (version !== undefined) {
        return `${releasesUrl(runtime)}/v${version.replace(/^v/, '')}/manifest.json`
    }
    return `${releasesUrl(runtime)}/${channel === 'beta' ? 'beta' : 'latest'}/manifest.json`
}
