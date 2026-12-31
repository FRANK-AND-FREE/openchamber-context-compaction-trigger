const DEFAULT_LEAD_TOKENS = 200_000
const DEFAULT_SUBAGENT_TOKENS = 240_000
const MIN_LIMIT_TOKENS = 1_000
const PENDING_TIMEOUT_MS = 5 * 60_000
const FAILURE_BACKOFF_MS = 60_000

const EVENT_TYPES = [
  "session.step.ended",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.execution.interrupted",
  "session.inbox.cancelled",
  "session.deleted",
]

const nonNegative = (value) =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0

// Matches OpenCode's measured context after a model step. Tool results produced
// after that step are included in the next step's provider measurement.
const contextTokens = (tokens) =>
  nonNegative(tokens?.input) +
  nonNegative(tokens?.output) +
  nonNegative(tokens?.reasoning) +
  nonNegative(tokens?.cache?.read) +
  nonNegative(tokens?.cache?.write)

const readLimit = (value, fallback) =>
  typeof value === "number" && Number.isFinite(value) && value >= MIN_LIMIT_TOKENS
    ? Math.round(value)
    : fallback

const messageOf = (error) => {
  if (error && typeof error.message === "string") return error.message
  return String(error)
}

function createMonitor(ctx, options = {}, timing = {}) {
  const now = timing.now ?? (() => Date.now())
  const limits = {
    lead: readLimit(options.leadTokens, DEFAULT_LEAD_TOKENS),
    subagent: readLimit(options.subagentTokens, DEFAULT_SUBAGENT_TOKENS),
  }

  const roles = new Map()
  const pending = new Map()
  const retryAfter = new Map()
  const lastTrigger = new Map()

  const clearSession = (sessionID) => {
    roles.delete(sessionID)
    pending.delete(sessionID)
    retryAfter.delete(sessionID)
    lastTrigger.delete(sessionID)
  }

  const queueCompaction = async (event) => {
    const data = event.data ?? {}
    const sessionID = data.sessionID
    const messageID = data.assistantMessageID
    if (!sessionID || !messageID) return

    const estimated = contextTokens(data.tokens)
    if (estimated <= 0) return

    const pendingAt = pending.get(sessionID)
    if (pendingAt !== undefined) {
      if (now() - pendingAt < PENDING_TIMEOUT_MS) return
      pending.delete(sessionID)
    }

    if ((retryAfter.get(sessionID) ?? 0) > now()) return
    if (lastTrigger.get(sessionID) === messageID) return

    let role = roles.get(sessionID)
    if (role === undefined) {
      const session = await ctx.session.get({ sessionID })
      role = session.parentID ? "subagent" : "lead"
      roles.set(sessionID, role)
    }

    const limit = limits[role]
    if (estimated < limit) return

    pending.set(sessionID, now())
    try {
      await ctx.session.compact({ sessionID, delivery: "queue" })
      lastTrigger.set(sessionID, messageID)
      console.info(
        `[context-compaction-trigger] ${role} session ${sessionID}: ~${Math.round(estimated)} tokens >= ${limit}; compaction queued`,
      )
    } catch (error) {
      pending.delete(sessionID)
      retryAfter.set(sessionID, now() + FAILURE_BACKOFF_MS)
      console.error(
        `[context-compaction-trigger] Could not queue compaction for ${sessionID}: ${messageOf(error)}`,
      )
    }
  }

  const handleEvent = async (event) => {
    const sessionID = event?.data?.sessionID

    switch (event?.type) {
      case "session.step.ended":
        await queueCompaction(event)
        break
      case "session.compaction.ended":
        if (sessionID) {
          pending.delete(sessionID)
          retryAfter.delete(sessionID)
        }
        break
      case "session.compaction.failed":
        if (sessionID) {
          pending.delete(sessionID)
          retryAfter.set(sessionID, now() + FAILURE_BACKOFF_MS)
        }
        break
      case "session.execution.interrupted":
      case "session.inbox.cancelled":
        if (sessionID) pending.delete(sessionID)
        break
      case "session.deleted":
        if (sessionID) clearSession(sessionID)
        break
    }
  }

  return {
    handleEvent,
    limits,
    roles,
    pending,
    retryAfter,
    lastTrigger,
    dispose() {
      roles.clear()
      pending.clear()
      retryAfter.clear()
      lastTrigger.clear()
    },
  }
}

async function setup(ctx) {
  const monitor = createMonitor(ctx, ctx.options)
  const controller = new AbortController()
  let stopped = false
  let retryTimer
  let finishRetryWait
  let retryDelay = 1_000

  const waitBeforeReconnect = (milliseconds) =>
    new Promise((resolve) => {
      finishRetryWait = resolve
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        finishRetryWait = undefined
        resolve()
      }, milliseconds)
    })

  const run = async () => {
    while (!stopped) {
      try {
        for await (const event of ctx.event.subscribe({
          types: EVENT_TYPES,
          signal: controller.signal,
        })) {
          retryDelay = 1_000
          try {
            await monitor.handleEvent(event)
          } catch (error) {
            console.error(`[context-compaction-trigger] Event failed: ${messageOf(error)}`)
          }
        }
        if (!stopped) throw new Error("OpenCode event stream ended")
      } catch (error) {
        if (stopped || controller.signal.aborted) break
        console.error(`[context-compaction-trigger] Event stream failed: ${messageOf(error)}`)
        await waitBeforeReconnect(retryDelay)
        retryDelay = Math.min(retryDelay * 2, 15_000)
      }
    }
  }

  void run()

  return () => {
    stopped = true
    controller.abort()
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    finishRetryWait?.()
    monitor.dispose()
  }
}

// Named only for the local unit tests. OpenCode uses the default export.
export const internals = {
  EVENT_TYPES,
  contextTokens,
  createMonitor,
  readLimit,
}

export default {
  id: "context-compaction-trigger",
  setup,
}
