/**
 * The thread id shapes T3 Code issues (t3code `apps/server` and `packages/provider-core`), and only those:
 *   - a UUID: a thread a client creates;
 *   - `mcp:<uuid>`: a thread an agent starts over MCP (`mcp/threadAccess.ts`: a command id `mcp:<uuid>` becomes the thread id);
 *   - `mcp:launch:<64 hex>`: a launched thread, the SHA-256 of its key (`mcp/toolkits/project/handlers.ts` `launchCommandId`);
 *   - `thread:<kind>:<part>:...`: an id `joinId("thread", ...)` derives, each part URL-encoded (`provider-core/src/server/IdAllocator.ts`:
 *     `delegated-task`, `subagent`, `provider:<driver>:native-thread:<id>`, and the `project:<uuid>:<uuid>` threads);
 *   - `import:<providerInstanceId>:<providerSessionId>`: an imported agent session (`project/AgentSessionImporter.ts`).
 * Anything else is not a T3 thread id.
 */

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
/** One part of an id T3 joins with `:` after `encodeURIComponent` (IdAllocator.ts `joinId`); `! * ' ( )` are left out, so no id needs encoding again. */
const PART = "(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+";

/**
 * The body of a T3 thread id, without anchors. Holds and links share it so the shapes T3 issues cannot drift. A hold adds
 * its own refusals for `..` and encoded controls; those are not part of this body.
 */
export const T3_THREAD_ID_BODY = `(?:${UUID}|mcp:${UUID}|mcp:launch:[0-9a-f]{64}|thread:[a-z][a-z-]*(?::${PART})+|import:[A-Za-z0-9._-]+:[A-Za-z0-9._-]+)`;

/** How long a T3 thread id may be. Longer than this is not an id T3 issues. */
export const T3_THREAD_ID_MAX = 512;

const T3_THREAD_ID = new RegExp(`^${T3_THREAD_ID_BODY}$`);

/** Pure: is this a thread id T3 issues? Its characters are all ones a link carries as they are, so a valid id is never re-encoded. */
export const isT3ThreadId = (id: string): boolean => id.length <= T3_THREAD_ID_MAX && T3_THREAD_ID.test(id);
