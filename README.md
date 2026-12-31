# Context Compaction Trigger

> [!NOTE]
> **AI-generated repository**
>
> This entire repository, including all source code, tests, configuration, and documentation, is AI-generated. It may contain errors, security issues, or omissions. Review it carefully before use.

An OpenChamber extension with an OpenCode plugin that requests OpenCode's existing compaction at centralized, model-independent token thresholds.

## Added value

Context Compaction Trigger adds centralized, absolute, role-specific trigger thresholds at step boundaries: separately for lead/top-level sessions and child/subagent sessions, independent of the model window. It supplements rather than disables OpenCode or OpenChamber automation, so another applicable mechanism can still compact earlier.

## Behavior

- **Top-level/lead sessions:** a compaction request is queued at approximately **200,000 tokens** by default.
- **Child/subagent sessions:** a compaction request is queued at approximately **240,000 tokens** by default.
- Both values can be changed under **Settings → Extensions → Context Compaction Trigger**. OpenChamber reloads the plugin when a value changes.
- Compaction requests use `delivery: "queue"` and therefore do not overtake waiting user messages.
- Duplicate requests, failed requests, and deleted sessions are handled. After an error, the plugin retries after 60 seconds at a later step.

There is no panel and no Node service. After installation, the plugin runs inside OpenCode with OpenCode's full permissions.

## Trigger visibility

When OpenCode confirms that a compaction started from this plugin's own request, the plugin logs the start immediately and schedules a synthetic chat notice for after the session becomes idle (`ctx.session.wait()`). This prevents the notice from being consumed as new work by the compaction's own drain. The notice names **Context Compaction Trigger**, the session role, the estimated token count, and the configured threshold that was reached. It uses `delivery: "queue"` and `resume: false`; submitting it after idle does not wake the agent, but the notice is stored as synthetic input and can later be included in model context.

The plugin gives each request an explicit `msg_...` ID and correlates it with `session.compaction.started` and `session.compaction.failed`. Plugin-owned start, completion, failure, and cancellation events are written to the OpenCode log with the request ID and trigger details. Automatic compactions, external manual compactions, and coalesced requests are **not** labeled as plugin-triggered; available reason and input IDs are logged as unattributed instead. If OpenCode coalesces a request with an existing inbox item or does not return the same ID, no plugin chat notice is emitted.

The chat notice depends on OpenCode/OpenChamber delivering and rendering synthetic notices; the detailed log remains available in the OpenCode server log. If live correlation is unavailable, events are logged as unattributed rather than guessed.

## Measurement limit

The estimate after a model step matches OpenCode's own calculation:

```text
input + cache.read + cache.write + output + reasoning
```

Tool results produced after the latest model response are not included until the next provider measurement. Triggering therefore happens at step boundaries and is not token-exact. Smaller native model windows may still trigger OpenCode's automatic compaction earlier.

Compaction summarizes older conversation history and is lossy. This extension provides trigger thresholds, not a hard abort limit or a usage/cost limit.

## Development

```sh
npm test
npm run check
npx bunx openchamber-guest-check
```

Important files:

- `package.json`: manifest and the two settings fields
- `plugin/index.js`: OpenCode plugin without imports
- `tests/context-compaction-trigger.test.js`: unit tests with a simulated OpenCode context
- `assets/icon.svg`: extension icon
- `.github/workflows/check.yml`: CI with tests and the OpenChamber package check

## Installation from GitHub

The extension can be installed on other instances using this link or through **Settings → Extensions** with the repository URL:

[Install Context Compaction Trigger](openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2FFRANK-AND-FREE%2Fopenchamber-context-compaction-trigger)

Repository URL:

```text
https://github.com/FRANK-AND-FREE/openchamber-context-compaction-trigger
```

## No warranty

The extension is provided without warranty. No guarantee can be made that it will work with every OpenChamber/OpenCode version, on every instance, or with every provider. Please test it in a test instance before production use.
