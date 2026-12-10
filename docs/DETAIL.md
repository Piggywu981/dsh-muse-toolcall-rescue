# Muse tool-call rescue

Some Muse routes emit tool calls as visible `atem:`/`antml:` XML in the
assistant text instead of using the native structured tool-call channel. The
raw markup is shown to the user and nothing is executed.

This bundle handles the leak on two layers:

1. **Prevention** — a system-prompt section (`tool-calling:native-only`)
   instructs the model to call tools only through the native channel and to
   never write tool-call markup as text.
2. **Rescue** — an `llm/stream` waterfall listener scans assistant text
   blocks. A complete leaked `<...function_calls>...` segment (or a bare
   `<...invoke>...`) is parsed — tolerating backtick-quoted attribute values —
   argument values are coerced against the declared tool schemas, the leaked
   markup is removed from the text, and the call is re-emitted as a proper
   native `tool-call` block. The finish reason is rewritten from `stop` to
   `tool-calls` when a rescue happened.

## Safety rules

- Rescue only runs for routes matching `modelPattern` (default `muse`,
  case-insensitive) against `provider/model`.
- A leaked call is executed only when its tool name exists in the declared
  tool list for that request. Unknown tools and unparseable segments are
  passed through as ordinary text, so no content is lost.
- Ordinary text keeps streaming live; only a short possible-marker suffix
  and the contents of a suspected leaked segment are held back briefly.
- An aborted stream without a closing block is flushed verbatim — tool
  calls are never fabricated from an incomplete stream.

## Configuration

Set on the plugin row in `cordis.patch.yml`:

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Turn the whole plugin off. |
| `rescueToolCalls` | `true` | Stream rescue layer. |
| `promptGuard` | `true` | System-prompt prevention section. |
| `modelPattern` | `muse` | Regex (or literal) matched against `provider/model`. Use `.*` to apply to every model. |
