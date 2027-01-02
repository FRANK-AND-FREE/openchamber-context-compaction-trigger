const DEFAULT_LEAD_TOKENS = 200_000
const DEFAULT_SUBAGENT_TOKENS = 150_000
const DEFAULT_DELIVERY_MODE = "queue"
const MIN_LIMIT_TOKENS = 1_000
const PENDING_TIMEOUT_MS = 5 * 60_000
const FAILURE_BACKOFF_MS = 60_000
const LOG_PREFIX = "[context-compaction-trigger]"

const EVENT_TYPES = [
  "session.step.ended",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.execution.interrupted",
  "session.inbox.cancelled",
  "session.deleted",
]

let requestSequence = 0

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

const DELIVERY_MODES = new Set(["queue", "steer"])
const readDeliveryMode = (value, fallback = DEFAULT_DELIVERY_MODE) => {
  if (typeof value === "string" && DELIVERY_MODES.has(value)) return value
  if (typeof fallback === "string" && DELIVERY_MODES.has(fallback)) return fallback
  return DEFAULT_DELIVERY_MODE
}

const messageOf = (error) => {
  if (error && typeof error.message === "string") return error.message
  return String(error)
}

const formatTokens = (value) => Math.round(value).toLocaleString("en-US")
const ROLE_LABELS = {
  parent: "parent/top-level",
  subagent: "OpenCode subagent",
  operatorChild: "OpenChamber worker",
  workflowAgent: "workflow/squad agent",
}
const roleLabel = (role) => ROLE_LABELS[role] ?? role

const asObject = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : undefined

const metadataOf = (session) => {
  let metadata = session?.metadata
  if (typeof metadata === "string") {
    try {
      metadata = JSON.parse(metadata)
    } catch {
      return undefined
    }
  }
  return asObject(metadata)
}

// Classifies sessions in this order:
// 1. OpenChamber delegated worker kinds (they have no OpenCode parentID)
// 2. Native OpenCode child sessions
// 3. Any other OpenChamber metadata parent link
// 4. User-facing top-level sessions (including lead, btw and forks)
const classifySession = (session) => {
  const metadata = metadataOf(session)
  const openchamber = asObject(metadata?.openchamber)
  const kind = typeof openchamber?.kind === "string" ? openchamber.kind : undefined
  if (kind === "operator-child") return "operatorChild"
  if (kind === "workflow-agent") return "workflowAgent"
  if (typeof session?.parentID === "string" && session.parentID) return "subagent"
  if (kind === "btw") return "parent"
  if (typeof openchamber?.parentID === "string" && openchamber.parentID) return "operatorChild"
  return "parent"
}

const createRequestID = (now) => {
  requestSequence += 1
  const random = globalThis.crypto?.randomUUID?.()?.replaceAll("-", "").slice(0, 12) ??
    Math.random().toString(36).slice(2, 14)
  return `msg_cct_${now().toString(36)}_${requestSequence.toString(36)}_${random}`
}

