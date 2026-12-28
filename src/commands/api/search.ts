import { defineCommand } from '@/core/command'
import { EXIT_USAGE, HogError } from '@/core/errors'
import { findTool, grantedScopes, toolRow, withInputErrors } from '@/posthog/api-tools'

import { toolTable } from './tools'

const SEARCH_HINT =
    'Search with a few words, as in `hog api search feature flag`, or with a valid regular expression, as in `hog api search "^insight-"`.'

export default defineCommand({
    description: 'Find API tools by name, title or description',
    args: {
        pattern: { description: 'Words or a regular expression to match', variadic: true },
    },
    examples: ['hog api search feature flag', 'hog api search "^insight-"'],

    async run({ args, ctx }) {
        const pattern = args.pattern.join(' ')
        // The library drops quotes, so a pattern of only quotes is empty too.
        if (!/[^\s"'`]/.test(pattern)) {
            throw new HogError('invalid_input', 'The search pattern is empty.', SEARCH_HINT, EXIT_USAGE)
        }
        const library = await ctx.apiTools()
        const { names, truncated } = await withInputErrors(SEARCH_HINT, () => library.search(pattern))
        const granted = await grantedScopes(ctx, library)
        return { tools: names.map((name) => toolRow(library, findTool(library, name), granted)), truncated }
    },

    human({ result, out }) {
        toolTable(out, result.tools)
        out.notes({
            notes: result.truncated ? [out.style('More tools match. Use more specific words to see them.', 'dim')] : [],
        })
    },

    agent({ result, out }) {
        out.jsonLines(result.tools)
    },
})
