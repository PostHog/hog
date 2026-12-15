import { defineCommand } from '@/core/command'
import { EXIT_FAILURE, EXIT_SUCCESS } from '@/core/errors'
import { findEndpoints, findVariableTypes } from '@/endpoints/api'
import { readEndpointFiles } from '@/endpoints/files'
import { remoteVariableIds, type Endpoint } from '@/endpoints/model'
import { planPush, type PushItem } from '@/endpoints/plan'

import { pushPlanLines } from './push'
import { endpointPaths, problemWarnings, SCOPES_READ, type Styler } from './shared'

type DiffItem = Pick<PushItem, 'action' | 'invalid' | 'variables'>

const inSync = (item: DiffItem): boolean => item.action === 'skip' && !item.invalid && item.variables.length === 0

export default defineCommand({
    description: 'Show how local endpoint files differ from PostHog',
    args: {
        paths: {
            description: 'Endpoint files, folders of them, or glob patterns. Defaults to endpoints.dir in posthog.json',
            variadic: true,
            optional: true,
        },
    },
    options: {
        verbose: { type: 'boolean', description: 'List the endpoints that match PostHog too' },
    },
    scopes: SCOPES_READ,
    notes: 'Exits with code 1 when a file differs from PostHog or is invalid, like `git diff --exit-code`, so CI can catch drift. `hog endpoints push` applies the changes.',
    examples: ['hog endpoints diff endpoints/', 'hog endpoints diff'],

    async run({ args, ctx }) {
        const { endpoints, problems } = await readEndpointFiles(ctx.runtime, await endpointPaths(ctx, args.paths))
        const names = endpoints.map((local) => local.file.name)
        const api = names.length > 0 ? await ctx.posthog() : undefined
        const remotes = api ? await findEndpoints(api, names) : new Map<string, Endpoint>()
        const ids = new Map([...remotes.values()].flatMap(remoteVariableIds))
        const types = api ? await findVariableTypes(api.withoutStepUp(), ids) : new Map<string, string>()
        const plan = planPush(endpoints, [...remotes.values()], types).map(({ file: _file, ...item }) => item)
        return { plan, problems }
    },

    human({ result, out, options }) {
        const style: Styler = (text, ...styles) => out.style(text, ...styles)
        const shown = options.verbose ? result.plan : result.plan.filter((item) => !inSync(item))
        pushPlanLines(shown, style).forEach((line) => out.line(line))
        const count = (test: (item: (typeof result.plan)[number]) => boolean): number => result.plan.filter(test).length
        const parts = [
            `${count((item) => item.action === 'create')} new`,
            `${count((item) => !item.invalid && item.action !== 'create' && !inSync(item))} changed`,
            `${count(inSync)} unchanged`,
            `${count((item) => item.invalid === true) + result.problems.length} invalid`,
        ]
        out.line(out.style(parts.join(', '), 'dim'))
        out.notes({ warnings: problemWarnings(result.problems) })
    },

    agent({ result, out }) {
        out.json(result)
    },

    exitCode: (result) => (result.problems.length > 0 || !result.plan.every(inSync) ? EXIT_FAILURE : EXIT_SUCCESS),

    telemetry: ({ result }) => ({
        file_count: result.plan.length,
        changed: result.plan.filter((item) => !inSync(item)).length,
        invalid_count: result.problems.length,
    }),
})
