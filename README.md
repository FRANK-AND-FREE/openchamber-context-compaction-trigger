# Context Compaction Trigger

> [!NOTE]
> **AI-generated repository**
>
> This entire repository, including all source code, tests, configuration, and documentation, is AI-generated. It may contain errors, security issues, or omissions. Review it carefully before use.

An OpenChamber extension with an OpenCode plugin that requests OpenCode's compaction at model-independent token thresholds.

## Thresholds

| Session type | Detection | Default |
|---|---|---|
| Parent session (top-level, lead, `btw`, forks) | no parent link | 200,000 tokens |
| Native OpenCode subagent | `session.parentID` | 150,000 tokens |
| OpenChamber worker (e.g. ownWork) | `metadata.openchamber.kind = "operator-child"` | 150,000 tokens |
| Workflow/squad agent | `metadata.openchamber.kind = "workflow-agent"` | 150,000 tokens |

Classification checks `openchamber.kind` first, then `session.parentID`, then any other `metadata.openchamber.parentID` (worker fallback); everything else is a parent session. This also catches OpenChamber workers that are top-level in OpenCode (`parent_id = null`).

All four thresholds can be changed under **Settings → Extensions → Context Compaction Trigger**. The option IDs `leadTokens` and `subagentTokens` are kept for compatibility; the new fields are `operatorChildTokens` and `workflowAgentTokens` (if omitted, they inherit `subagentTokens`).

Compaction requests default to `delivery: "queue"` and do not overtake waiting user messages. Each session type has its own delivery mode option (`leadDeliveryMode`, `subagentDeliveryMode`, `operatorChildDeliveryMode`, `workflowAgentDeliveryMode`), which can be switched to `steer` to run the compaction before the next model call even during a long turn. `steer` may compact before findings are saved to files, so use it deliberately for long-running sessions. A legacy `deliveryMode` option, if present, applies as a fallback to session types without their own delivery mode. Duplicate, failed and deleted sessions are handled; failed requests retry after 60 seconds.

## Notices and logs

When OpenCode confirms a compaction started from a plugin request, the plugin logs it and queues a synthetic chat notice after the session becomes idle. Each request has an explicit `msg_...` ID, correlated with `session.compaction.started` and `session.compaction.failed`. Automatic, external and coalesced compactions are not labeled as plugin-triggered.

The notice is synthetic input (`delivery: "queue"`, `resume: false`), so it does not wake the agent and may later appear in model context. If correlation fails, events are logged as unattributed.

## Measurement

The estimate matches OpenCode's post-step calculation:

```text
input + cache.read + cache.write + output + reasoning
```

Tool results from after the latest response count at the next provider measurement, so triggering happens at step boundaries and is not token-exact. Smaller native model windows may still trigger OpenCode compaction earlier. These thresholds are not a hard abort or cost limit; compaction is lossy.

## Development

```sh
npm test
npm run check
npx bunx openchamber-guest-check
```

Key files: `package.json` (manifest and settings), `plugin/index.js` (plugin without imports), `tests/context-compaction-trigger.test.js`, `assets/icon.svg`, `.github/workflows/check.yml`.

## Installation

Install via **Settings → Extensions** using the repository URL, or use this link:

[Install Context Compaction Trigger](openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2FFRANK-AND-FREE%2Fopenchamber-context-compaction-trigger)

```text
https://github.com/FRANK-AND-FREE/openchamber-context-compaction-trigger
```

There is no panel or Node service. The plugin runs inside OpenCode with OpenCode's full permissions.

## No warranty

Provided without warranty. Test it in a test instance before production use.