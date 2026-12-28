import { defineCommand } from '@/core/command'
import { findTool, withInputErrors } from '@/posthog/api-tools'

export default defineCommand({
    description: "Print an API tool's input schema, or one field of it",
    args: {
        tool: { description: 'The tool name, as `hog api tools` lists it' },
        field: { description: 'A dotted path to a nested field, like filters.groups', optional: true },
    },
    examples: ['hog api schema feature-flag-get-all', 'hog api schema create-feature-flag filters.groups'],

    async run({ args, ctx }) {
        const library = await ctx.apiTools()
        const { name } = findTool(library, args.tool)
        return withInputErrors(`Run \`hog api schema ${name}\` to see its fields.`, () =>
            library.schema(name, args.field)
        )
    },
})
