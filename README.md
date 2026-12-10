# Muse tool-call rescue

DSH bundle that stops Muse from leaking tool calls as visible
`atem:`/`antml:` XML text. It adds a native-tool-call prompt guard and
rescues complete leaked calls into real tool calls via the `llm/stream`
waterfall. See `docs/DETAIL.md` for behavior, safety rules, and config.

Tests: `node --test index.test.mjs`
