/**
 * Client-side Typert Remote contribution for this plugin.
 *
 * DSH 0.2.2: generated packages export \`./remote\` artifacts and the Client
 * assembly $mounts them. Third-party plugins are not in that assembly, so this
 * client must $mount its own contribution — otherwise the namespace
 * (\`remote.memorySearch\`) is never installed.
 *
 * Codec shape in 0.2.2: \`{ mode: 'strict', typeSymbol, create: () => parser }\`
 * (\`create\` materializes the parser; Host already returns plain JSON envelopes,
 * so the parser is a passthrough). Descriptor shape matches
 * \`InvocationDescriptor\`: id/service/namespace/method/invocation/parameters/result.
 */

const json = {
  parse(value: unknown): unknown {
    return value
  },
}

type StrictCodec = {
  mode: 'strict'
  typeSymbol: string
  create: () => typeof json
}

function codec(typeSymbol: string): StrictCodec {
  return { mode: 'strict', typeSymbol, create: () => json }
}

function endpoint(method: string, parameters: ReadonlyArray<{ name: string; wire: string }>) {
  return {
    id: `dsh-memory-search-plus#memorySearch/${method}`,
    service: 'memorySearch',
    namespace: 'memorySearch',
    method,
    invocation: { kind: 'direct' as const },
    parameters: parameters.map((parameter) => ({
      name: parameter.name,
      wire: parameter.wire,
      source: 'json' as const,
      codec: codec(`dsh-memory-search-plus#memorySearch/${method}:${parameter.wire}`),
    })),
    result: codec(`dsh-memory-search-plus#memorySearch/${method}:result`),
  }
}

/** Mounted by the client `apply()` onto `ctx.remote`. */
export const MEMORY_SEARCH_REMOTE = {
  package: 'dsh-memory-search-plus',
  descriptors: [
    endpoint('search', [{ name: 'request', wire: 'request' }]),
    endpoint('status', []),
    endpoint('reindex', []),
    endpoint('setDbPath', [{ name: 'request', wire: 'request' }]),
  ],
}
