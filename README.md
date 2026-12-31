# Context Compaction

> [!NOTE]
> **AI-generated documentation**
>
> The entire project documentation, including this README, is AI-generated. It may contain errors or omissions and should be reviewed before use.

A local OpenChamber extension with an OpenCode plugin for centralized, model-independent compaction thresholds.

## Behavior

- **Top-level/lead sessions:** compaction starts at approximately **200,000 tokens** by default.
- **Child/subagent sessions:** compaction starts at approximately **240,000 tokens** by default.
- Both values can be changed under **Settings → Extensions → Context Compaction**. OpenChamber reloads the plugin when a value changes.
- Compaction requests use `delivery: "queue"` and therefore do not overtake waiting user messages.
- Duplicate requests, failed requests, and deleted sessions are handled. After an error, the plugin retries after 60 seconds at a later step.

There is no panel and no Node service. After installation, the plugin runs inside OpenCode with OpenCode's full permissions.

## Measurement limit

The estimate after a model step matches OpenCode's own calculation:

```text
input + cache.read + cache.write + output + reasoning
```

Tool results produced after the latest model response are not included until the next provider measurement. Triggering therefore happens at step boundaries and is not token-exact. Smaller native model windows may still trigger OpenCode's automatic compaction earlier.

Compaction summarizes older conversation history and is lossy. This extension provides a compaction threshold, not a hard abort limit or a usage/cost limit.

## Development

```sh
npm test
npm run check
npx bunx openchamber-guest-check
```

Important files:

- `package.json`: manifest and the two settings fields
- `plugin/index.js`: OpenCode plugin without imports
- `tests/context-compaction.test.js`: unit tests with a simulated OpenCode context
- `assets/icon.svg`: extension icon
- `.github/workflows/check.yml`: CI with tests and the OpenChamber package check

## Installation from GitHub

After the repository has been published, the extension can be installed on other instances using this link or through **Settings → Extensions** with the repository URL:

[Install Context Compaction](openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2FFRANK-AND-FREE%2Fopenchamber-context-compaction)

Repository URL:

```text
https://github.com/FRANK-AND-FREE/openchamber-context-compaction
```

## No warranty

The extension is provided without warranty. No guarantee can be made that it will work with every OpenChamber/OpenCode version, on every instance, or with every provider. Please test it in a test instance before production use.
