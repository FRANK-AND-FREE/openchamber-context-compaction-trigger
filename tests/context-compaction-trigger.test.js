import test from "node:test"
import assert from "node:assert/strict"
import plugin, { internals } from "../plugin/index.js"

const usage = ({
  input = 0,
  output = 0,
  reasoning = 0,
  read = 0,
  write = 0,
} = {}) => ({
  input,
  output,
  reasoning,
  cache: { read, write },
})

const step = (sessionID, messageID, tokens) => ({
  type: "session.step.ended",
  data: { sessionID, assistantMessageID: messageID, tokens },
})

const event = (type, sessionID, data = {}) => ({ type, data: { sessionID, ...data } })
const started = (sessionID, inputID, reason = "manual") =>
  event("session.compaction.started", sessionID, { inputID, reason })

function fakeContext(session, compactImpl, waitImpl) {
  const calls = { get: [], compact: [], synthetic: [], wait: [] }
  const ctx = {
    session: {
      async get(input) {
        calls.get.push(input)
        return session
      },
      async compact(input) {
        calls.compact.push(input)
        if (compactImpl) return compactImpl(input)
        return { id: input.id ?? "msg_inbox" }
      },
      async synthetic(input) {
        calls.synthetic.push(input)
        return { id: input.id ?? "msg_synthetic" }
      },
      async wait(input) {
        calls.wait.push(input)
        if (waitImpl) return waitImpl(input)
      },
    },
  }
  return { ctx, calls }
}

function fakeLogger() {
  const entries = { info: [], warn: [], error: [] }
  return {
    entries,
    info(message) { entries.info.push(message) },
    warn(message) { entries.warn.push(message) },
    error(message) { entries.error.push(message) },
  }
}

const flushNotices = () => new Promise((resolve) => setImmediate(resolve))

test("contextTokens matches OpenCode's measured post-step context", () => {
  assert.equal(
    internals.contextTokens(
      usage({ input: 100_000, output: 2_000, reasoning: 3_000, read: 50_000, write: 1_000 }),
    ),
    156_000,
  )
  assert.equal(internals.contextTokens(undefined), 0)
  assert.equal(internals.contextTokens(usage({ input: -5, read: Number.NaN })), 0)
})

test("classifySession separates parent, native subagent, OpenChamber worker and workflow agent sessions", () => {
  const { classifySession } = internals
  assert.equal(classifySession({ id: "ses_plain" }), "parent")
  assert.equal(
    classifySession({ id: "ses_lead", metadata: { openchamber: { lead: { at: 1 } } } }),
    "parent",
  )
  assert.equal(
    classifySession({
      id: "ses_btw",
      fork_session_id: "ses_parent",
      metadata: { openchamber: { kind: "btw", originalSessionID: "ses_parent" } },
    }),
    "parent",
  )
  assert.equal(
    classifySession({
      id: "ses_btw_promoted",
      fork_session_id: "ses_parent",
      metadata: { openchamber: { btwPromoted: true } },
    }),
    "parent",
  )
  assert.equal(classifySession({ id: "ses_native", parentID: "ses_parent" }), "subagent")
  assert.equal(
    classifySession({
      id: "ses_worker",
      metadata: { openchamber: { kind: "operator-child", parentID: "ses_parent" } },
    }),
    "operatorChild",
  )
  assert.equal(
    classifySession({
      id: "ses_remote",
      metadata: {
        openchamber: { kind: "operator-child", remoteOwner: { sessionId: "ses_parent" } },
      },
    }),
    "operatorChild",
  )
  assert.equal(
    classifySession({
      id: "ses_worker_string",
      metadata: '{"openchamber":{"kind":"operator-child","parentID":"ses_parent"}}',
    }),
    "operatorChild",
  )
  assert.equal(
    classifySession({
      id: "ses_both",
      parentID: "ses_native_parent",
      metadata: { openchamber: { kind: "operator-child", parentID: "ses_parent" } },
    }),
    "operatorChild",
  )
  assert.equal(
    classifySession({
      id: "ses_wf",
      metadata: {
        openchamber: { kind: "workflow-agent", parentID: "run_1", parentKind: "run", poolId: "pool_x" },
      },
    }),
    "workflowAgent",
  )
  assert.equal(
    classifySession({ id: "ses_unknown", metadata: { openchamber: { parentID: "ses_parent" } } }),
    "operatorChild",
  )
  assert.equal(classifySession({ id: "ses_bad_json", metadata: "not json" }), "parent")
})

