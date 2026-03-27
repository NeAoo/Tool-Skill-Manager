# Tool & Skill Manager

Inspect the real model-visible tools and skills in OpenClaw, then enable or disable them from chat.

## What It Does

`Tool & Skill Manager` captures the exact tool list and skill list that were visible to the model at prompt-build time, based on the official OpenClaw `llm_input` plugin hook.

It adds two chat commands:

- `/tools`
- `/skills`

These commands let you:

- view the latest model-visible tools and skills
- view which tools are currently hidden by `tools.deny`
- view which skills are currently hidden by `skills.entries.*.enabled=false`
- disable tools directly from chat
- re-enable tools directly from chat
- disable skills directly from chat
- re-enable skills directly from chat

## Commands

### Tools

- `/tools`
- `/tools off 3 5`
- `/tools off feishu_sheet feishu_task_task`
- `/tools on 1 2`

### Skills

- `/skills`
- `/skills off 2 4`
- `/skills off "Agent Browser" summarize`
- `/skills on 1 2`

## Snapshot Behavior

The plugin stores its latest snapshot under the OpenClaw state directory and keeps a small catalog of previously seen tools and skills.

If no snapshot exists yet, `/tools` or `/skills` will automatically generate a minimal bootstrap snapshot using the configured default model. That bootstrap snapshot is clearly labeled and will be replaced by the next real captured run.

## How It Works

- Uses the official OpenClaw `llm_input` hook
- Parses the model-visible tool list from the captured system prompt
- Parses the model-visible skill list from the captured system prompt
- Writes state files for later inspection
- Updates `tools.deny` and `skills.entries.*.enabled` in `openclaw.json`

## Install

After publishing, users can install it with:

```bash
openclaw plugins install openclaw-tool-skill-manager
```

Or from a local folder:

```bash
openclaw plugins install ./tool-skill-manager
```

## License

MIT
