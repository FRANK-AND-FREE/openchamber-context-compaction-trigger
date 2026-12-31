# Context Compaction Trigger

> [!NOTE]
> **AI-generated documentation**
>
> The entire project documentation, including this README, is AI-generated. It may contain errors or omissions and should be reviewed before use.

An OpenChamber extension with an OpenCode plugin that requests OpenCode's existing compaction at centralized, model-independent token thresholds.

## Default behavior and added value

This extension does not add compaction functionality to OpenChamber or OpenCode. It only requests compaction mechanisms that are already available.

- **OpenCode:** automatic compaction is enabled by default. Its threshold is relative to each model's usable context window, not a fixed token count. Current OpenCode V2 defaults reserve **15% of the window (at least 16,000 tokens)** and keep approximately **15,000 tokens** of recent conversation beside the summary. OpenChamber exposes these options under **Settings → Sessions → Compaction**, and project-level OpenCode configuration can override them.
- **OpenChamber:** depending on the version, OpenChamber can add its own session automation. As of December 2026, current `main` compacts an idle, marked lead after its provider cache expires when its context reaches **300,000 tokens**, or **75% of a smaller model window**. This sleep compaction can be disabled under **Settings → Chat → Leads**. It is not a general step-boundary threshold for every top-level and child session.

**Added value:** Context Compaction Trigger adds centralized, absolute, role-specific trigger thresholds at step boundaries: separately for lead/top-level sessions and child/subagent sessions, independent of the model window. It supplements rather than disables OpenCode or OpenChamber automation, so another applicable mechanism can still compact earlier.

Sources: [OpenCode compaction](https://opencode.ai/docs/compaction), [OpenChamber sleep-compaction change](https://github.com/openchamber/openchamber/commit/250b95c8873e86cf63069818cf6ec21129e7caec), and [OpenChamber session-lead documentation](https://github.com/openchamber/openchamber/blob/250b95c8873e86cf63069818cf6ec21129e7caec/packages/web/server/lib/session-lead/DOCUMENTATION.md).

## Behavior

- **Top-level/lead sessions:** a compaction request is queued at approximately **200,000 tokens** by default.
- **Child/subagent sessions:** a compaction request is queued at approximately **240,000 tokens** by default.
- Both values can be changed under **Settings → Extensions → Context Compaction Trigger**. OpenChamber reloads the plugin when a value changes.
- Compaction requests use `delivery: "queue"` and therefore do not overtake waiting user messages.
- Duplicate requests, failed requests, and deleted sessions are handled. After an error, the plugin retries after 60 seconds at a later step.

There is no panel and no Node service. After installation, the plugin runs inside OpenCode with OpenCode's full permissions.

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