test("parent sessions compact at the configured 200k threshold", async () => {
  const { ctx, calls } = fakeContext({ id: "ses_lead" })
  const monitor = internals.createMonitor(ctx, { leadTokens: 200_000, subagentTokens: 240_000 })

  await monitor.handleEvent(
    step("ses_lead", "msg_below", usage({ input: 198_999, output: 500, reasoning: 300, write: 200 })),
  )
  assert.equal(calls.compact.length, 0)

  await monitor.handleEvent(
    step("ses_lead", "msg_at", usage({ input: 199_000, output: 500, reasoning: 300, write: 200 })),
  )
  assert.equal(calls.compact.length, 1)
  assert.equal(calls.compact[0].sessionID, "ses_lead")
  assert.equal(calls.compact[0].delivery, "queue")
  assert.match(calls.compact[0].id, /^msg_cct_/)

  await monitor.handleEvent(
    step("ses_lead", "msg_above", usage({ input: 199_001, output: 500, reasoning: 300, write: 200 })),
  )
  assert.equal(calls.compact.length, 1)
  assert.equal(calls.get.length, 1)
  assert.equal(monitor.roles.get("ses_lead"), "parent")
})

test("native child sessions use the default 150k threshold and cache their role", async () => {
  const { ctx, calls } = fakeContext({ id: "ses_child", parentID: "ses_lead" })
  const monitor = internals.createMonitor(ctx)

  await monitor.handleEvent(step("ses_child", "msg_1", usage({ input: 149_000 })))
  assert.equal(calls.compact.length, 0)

  await monitor.handleEvent(step("ses_child", "msg_2", usage({ input: 149_999 })))
  assert.equal(calls.compact.length, 0)

  await monitor.handleEvent(step("ses_child", "msg_3", usage({ input: 150_000 })))
  assert.equal(calls.compact.length, 1)
  assert.equal(calls.get.length, 1)
  assert.equal(monitor.roles.get("ses_child"), "subagent")
})

test("OpenChamber operator-child sessions use their own worker threshold", async () => {
  const { ctx, calls } = fakeContext({
    id: "ses_worker",
    metadata: { openchamber: { kind: "operator-child", parentID: "ses_lead" } },
  })
  const monitor = internals.createMonitor(ctx, {
    leadTokens: 200_000,
    subagentTokens: 240_000,
    operatorChildTokens: 250_000,
  })

  await monitor.handleEvent(step("ses_worker", "msg_1", usage({ input: 249_999 })))
  assert.equal(calls.compact.length, 0)

  await monitor.handleEvent(step("ses_worker", "msg_2", usage({ input: 250_000 })))
  assert.equal(calls.compact.length, 1)
  assert.equal(calls.get.length, 1)
  assert.equal(monitor.roles.get("ses_worker"), "operatorChild")
})

test("workflow-agent sessions use their own workflow threshold", async () => {
  const { ctx, calls } = fakeContext({
    id: "ses_workflow",
    metadata: {
      openchamber: {
        kind: "workflow-agent",
        parentID: "run_1",
        parentKind: "run",
        poolId: "pool_x",
      },
    },
  })
  const monitor = internals.createMonitor(ctx, {
    leadTokens: 200_000,
    subagentTokens: 240_000,
    workflowAgentTokens: 260_000,
  })

  await monitor.handleEvent(step("ses_workflow", "msg_1", usage({ input: 259_999 })))
  assert.equal(calls.compact.length, 0)

  await monitor.handleEvent(step("ses_workflow", "msg_2", usage({ input: 260_000 })))
  assert.equal(calls.compact.length, 1)
  assert.equal(calls.get.length, 1)
  assert.equal(monitor.roles.get("ses_workflow"), "workflowAgent")
})