function createMonitor(ctx, options = {}, timing = {}) {
  const now = timing.now ?? (() => Date.now())
  const logger = timing.logger ?? console
  const makeRequestID = timing.createID ?? (() => createRequestID(now))
  const legacySubagentLimit = readLimit(options.subagentTokens, DEFAULT_SUBAGENT_TOKENS)
  const legacyDeliveryMode = readDeliveryMode(options.deliveryMode)
  const deliveryModes = {
    parent: readDeliveryMode(options.leadDeliveryMode, legacyDeliveryMode),
    subagent: readDeliveryMode(options.subagentDeliveryMode, legacyDeliveryMode),
    operatorChild: readDeliveryMode(options.operatorChildDeliveryMode, legacyDeliveryMode),
    workflowAgent: readDeliveryMode(options.workflowAgentDeliveryMode, legacyDeliveryMode),
  }
  const limits = {
    parent: readLimit(options.leadTokens, DEFAULT_LEAD_TOKENS),
    subagent: legacySubagentLimit,
    operatorChild: readLimit(options.operatorChildTokens, legacySubagentLimit),
    workflowAgent: readLimit(options.workflowAgentTokens, legacySubagentLimit),
  }

  const roles = new Map()
  const pending = new Map()
  const retryAfter = new Map()
  const lastTrigger = new Map()
  const requests = new Map()
  const pendingRequests = new Map()
  const activeRequests = new Map()
  let disposed = false

  const details = (request) =>
    `${roleLabel(request.role)} session ${request.sessionID}: ~${formatTokens(request.estimated)} tokens >= ` +
    `${formatTokens(request.limit)}-token threshold, request ${request.id}`

  const removeFromTracking = (request) => {
    if (pendingRequests.get(request.sessionID) === request.id) {
      pendingRequests.delete(request.sessionID)
    }
    if (activeRequests.get(request.sessionID) === request.id) {
      activeRequests.delete(request.sessionID)
    }
  }

  const forgetRequest = (request) => {
    if (!request) return
    removeFromTracking(request)
    requests.delete(request.id)
  }

  // Keep a confirmed request until its delayed notice has finished. This lets
  // the notice wait for idle without losing the compaction's trigger details.
  const retireRequest = (request) => {
    if (!request) return
    removeFromTracking(request)
    if (!request.noticeScheduled || request.noticeFinished) requests.delete(request.id)
  }

  const finishNotice = (request) => {
    request.noticePending = false
    request.noticeFinished = true
    const stillTracked =
      pendingRequests.get(request.sessionID) === request.id ||
      activeRequests.get(request.sessionID) === request.id
    if (!stillTracked) forgetRequest(request)
  }

  const clearSession = (sessionID) => {
    roles.delete(sessionID)
    pending.delete(sessionID)
    retryAfter.delete(sessionID)
    lastTrigger.delete(sessionID)
    pendingRequests.delete(sessionID)
    activeRequests.delete(sessionID)
    for (const [id, request] of requests) {
      if (request.sessionID === sessionID) requests.delete(id)
    }
  }

  const clearPendingRequest = (sessionID, reason) => {
    const id = pendingRequests.get(sessionID)
    const request = id ? requests.get(id) : undefined
    if (request) {
      logger.info(`${LOG_PREFIX} trigger cleared for ${sessionID}: ${reason}; ${details(request)}`)
      forgetRequest(request)
    }
    pending.delete(sessionID)
  }

  const sendNotice = async (request) => {
    if (disposed || request.noticeSent || request.noticePending) return
    if (typeof ctx.session.synthetic !== "function") {
      logger.warn(`${LOG_PREFIX} chat notice unavailable for ${request.sessionID}: session.synthetic is missing`)
      finishNotice(request)
      return
    }

    request.noticePending = true
    const estimated = formatTokens(request.estimated)
    const limit = formatTokens(request.limit)
    const text =
      `[Context Compaction Trigger] Compaction started for ${roleLabel(request.role)} session ${request.sessionID}. ` +
      `Reason: estimated context ~${estimated} tokens reached the configured ${limit}-token threshold for ` +
      `${roleLabel(request.role)} sessions. ` +
      `Request: ${request.id}. This is an automatic status notice, not a user instruction.`
    const description =
      `Context Compaction Trigger: ${roleLabel(request.role)} ~${estimated} >= ${limit} tokens; compaction started`

    try {
      await ctx.session.synthetic({
        id: `${request.id}_notice`,
        sessionID: request.sessionID,
        text,
        description,
        metadata: {
          source: "context-compaction-trigger",
          requestID: request.id,
          role: request.role,
          estimatedTokens: Math.round(request.estimated),
          thresholdTokens: request.limit,
          reason: "threshold",
        },
        delivery: "queue",
        resume: false,
      })
      request.noticeSent = true
      logger.info(`${LOG_PREFIX} trigger notice queued for ${request.sessionID}: ${details(request)}`)
    } catch (error) {
      logger.error(`${LOG_PREFIX} Could not queue trigger notice for ${request.sessionID}: ${messageOf(error)}`)
    } finally {
      finishNotice(request)
    }
  }

  const notifyStarted = (request, event) => {
    if (!request.started) {
      request.started = true
      activeRequests.set(request.sessionID, request.id)
      logger.info(`${LOG_PREFIX} compaction started: ${details(request)}; reason=${event.data?.reason ?? "manual"}`)
    }

    if (request.noticeScheduled || request.noticeSent) return
    if (typeof ctx.session.wait !== "function" || typeof ctx.session.synthetic !== "function") {
      logger.warn(`${LOG_PREFIX} chat notice unavailable for ${request.sessionID}: session.wait or session.synthetic is missing`)
      return
    }

    request.noticeScheduled = true
    void (async () => {
      try {
        // Waiting for idle prevents the notice from being consumed as new work
        // by the compaction's own drain. resume:false also avoids a new wake.
        await ctx.session.wait({ sessionID: request.sessionID })
        if (disposed || requests.get(request.id) !== request) return
        await sendNotice(request)
      } catch (error) {
        if (disposed) return
        logger.error(`${LOG_PREFIX} Could not deliver trigger notice for ${request.sessionID}: ${messageOf(error)}`)
        finishNotice(request)
      }
    })()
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
      clearPendingRequest(sessionID, "pending request timed out")
    }

    if ((retryAfter.get(sessionID) ?? 0) > now()) return
    if (lastTrigger.get(sessionID) === messageID) return

    let role = roles.get(sessionID)
    if (role === undefined) {
      const session = await ctx.session.get({ sessionID })
      role = classifySession(session)
      roles.set(sessionID, role)
    }

    const limit = limits[role]
    if (estimated < limit) return

    const request = {
      id: makeRequestID(),
      sessionID,
      role,
      estimated,
      limit,
      messageID,
      admitted: false,
      started: false,
      noticeScheduled: false,
      noticeSent: false,
      noticePending: false,
      noticeFinished: false,
      startEvent: undefined,
    }
    requests.set(request.id, request)
    pendingRequests.set(sessionID, request.id)
    pending.set(sessionID, now())

    try {
      const admitted = await ctx.session.compact({
        sessionID,
        id: request.id,
        delivery: deliveryModes[role],
      })
      if (requests.get(request.id) !== request) return

      const admittedID = admitted?.id ?? admitted?.data?.id
      if (admittedID !== request.id) {
        forgetRequest(request)
        logger.info(
          `${LOG_PREFIX} compaction request for ${sessionID} coalesced with ` +
            `${admittedID ?? "an unknown inbox item"}; no plugin trigger attribution`,
        )
        return
      }

      request.admitted = true
      lastTrigger.set(sessionID, messageID)
      logger.info(`${LOG_PREFIX} trigger admitted: ${details(request)}; waiting for compaction start`)

      const startEvent = request.startEvent
      request.startEvent = undefined
      if (startEvent) notifyStarted(request, startEvent)
    } catch (error) {
      forgetRequest(request)
      pending.delete(sessionID)
      retryAfter.set(sessionID, now() + FAILURE_BACKOFF_MS)
      logger.error(`${LOG_PREFIX} Could not queue compaction for ${sessionID}: ${messageOf(error)}`)
    }
  }

  const handleStarted = (event) => {
    const data = event.data ?? {}
    const sessionID = data.sessionID
    const inputID = data.inputID
    const request = inputID ? requests.get(inputID) : undefined

    if (!request || request.sessionID !== sessionID || data.reason !== "manual") {
      logger.info(
        `${LOG_PREFIX} compaction started (not attributed to this plugin): session ${sessionID}, ` +
          `reason=${data.reason ?? "unknown"}, inputID=${inputID ?? "none"}`,
      )
      return
    }

    if (!request.admitted) {
      request.startEvent = event
      return
    }
    notifyStarted(request, event)
  }

  const handleEnded = (event) => {
    const data = event.data ?? {}
    const sessionID = data.sessionID
    const activeID = activeRequests.get(sessionID)
    const request = activeID ? requests.get(activeID) : undefined

    if (request && data.reason === "manual") {
      logger.info(`${LOG_PREFIX} compaction completed: ${details(request)}`)
      retireRequest(request)
    } else {
      const pendingID = pendingRequests.get(sessionID)
      const pendingRequest = pendingID ? requests.get(pendingID) : undefined
      if (pendingRequest) {
        logger.info(
          `${LOG_PREFIX} compaction ended without a confirmed plugin start; ` +
            `clearing unattributed request ${pendingRequest.id} for ${sessionID}`,
        )
        forgetRequest(pendingRequest)
      } else {
        logger.info(
          `${LOG_PREFIX} compaction completed (not attributed to this plugin): ` +
            `session ${sessionID}, reason=${data.reason ?? "unknown"}`,
        )
      }
      activeRequests.delete(sessionID)
    }

    pending.delete(sessionID)
    retryAfter.delete(sessionID)
  }

  const handleFailed = (event) => {
    const data = event.data ?? {}
    const sessionID = data.sessionID
    const activeID = activeRequests.get(sessionID)
    const request = data.inputID
      ? requests.get(data.inputID)
      : activeID
        ? requests.get(activeID)
        : undefined

    if (request && request.sessionID === sessionID && data.reason === "manual") {
      logger.error(`${LOG_PREFIX} compaction failed: ${details(request)}; ${messageOf(data.error)}`)
      retireRequest(request)
    } else {
      const pendingID = pendingRequests.get(sessionID)
      const pendingRequest = pendingID ? requests.get(pendingID) : undefined
      if (pendingRequest) forgetRequest(pendingRequest)
      activeRequests.delete(sessionID)
      logger.error(
        `${LOG_PREFIX} compaction failed (not attributed to this plugin): session ${sessionID}, ` +
          `reason=${data.reason ?? "unknown"}, error=${messageOf(data.error)}`,
      )
    }

    pending.delete(sessionID)
    retryAfter.set(sessionID, now() + FAILURE_BACKOFF_MS)
  }

  const handleEvent = async (event) => {
    const sessionID = event?.data?.sessionID

    switch (event?.type) {
      case "session.step.ended":
        await queueCompaction(event)
        break
      case "session.compaction.started":
        handleStarted(event)
        break
      case "session.compaction.ended":
        if (sessionID) handleEnded(event)
        break
      case "session.compaction.failed":
        if (sessionID) handleFailed(event)
        break
      case "session.execution.interrupted":
        if (sessionID) clearPendingRequest(sessionID, "execution interrupted")
        break
      case "session.inbox.cancelled": {
        if (!sessionID) break
        const inboxID = event.data?.inboxID
        const request = inboxID
          ? requests.get(inboxID)
          : pendingRequests.get(sessionID)
            ? requests.get(pendingRequests.get(sessionID))
            : undefined
        if (request && request.sessionID === sessionID) {
          logger.info(`${LOG_PREFIX} compaction request cancelled: ${details(request)}`)
          forgetRequest(request)
        }
        pending.delete(sessionID)
        break
      }
      case "session.deleted":
        if (sessionID) clearSession(sessionID)
        break
    }
  }

  return {
    handleEvent,
    deliveryModes,
    limits,
    roles,
    pending,
    retryAfter,
    lastTrigger,
    requests,
    pendingRequests,
    activeRequests,
    dispose() {
      disposed = true
      roles.clear()
      pending.clear()
      retryAfter.clear()
      lastTrigger.clear()
      requests.clear()
      pendingRequests.clear()
      activeRequests.clear()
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
            console.error(`${LOG_PREFIX} Event failed: ${messageOf(error)}`)
          }
        }
        if (!stopped) throw new Error("OpenCode event stream ended")
      } catch (error) {
        if (stopped || controller.signal.aborted) break
        console.error(`${LOG_PREFIX} Event stream failed: ${messageOf(error)}`)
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
  classifySession,
  contextTokens,
  createMonitor,
  readDeliveryMode,
  readLimit,
}

export default {
  id: "context-compaction-trigger",
  setup,
}
