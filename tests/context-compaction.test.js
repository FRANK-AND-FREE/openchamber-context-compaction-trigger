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

const event = (type, sessionID) => ({ type, data: { sessionID } })

function fakeContext(session, compactImpl) {
  const calls = { get: [], compact: [] }
  const ctx = {
    session: {
      async get(input) {
        calls.get.push(input)
        return session
      },
      async compact(input) {
        calls.compact.push(input)
        if (compactImpl) return compactImpl(input)
        return { id: "msg_inbox" }
      },
    },
  }
  return { ctx, calls }
}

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

test("lead sessions compact at the configured 200k threshold", async () => {
  const { ctx, calls } = fakeContext({ id: "ses_lead" })
  const monitor = internals.createMonitor(ctx, { leadTokens: 200_000, subagentTokens: 240_000 })

  await monitor.handleEvent(
    step("ses_lead", "msg_below", usage({ input: 198_999, output: 500, reasoning: 300, write: 200 })),
  )
  assert.equal(calls.compact.length, 0)

  await monitor.handleEvent(
    step("ses_lead", "msg_at", usage({ input: 199_000, output: 500, reasoning: 300, write: 200 })),
  )
  assert.deepEqual(calls.compact, [{ sessionID: "ses_lead", delivery: "queue" }])

  await monitor.handleEvent(
    step("ses_lead", "msg_above", usage({ input: 199_001, output: 500, reasoning: 300, write: 200 })),
  )
  assert.equal(calls.compact.length, 1)
  assert.equal(calls.get.length, 1)
  assert.equal(monitor.roles.get("ses_lead"), "lead")
})

test("child sessions use the independent 240k threshold and cache their role", async () => {
  const { ctx, calls } = fakeContext({ id: "ses_child", parentID: "ses_lead" })
  const monitor = internals.createMonitor(ctx, { leadTokens: 200_000, subagentTokens: 240_000 })

  await monitor.handleEvent(step("ses_child", "msg_1", usage({ input: 220_000 })))
  assert.equal(calls.compact.length, 0)

  await monitor.handleEvent(step("ses_child", "msg_2", usage({ input: 239_999 })))
  assert.equal(calls.compact.length, 0)

  await monitor.handleEvent(step("ses_child", "msg_3", usage({ input: 240_000 })))
  assert.equal(calls.compact.length, 1)
  assert.equal(calls.get.length, 1)
  assert.equal(monitor.roles.get("ses_child"), "subagent")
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
  assert.deepEqual(monitor.limits, { lead: 200_000, subagent: 240_000 })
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
        return { id: "msg_inbox" }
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
  assert.deepEqual(await compacted, { sessionID: "ses_lead", delivery: "queue" })
  assert.equal(subscription.types.includes("session.inbox.cancelled"), true)
  assert.equal(subscription.types.includes("session.step.ended"), true)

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
})