test("worker and workflow thresholds inherit subagentTokens when omitted", () => {
  const { ctx } = fakeContext({ id: "ses_lead" })
  const monitor = internals.createMonitor(ctx, { subagentTokens: 250_000 })
  assert.equal(monitor.limits.subagent, 250_000)
  assert.equal(monitor.limits.operatorChild, 250_000)
  assert.equal(monitor.limits.workflowAgent, 250_000)
})

test("delivery mode defaults to queue for every session type and can be configured per type", async () => {
  const defaultContext = fakeContext({ id: "ses_lead" })
  const defaultMonitor = internals.createMonitor(defaultContext.ctx)
  assert.deepEqual(defaultMonitor.deliveryModes, {
    parent: "queue",
    subagent: "queue",
    operatorChild: "queue",
    workflowAgent: "queue",
  })
  await defaultMonitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  assert.equal(defaultContext.calls.compact[0].delivery, "queue")

  const { ctx, calls } = fakeContext({
    id: "unused",
    parentID: "ses_parent",
    metadata: { openchamber: { kind: "operator-child", parentID: "ses_parent" } },
  })
  const monitor = internals.createMonitor(ctx, {
    leadDeliveryMode: "steer",
    subagentDeliveryMode: "queue",
    operatorChildDeliveryMode: "steer",
    workflowAgentDeliveryMode: "queue",
  })
  assert.deepEqual(monitor.deliveryModes, {
    parent: "steer",
    subagent: "queue",
    operatorChild: "steer",
    workflowAgent: "queue",
  })
})

test("each session type uses its own configured delivery mode", async () => {
  const sessions = {
    ses_parent: { id: "ses_parent" },
    ses_subagent: { id: "ses_subagent", parentID: "ses_parent" },
    ses_worker: {
      id: "ses_worker",
      metadata: { openchamber: { kind: "operator-child", parentID: "ses_parent" } },
    },
    ses_workflow: {
      id: "ses_workflow",
      metadata: { openchamber: { kind: "workflow-agent", parentID: "run_1" } },
    },
  }
  const { ctx, calls } = fakeContext(null)
  ctx.session.get = async (input) => sessions[input.sessionID]
  const monitor = internals.createMonitor(ctx, {
    leadDeliveryMode: "steer",
    subagentDeliveryMode: "queue",
    operatorChildDeliveryMode: "steer",
    workflowAgentDeliveryMode: "queue",
  })

  await monitor.handleEvent(step("ses_parent", "msg_parent", usage({ input: 200_000 })))
  await monitor.handleEvent(step("ses_subagent", "msg_subagent", usage({ input: 150_000 })))
  await monitor.handleEvent(step("ses_worker", "msg_worker", usage({ input: 150_000 })))
  await monitor.handleEvent(step("ses_workflow", "msg_workflow", usage({ input: 150_000 })))

  assert.deepEqual(
    calls.compact.map((request) => [request.sessionID, request.delivery]),
    [
      ["ses_parent", "steer"],
      ["ses_subagent", "queue"],
      ["ses_worker", "steer"],
      ["ses_workflow", "queue"],
    ],
  )
})

test("legacy deliveryMode is a fallback for session types without their own mode", () => {
  const { ctx } = fakeContext({ id: "ses_lead" })
  const legacy = internals.createMonitor(ctx, { deliveryMode: "steer" })
  assert.deepEqual(legacy.deliveryModes, {
    parent: "steer",
    subagent: "steer",
    operatorChild: "steer",
    workflowAgent: "steer",
  })

  const mixed = internals.createMonitor(ctx, {
    deliveryMode: "steer",
    subagentDeliveryMode: "queue",
  })
  assert.deepEqual(mixed.deliveryModes, {
    parent: "steer",
    subagent: "queue",
    operatorChild: "steer",
    workflowAgent: "steer",
  })
})

