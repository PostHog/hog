import { z } from 'zod'

import { defineCommand } from '@/core/command'
import { EXIT_USAGE, HogError } from '@/core/errors'
import { escapeControls } from '@/core/output'
import { plural } from '@/core/text'
import { findInsightVariables } from '@/endpoints/api'
import { readEndpointFiles } from '@/endpoints/files'
import { ApiError, type PostHogApi } from '@/posthog/api'
import { listTooLong } from '@/posthog/pagination'
import { moreRowsHint, readWarnings } from '@/posthog/query'

const RunResponse = z.looseObject({
    columns: z.array(z.string()).nullish(),
    types: z.array(z.unknown()).nullish(),
    results: z.array(z.unknown()).nullish(),
    hasMore: z.boolean().nullish(),
    warnings: z.array(z.unknown()).nullish(),
})

type RunResponse = z.infer<typeof RunResponse>

// HogQL queries declare a [column, type] pair per column. Other query kinds can list bare type names.
const ColumnType = z
    .union([z.string(), z.tuple([z.string(), z.string()]).transform(([, type]) => type)])
    .nullable()
    .catch(null)

function moreResultsHint(result: RunResponse, name: string | undefined, rowLimit: string | undefined): string {
    // An insight's results have no `columns`. PostHog sets their `hasMore` when a breakdown has more
    // values than its limit, and the values past it are usually still counted, under "Other".
    if (!result.columns) {
        return 'PostHog grouped some breakdown values into "Other", or left them out if the query hides "Other". Raise the query\'s `breakdown_limit` to see more of them.'
    }
    const hint = moreRowsHint(result.results?.length ?? 0, rowLimit)
    return name === undefined
        ? hint
        : `${hint} To try that without changing the endpoint, run \`hog endpoints pull ${name}\`, edit the query in the file, and run it with \`hog endpoints run --file <path>\`.`
}

// HogQL finds a variable by its project ID, so a file's variables must exist in the project. A
// value left out uses the variable's default.
async function queryVariables(api: PostHogApi, values: Map<string, unknown>): Promise<Record<string, unknown>> {
    const { found: known, complete } = await findInsightVariables(api, [...values.keys()])
    const missing = [...values.keys()].filter((name) => !known.has(name))
    if (missing.length > 0 && !complete) {
        throw listTooLong('insight variables', `hog couldn't find ${missing.join(', ')} in the pages it read.`)
    }
    if (missing.length > 0) {
        throw new HogError(
            'unknown_variable',
            `The project has no variable named ${missing.join(', ')}.`,
            '`hog endpoints push` creates the variables a file defines.'
        )
    }
    return Object.fromEntries(
        [...values].map(([name, value]) => {
            const { id } = known.get(name)!
            const entry = { variableId: id, code_name: name, ...(value === undefined ? {} : { value }) }
            // Without `isNull`, PostHog replaces a null value with the project's default.
            return [id, value === null ? { ...entry, isNull: true } : entry]
        })
    )
}

function parseVariables(pairs: readonly string[]): Record<string, string> {
    return Object.fromEntries(
        pairs.map((pair) => {
            const separator = pair.indexOf('=')
            if (separator <= 0) {
                throw new HogError(
                    'invalid_variable',
                    `--var ${pair} isn't name=value.`,
                    'Pass each variable as --var name=value.',
                    EXIT_USAGE
                )
            }
            return [pair.slice(0, separator), pair.slice(separator + 1)]
        })
    )
}

