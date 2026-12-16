import {
    apiVariableType,
    fileFromEndpoint,
    isPlainHogql,
    remoteVariableNames,
    remoteVariableValues,
    scheduleFor,
    withoutNulls,
    type Endpoint,
    type EndpointFile,
    type VariableTypes,
} from './model'

export type ChangeField = 'description' | 'query' | 'materialization' | 'schedule' | 'variables' | 'defaults' | 'types'

// One field that differs between a local file and PostHog. Push reads it from remote to local,
// pull from local to remote.
export interface Change {
    field: ChangeField
    local: string
    remote: string
}

function sortKeys(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(sortKeys)
    }
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])])
        )
    }
    return value
}

// PostHog stores variables inside the query, under IDs a file never names, so they're compared on their own.
function comparableQuery(query: Record<string, unknown>): string {
    if (isPlainHogql(query) && typeof query.query === 'string') {
        return query.query.replace(/\r\n?/g, '\n')
    }
    const { variables: _variables, ...rest } = query
    return JSON.stringify(sortKeys(withoutNulls(rest)), null, 2)
}

export function localQuery(file: EndpointFile): string {
    return file.query?.replace(/\r\n?/g, '\n') ?? comparableQuery(file.query_definition ?? {})
}

export function remoteQuery(endpoint: Endpoint): string {
    return comparableQuery(endpoint.query)
}

const sameSet = (a: string[], b: string[]): boolean =>
    a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index])

export function compare(file: EndpointFile, endpoint: Endpoint): Change[] {
    const changes: Change[] = []
    const add = (field: ChangeField, local: string, remote: string): void => {
        if (local !== remote) {
            changes.push({ field, local, remote })
        }
    }
    add('description', file.description ?? '', endpoint.description ?? '')
    add('query', localQuery(file), remoteQuery(endpoint))
    add(
        'materialization',
        file.materialization?.enabled ? 'enabled' : 'disabled',
        endpoint.is_materialized ? 'enabled' : 'disabled'
    )
    // The schedule sets how long an endpoint that isn't materialized caches its results, so it counts either way.
    // A push without a schedule keeps the one PostHog has, so a file that names none matches any.
    const localSchedule = file.materialization?.schedule
    if (localSchedule !== undefined) {
        add('schedule', localSchedule, scheduleFor(endpoint.data_freshness_seconds) ?? '')
    }
    const localVariables = (file.variables ?? []).map((variable) => variable.name)
    const remoteVariables = remoteVariableNames(endpoint)
    if (!sameSet(localVariables, remoteVariables)) {
        changes.push({ field: 'variables', local: localVariables.join(', '), remote: remoteVariables.join(', ') })
    }
    // A variable without a default in the file takes the project's, so only the defaults a file sets count.
    const remoteValues = remoteVariableValues(endpoint)
    const show = (value: unknown): string => JSON.stringify(sortKeys(value ?? null))
    const changedDefaults = (file.variables ?? []).filter(
        (variable) =>
            variable.default !== undefined &&
            remoteValues.has(variable.name) &&
            show(variable.default) !== show(remoteValues.get(variable.name))
    )
    if (changedDefaults.length > 0) {
        changes.push({
            field: 'defaults',
            local: changedDefaults.map((variable) => `${variable.name}=${show(variable.default)}`).join(', '),
            remote: changedDefaults
                .map((variable) => `${variable.name}=${show(remoteValues.get(variable.name))}`)
                .join(', '),
        })
    }
    return changes
}

// A variable missing from `types` is not compared, so a key that can't read the project's
// variables never changes the types in a file.
export function typeChange(file: EndpointFile, endpoint: Endpoint, types: VariableTypes): Change | undefined {
    const used = new Set(remoteVariableNames(endpoint))
    const changed = (file.variables ?? []).filter((variable) => {
        const remote = types.get(variable.name)
        return used.has(variable.name) && remote !== undefined && remote !== apiVariableType(variable.type)
    })
    if (changed.length === 0) {
        return undefined
    }
    return {
        field: 'types',
        local: changed.map((variable) => `${variable.name}=${variable.type}`).join(', '),
        remote: changed.map((variable) => `${variable.name}=${types.get(variable.name)}`).join(', '),
    }
}

// A pull writes the schedule PostHog has, so a file without one changes even though a push would leave it.
export function pulledScheduleChange(file: EndpointFile, endpoint: Endpoint): Change | undefined {
    const remote = fileFromEndpoint(endpoint).materialization?.schedule
    if (file.materialization?.schedule !== undefined || remote === undefined) {
        return undefined
    }
    return { field: 'schedule', local: '', remote }
}