test("invalid delivery modes fall back to queue", async () => {
  const { ctx, calls } = fakeContext({ id: "ses_lead" })
  const monitor = internals.createMonitor(ctx, {
    deliveryMode: "invalid",
    leadDeliveryMode: "invalid",
    subagentDeliveryMode: 42,
  })
  assert.deepEqual(monitor.deliveryModes, {
    parent: "queue",
    subagent: "queue",
    operatorChild: "queue",
    workflowAgent: "queue",
  })
  assert.equal(internals.readDeliveryMode("steer"), "steer")
  assert.equal(internals.readDeliveryMode(undefined), "queue")
  assert.equal(internals.readDeliveryMode(42), "queue")
  assert.equal(internals.readDeliveryMode("bogus"), "queue")
  assert.equal(internals.readDeliveryMode("bogus", "steer"), "steer")
  assert.equal(internals.readDeliveryMode(undefined, "bogus"), "queue")

  await monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  assert.equal(calls.compact[0].delivery, "queue")
})

test("pending compaction is not queued twice and a later step can trigger again", async () => {
  const { ctx, calls } = fakeContext({ id: "ses_lead" })
  const monitor = internals.createMonitor(ctx)

  await monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  await monitor.handleEvent(step("ses_lead", "msg_2", usage({ input: 201_000 })))
  assert.equal(calls.compact.length, 1)

  await monitor.handleEvent(event("session.compaction.ended", "ses_lead"))
  await monitor.handleEvent(step("ses_lead", "msg_3", usage({ input: 202_000 })))
  assert.equal(calls.compact.length, 2)
})

test("failed requests back off instead of retrying on every step", async () => {
  let now = 1_000
  let attempts = 0
  const { ctx, calls } = fakeContext({ id: "ses_lead" }, () => {
    attempts += 1
    throw new Error("busy")
  })
  const monitor = internals.createMonitor(ctx, {}, { now: () => now })

  await monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  assert.equal(attempts, 1)

  now += 1_000
  await monitor.handleEvent(step("ses_lead", "msg_2", usage({ input: 201_000 })))
  assert.equal(attempts, 1)

  now += 60_000
  await monitor.handleEvent(step("ses_lead", "msg_3", usage({ input: 202_000 })))
  assert.equal(attempts, 2)
  assert.equal(calls.compact.length, 2)
})

test("invalid options fall back to the documented defaults", () => {
  const { ctx } = fakeContext({ id: "ses_lead" })
  const monitor = internals.createMonitor(ctx, { leadTokens: 0, subagentTokens: Number.NaN })
  assert.deepEqual(monitor.limits, {
    parent: 200_000,
    subagent: 150_000,
    operatorChild: 150_000,
    workflowAgent: 150_000,
  })
  monitor.dispose()
  assert.equal(monitor.pending.size, 0)
  assert.equal(monitor.roles.size, 0)
})

test("a cancelled inbox item clears the pending state", async () => {
  const { ctx, calls } = fakeContext({ id: "ses_lead" })
  const monitor = internals.createMonitor(ctx)

  await monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  assert.equal(monitor.pending.has("ses_lead"), true)

  await monitor.handleEvent(event("session.inbox.cancelled", "ses_lead"))
  assert.equal(monitor.pending.has("ses_lead"), false)

  await monitor.handleEvent(step("ses_lead", "msg_2", usage({ input: 201_000 })))
  assert.equal(calls.compact.length, 2)
})