export default defineCommand({
    description: 'Run an endpoint, or the query in a local endpoint file, and print the results',
    args: { name: { description: 'The endpoint to run', optional: true } },
    options: {
        file: {
            type: 'string',
            short: 'f',
            placeholder: 'path',
            description: 'Run the query in this endpoint file without creating the endpoint',
        },
        var: {
            type: 'string',
            short: 'v',
            placeholder: 'name=value',
            multiple: true,
            description: 'A variable value for the query. Repeat it for each variable',
        },
    },
    scopes: ['endpoint:read', 'query:read', 'insight_variable:read'],
    notes: [
        'Prints a table in a terminal. Agents and pipes get one JSON object: `columns` with the name and ClickHouse type of each, `rows` as arrays in column order, and `hasMore`. An endpoint for an insight has no `columns`, and its `rows` are the results of the insight.',
        '`hasMore` is true when PostHog cut the rows off, or when an insight has more breakdown values than its limit. `hint` then says how to get more. `warnings` lists other reasons the results can be incomplete or out of date. --raw prints the full response.',
    ].join('\n'),
    examples: [
        'hog endpoints run daily-signups',
        'hog endpoints run events-by-type --var event_type=$pageview',
        'hog endpoints run --file endpoints/daily-signups.yaml',
    ],

    async run({ args, options, ctx }): Promise<RunResponse> {
        if ((args.name === undefined) === (options.file === undefined)) {
            throw new HogError(
                'usage_error',
                'Pass an endpoint name or --file, but not both.',
                'Run `hog endpoints list` to see the endpoint names.',
                EXIT_USAGE
            )
        }
        const variables = parseVariables(options.var ?? [])
        const withVariables = Object.keys(variables).length > 0 ? { variables } : {}
        const api = await ctx.posthog()

        if (options.file !== undefined) {
            const { endpoints, problems } = await readEndpointFiles(ctx.runtime, [options.file])
            const [local] = endpoints
            if (!local) {
                const [problem] = problems
                throw new HogError(
                    'invalid_endpoint_file',
                    `${problem?.path ?? options.file}: ${problem?.message ?? 'not an endpoint file'}`
                )
            }
            const query: Record<string, unknown> = local.file.query_definition ?? {
                kind: 'HogQLQuery',
                query: local.file.query,
            }
            const values = new Map<string, unknown>()
            for (const variable of local.file.variables ?? []) {
                values.set(variable.name, variable.default)
            }
            for (const [name, value] of Object.entries(variables)) {
                values.set(name, value)
            }
            if (values.size > 0) {
                query.variables = await queryVariables(api, values)
            }
            return api.post('query/', { query, name: 'endpoints_cli', refresh: 'blocking' }, RunResponse)
        }

        try {
            return await api.post(`endpoints/${encodeURIComponent(args.name!)}/run/`, withVariables, RunResponse)
        } catch (error) {
            if (error instanceof ApiError && error.status === 404) {
                throw error.withHint(
                    `Check that ${args.name} is in \`hog endpoints list\` and active. Inactive endpoints don't run.`
                )
            }
            throw error
        }
    },

    human({ result, args, out }) {
        const rows = (result.results ?? []) as unknown[][]
        if (result.columns && rows.every(Array.isArray)) {
            out.table(result.columns, rows)
            const count = plural(rows.length, 'row')
            out.line(out.style(result.hasMore ? `${count}, more available` : count, 'dim'))
        } else {
            out.json(result.results ?? result)
        }
        const { rowLimit, warnings } = readWarnings(result.warnings)
        out.notes({
            warnings: warnings.map(escapeControls),
            notes: result.hasMore ? [escapeControls(moreResultsHint(result, args.name, rowLimit))] : [],
        })
    },

    agent({ result, args, out }) {
        const hasMore = result.hasMore === true
        const { rowLimit, warnings } = readWarnings(result.warnings)
        const columns = result.columns?.map((name, index) => ({ name, type: ColumnType.parse(result.types?.[index]) }))
        out.json(
            {
                ...(columns ? { columns } : {}),
                rows: result.results ?? [],
                hasMore,
                ...(hasMore ? { hint: moreResultsHint(result, args.name, rowLimit) } : {}),
                ...(warnings.length > 0 ? { warnings } : {}),
            },
            { first: ['columns', 'hasMore', 'hint', 'warnings'] }
        )
    },

    telemetry: ({ result, args, options }) => ({
        source: args.name === undefined ? 'file' : 'endpoint',
        variable_count: options.var?.length ?? 0,
        row_count: result.results?.length ?? 0,
        has_more: result.hasMore === true,
    }),
})