test("default export subscribes with the options and cleans up", async () => {
  let subscription
  let notifyCompact
  const compacted = new Promise((resolve) => {
    notifyCompact = resolve
  })
  const ctx = {
    options: { leadTokens: 1_000, subagentTokens: 2_000 },
    session: {
      async get() {
        return { id: "ses_lead" }
      },
      async compact(input) {
        notifyCompact(input)
        return { id: input.id }
      },
    },
    event: {
      subscribe(input) {
        subscription = input
        return (async function* () {
          yield step("ses_lead", "msg_1", usage({ input: 1_000 }))
          await new Promise((resolve) => {
            input.signal.addEventListener("abort", resolve, { once: true })
          })
        })()
      },
    },
  }

  const cleanup = await plugin.setup(ctx)
  const compactRequest = await compacted
  assert.equal(compactRequest.sessionID, "ses_lead")
  assert.equal(compactRequest.delivery, "queue")
  assert.match(compactRequest.id, /^msg_cct_/)
  assert.equal(subscription.types.includes("session.inbox.cancelled"), true)
  assert.equal(subscription.types.includes("session.step.ended"), true)
  assert.equal(subscription.types.includes("session.compaction.started"), true)

  cleanup()
  assert.equal(subscription.signal.aborted, true)
})

test("deleted sessions are forgotten", async () => {
  const { ctx } = fakeContext({ id: "ses_lead" })
  const monitor = internals.createMonitor(ctx)
  await monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  assert.equal(monitor.roles.has("ses_lead"), true)

  await monitor.handleEvent(event("session.deleted", "ses_lead"))
  assert.equal(monitor.roles.has("ses_lead"), false)
  assert.equal(monitor.pending.has("ses_lead"), false)
  assert.equal(monitor.lastTrigger.has("ses_lead"), false)
  assert.equal(monitor.requests.size, 0)
  assert.equal(monitor.activeRequests.size, 0)
})

test("a confirmed plugin start queues an explanatory chat notice and logs completion", async () => {
  const { ctx, calls } = fakeContext({ id: "ses_lead" })
  const logger = fakeLogger()
  let sequence = 0
  const monitor = internals.createMonitor(
    ctx,
    { leadTokens: 200_000 },
    { logger, createID: () => `msg_cct_test_${++sequence}` },
  )

  await monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  const requestID = calls.compact[0].id
  await monitor.handleEvent(started("ses_lead", requestID))
  await flushNotices()

  assert.equal(calls.synthetic.length, 1)
  const notice = calls.synthetic[0]
  assert.equal(notice.id, `${requestID}_notice`)
  assert.equal(notice.sessionID, "ses_lead")
  assert.equal(notice.delivery, "queue")
  assert.equal(notice.resume, false)
  assert.equal(notice.metadata.source, "context-compaction-trigger")
  assert.equal(notice.metadata.requestID, requestID)
  assert.equal(notice.metadata.estimatedTokens, 200_000)
  assert.equal(notice.metadata.thresholdTokens, 200_000)
  assert.match(notice.text, /Context Compaction Trigger/)
  assert.match(notice.text, /200,000 tokens/)
  assert.match(notice.text, /threshold for parent\/top-level sessions/)
  assert.match(notice.description, /compaction started/)

  await monitor.handleEvent(started("ses_lead", requestID))
  await flushNotices()
  assert.equal(calls.synthetic.length, 1)

  await monitor.handleEvent(event("session.compaction.ended", "ses_lead", { reason: "manual" }))
  assert.equal(monitor.pending.has("ses_lead"), false)
  assert.equal(monitor.requests.size, 0)
  assert.equal(
    logger.entries.info.some((line) => line.includes("compaction completed") && line.includes(requestID)),
    true,
  )
})

test("a start event arriving before compact returns is held until admission", async () => {
  let resolveCompact
  const { ctx, calls } = fakeContext({ id: "ses_lead" }, (input) =>
    new Promise((resolve) => {
      resolveCompact = () => resolve({ id: input.id })
    }),
  )
  const monitor = internals.createMonitor(ctx, {}, { createID: () => "msg_cct_early" })
  const triggering = monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(calls.compact.length, 1)
  await monitor.handleEvent(started("ses_lead", "msg_cct_early"))
  assert.equal(calls.synthetic.length, 0)

  resolveCompact()
  await triggering
  await flushNotices()
  assert.equal(calls.synthetic.length, 1)
  assert.equal(calls.synthetic[0].metadata.requestID, "msg_cct_early")
})

test("coalesced and automatic compactions are not labeled as plugin triggers", async () => {
  const { ctx, calls } = fakeContext({ id: "ses_lead" }, () => ({ id: "msg_external" }))
  const logger = fakeLogger()
  const monitor = internals.createMonitor(ctx, {}, { logger, createID: () => "msg_cct_own" })

  await monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  await monitor.handleEvent(started("ses_lead", "msg_external"))
  await monitor.handleEvent(started("ses_lead", undefined, "auto"))

  assert.equal(calls.synthetic.length, 0)
  assert.equal(logger.entries.info.some((line) => line.includes("coalesced")), true)
  assert.equal(logger.entries.info.some((line) => line.includes("not attributed")), true)
})

test("an automatic start cannot claim an admitted plugin request", async () => {
  const { ctx, calls } = fakeContext({ id: "ses_lead" })
  const monitor = internals.createMonitor(ctx, {}, { createID: () => "msg_cct_own" })

  await monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  await monitor.handleEvent(started("ses_lead", undefined, "auto"))

  assert.equal(calls.synthetic.length, 0)
  assert.equal(monitor.activeRequests.has("ses_lead"), false)
})

test("a failed own compaction logs the trigger reason and applies backoff", async () => {
  let now = 1_000
  const { ctx } = fakeContext({ id: "ses_lead" })
  const logger = fakeLogger()
  const monitor = internals.createMonitor(
    ctx,
    {},
    { now: () => now, logger, createID: () => "msg_cct_failure" },
  )

  await monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  await monitor.handleEvent(started("ses_lead", "msg_cct_failure"))
  await flushNotices()
  await monitor.handleEvent(
    event("session.compaction.failed", "ses_lead", {
      inputID: "msg_cct_failure",
      reason: "manual",
      error: { message: "provider unavailable" },
    }),
  )

  assert.equal(monitor.pending.has("ses_lead"), false)
  assert.equal(monitor.retryAfter.get("ses_lead"), 61_000)
  assert.equal(
    logger.entries.error.some(
      (line) =>
        line.includes("compaction failed") &&
        line.includes("200,000") &&
        line.includes("provider unavailable"),
    ),
    true,
  )
})

test("a notice failure does not break compaction tracking", async () => {
  const { ctx, calls } = fakeContext({ id: "ses_lead" })
  const logger = fakeLogger()
  ctx.session.synthetic = async () => {
    throw new Error("notice unavailable")
  }
  const monitor = internals.createMonitor(ctx, {}, { logger, createID: () => "msg_cct_notice" })

  await monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  await monitor.handleEvent(started("ses_lead", "msg_cct_notice"))
  await flushNotices()
  assert.equal(monitor.activeRequests.get("ses_lead"), "msg_cct_notice")
  assert.equal(logger.entries.error.some((line) => line.includes("notice unavailable")), true)

  await monitor.handleEvent(event("session.compaction.ended", "ses_lead", { reason: "manual" }))
  assert.equal(monitor.pending.has("ses_lead"), false)
  assert.equal(calls.compact.length, 1)
})

test("the chat notice waits until the session is idle", async () => {
  let resolveWait
  const { ctx, calls } = fakeContext({ id: "ses_lead" }, undefined, () =>
    new Promise((resolve) => {
      resolveWait = resolve
    }),
  )
  const monitor = internals.createMonitor(ctx, {}, { createID: () => "msg_cct_idle" })

  await monitor.handleEvent(step("ses_lead", "msg_1", usage({ input: 200_000 })))
  await monitor.handleEvent(started("ses_lead", "msg_cct_idle"))
  await flushNotices()
  assert.equal(calls.wait.length, 1)
  assert.equal(calls.synthetic.length, 0)

  resolveWait()
  await flushNotices()
  assert.equal(calls.synthetic.length, 1)
  assert.equal(calls.synthetic[0].resume, false)
  assert.equal(calls.synthetic[0].delivery, "queue")
})
