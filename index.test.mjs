import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, rescueText, LeakScanner, parseLeakedToolCalls } from './index.js'

const BT = String.fromCharCode(96)
const T = (s) => '<' + 'atem:' + s + '>'
const TC = (s) => '</' + 'atem:' + s + '>'
const TA = (s) => '<' + 'antml:' + s + '>'
const TAC = (s) => '</' + 'antml:' + s + '>'
const P = (name, value) => T('parameter name="' + name + '"') + value + TC('parameter')
const PBT = (name, value) => T('parameter name=' + BT + name + BT) + value + TC('parameter')

const TOOLS = [
  {
    name: 'write',
    description: 'Write a file',
    parameters: {
      type: 'object',
      properties: { file_path: { type: 'string' }, content: { type: 'string' } },
    },
  },
  {
    name: 'read',
    description: 'Read a file',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        offset: { type: 'integer' },
        verbose: { type: 'boolean' },
      },
    },
  },
]

const leakedWrite =
  'before ' + T('function_calls') + T('invoke name="write"') +
  PBT('file_path', 'D:\\Github\\x\\PortModalDialogTest.cs') +
  P('content', '// test code\nvar x = 1 < 2;') +
  TC('invoke') + TC('function_calls') + ' after'

test('screenshot-style backtick attribute leak is rescued', () => {
  const { text, calls } = rescueText(leakedWrite, TOOLS)
  assert.equal(text, 'before  after')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'write')
  assert.equal(calls[0].arguments.file_path, 'D:\\Github\\x\\PortModalDialogTest.cs')
  assert.match(calls[0].arguments.content, /var x = 1 < 2;/)
})

test('antml wrapper with schema coercion for integer and boolean', () => {
  const leaked =
    TA('function_calls') + TA('invoke name="read"') +
    P('file_path', 'a.ts') + P('offset', '42') + P('verbose', 'true') +
    TAC('invoke') + TAC('function_calls')
  const parsed = parseLeakedToolCalls(leaked, TOOLS)
  assert.equal(parsed.valid, true)
  assert.deepEqual(parsed.calls[0].arguments, { file_path: 'a.ts', offset: 42, verbose: true })
})

test('unknown tool is left as text, nothing executed', () => {
  const leaked =
    T('function_calls') + T('invoke name="delete_everything"') +
    P('target', 'x') + TC('invoke') + TC('function_calls')
  const { text, calls } = rescueText(leaked, TOOLS)
  assert.equal(calls.length, 0)
  assert.equal(text, leaked)
})

test('channel-name invoke with path alias is inferred as the unique matching tool', () => {
  const leaked =
    T('function_calls') + T('invoke name="commentary"') +
    P('path', 'D:\\Github\\x\\PortSparkTest.cs') + P('content', 'class X {}') +
    TC('invoke') + TC('function_calls')
  const { text, calls } = rescueText(leaked, TOOLS)
  assert.equal(text, '')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'write')
  assert.equal(calls[0].arguments.file_path, 'D:\\Github\\x\\PortSparkTest.cs')
  assert.equal(calls[0].arguments.content, 'class X {}')
})

test('ambiguous inference (two tools fit the params) stays as text', () => {
  const twinTools = [
    ...TOOLS,
    {
      name: 'write_copy',
      description: 'Write a copy',
      parameters: {
        type: 'object',
        properties: { file_path: { type: 'string' }, content: { type: 'string' } },
      },
    },
  ]
  const leaked =
    T('function_calls') + T('invoke name="commentary"') +
    P('path', 'a.ts') + P('content', 'x') +
    TC('invoke') + TC('function_calls')
  const { text, calls } = rescueText(leaked, twinTools)
  assert.equal(calls.length, 0)
  assert.equal(text, leaked)
})

test('nested name/arguments meta invoke unwraps to the inner tool', () => {
  const editTools = [
    ...TOOLS,
    {
      name: 'edit',
      description: 'Edit a file',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
      },
    },
  ]
  const argsJson = JSON.stringify({
    file_path: 'D:\\Github\\x\\Verify-Package.ps1',
    old_string: 'recordedAt = 1',
    new_string: 'splitsDir = 2\nrecordedAt = 1',
  })
  const leaked =
    T('function_calls') + T('invoke name="commentary"') +
    P('invoke', '') + P('name', 'edit') + P('arguments', argsJson) +
    TC('invoke') + TC('function_calls')
  const { text, calls } = rescueText(leaked, editTools)
  assert.equal(text, '')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'edit')
  assert.equal(calls[0].arguments.file_path, 'D:\\Github\\x\\Verify-Package.ps1')
  assert.equal(calls[0].arguments.new_string, 'splitsDir = 2\nrecordedAt = 1')
})

test('broken arguments JSON salvages file_path and merges sibling params', () => {
  const editTools = [
    ...TOOLS,
    {
      name: 'edit',
      description: 'Edit a file',
      parameters: {
        type: 'object',
        required: ['file_path', 'old_string', 'new_string'],
        properties: {
          file_path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
      },
    },
  ]
  const leaked =
    T('function_calls') + T('invoke name="commentary"') +
    P('invoke', '') + P('name', 'edit') +
    P('arguments', '{"file_path":"D:\\\\Github\\\\x\\\\Apply-Fixes.ps1", "old_string">') +
    P('old_string', '# Registered fixes: AAA') +
    P('new_string', '# Registered fixes: BBB') +
    TC('invoke') + TC('function_calls')
  const { text, calls } = rescueText(leaked, editTools)
  assert.equal(text, '')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'edit')
  assert.equal(calls[0].arguments.file_path, 'D:\\Github\\x\\Apply-Fixes.ps1')
  assert.equal(calls[0].arguments.old_string, '# Registered fixes: AAA')
  assert.equal(calls[0].arguments.new_string, '# Registered fixes: BBB')
})

test('direct edit invoke with large script content is rescued', () => {
  const editTools = [
    ...TOOLS,
    {
      name: 'edit',
      description: 'Edit a file',
      parameters: {
        type: 'object',
        required: ['file_path', 'old_string', 'new_string'],
        properties: {
          file_path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
      },
    },
  ]
  const newString = [
    "@{ Dir = '099_System.IO.Hashing'; Pattern = '\\bThrowHelper\\b'; Replace = 'ThrowHelper099' },",
    '# Nullable<T> artefact: type inferred per-site',
    "@{ Dir = '126_infiniteflight'; Pattern = '\\bNullable (?=Bounds)'; Replace = 'Rectangle? ' }",
  ].join('\n')
  const leaked =
    T('function_calls') + T('invoke name="edit"') +
    P('file_path', 'D:\\Github\\x\\Apply-DecompileFixes.ps1') +
    P('old_string', "@{ Dir = '099_System.IO.Hashing'; Pattern = '\\bThrowHelper\\b'; Replace = 'ThrowHelper099' })") +
    P('new_string', newString) +
    TC('invoke') + TC('function_calls')
  const { text, calls } = rescueText(leaked, editTools)
  assert.equal(text, '')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'edit')
  assert.equal(calls[0].arguments.new_string, newString)
})

test('arguments-only invoke infers pwsh from JSON keys and PowerShell idiom', () => {
  const shellTools = [
    ...TOOLS,
    {
      name: 'pwsh',
      description: 'Run PowerShell',
      parameters: {
        type: 'object',
        required: ['description', 'command'],
        properties: {
          description: { type: 'string' },
          command: { type: 'string' },
          timeoutMs: { type: 'number' },
          workdir: { type: 'string' },
        },
      },
    },
    {
      name: 'bash',
      description: 'Run bash',
      parameters: {
        type: 'object',
        required: ['description', 'command'],
        properties: {
          description: { type: 'string' },
          command: { type: 'string' },
          timeoutMs: { type: 'number' },
          workdir: { type: 'string' },
        },
      },
    },
  ]
  const argsJson = JSON.stringify({
    description: 'Merge sync branch into feat and push',
    command: "git status --short; git branch -vv | Select-String 'feat/shader|sync/vodka'; git checkout feat/shader-batch; git merge --ff-only sync/vodka-0.7.5; git log --oneline -3; git push origin feat/shader-batch",
    workdir: 'G:\\Leonida\\_port',
    timeoutMs: 600000,
  })
  const leaked =
    T('function_calls') + T('invoke name="commentary"') +
    P('arguments', argsJson) +
    TC('invoke') + TC('function_calls')
  const { text, calls } = rescueText(leaked, shellTools)
  assert.equal(text, '')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'pwsh')
  assert.equal(calls[0].arguments.timeoutMs, 600000)
  assert.equal(calls[0].arguments.workdir, 'G:\\Leonida\\_port')
  assert.match(calls[0].arguments.command, /Select-String/)
})

test('ambiguous shell command without idiom stays as text', () => {
  const shellTools = TOOLS.concat([
    {
      name: 'pwsh',
      description: 'Run PowerShell',
      parameters: {
        type: 'object',
        required: ['description', 'command'],
        properties: { description: { type: 'string' }, command: { type: 'string' } },
      },
    },
    {
      name: 'bash',
      description: 'Run bash',
      parameters: {
        type: 'object',
        required: ['description', 'command'],
        properties: { description: { type: 'string' }, command: { type: 'string' } },
      },
    },
  ])
  const leaked =
    T('function_calls') + T('invoke name="commentary"') +
    P('arguments', JSON.stringify({ description: 'List files', command: 'ls -la' })) +
    TC('invoke') + TC('function_calls')
  const { text, calls } = rescueText(leaked, shellTools)
  assert.equal(calls.length, 0)
  assert.equal(text, leaked)
})

test('broken arguments JSON (inner quotes, single backslashes) salvages to pwsh', () => {
  const shellTools = [
    ...TOOLS,
    {
      name: 'pwsh',
      description: 'Run PowerShell',
      parameters: {
        type: 'object',
        required: ['description', 'command'],
        properties: {
          description: { type: 'string' },
          command: { type: 'string' },
          timeoutMs: { type: 'number' },
          workdir: { type: 'string' },
        },
      },
    },
    {
      name: 'bash',
      description: 'Run bash',
      parameters: {
        type: 'object',
        required: ['description', 'command'],
        properties: {
          description: { type: 'string' },
          command: { type: 'string' },
          timeoutMs: { type: 'number' },
          workdir: { type: 'string' },
        },
      },
    },
  ]
  const rawBrokenJson =
    '{"description": "Build dev launcher release exe", ' +
    '"command": "cargo build --release --locked *> G:\\Leonida_tmp\\devbuild.log 2>&1; "DEV_EXIT=$LASTEXITCODE"; if ($LASTEXITCODE -eq 0) { $i = Get-Item target\\release\\leowenya-launcher.exe; "EXE $($i.Length)" } else { Get-Content G:\\Leonida_tmp\\devbuild.log -Tail 15 }", ' +
    '"workdir": "G:\\Leonida\\_port\\launcher\\src-tauri", "timeoutMs": 1200000}'
  const leaked =
    T('function_calls') + T('invoke name="commentary"') +
    P('arguments', rawBrokenJson) +
    TC('invoke') + TC('function_calls')
  const { text, calls } = rescueText(leaked, shellTools)
  assert.equal(text, '')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'pwsh')
  assert.equal(calls[0].arguments.timeoutMs, 1200000)
  assert.equal(calls[0].arguments.workdir, 'G:\\Leonida\\_port\\launcher\\src-tauri')
  assert.match(calls[0].arguments.command, /DEV_EXIT=\$LASTEXITCODE/)
  assert.match(calls[0].arguments.command, /Get-Content/)
})

test('arguments-only read with single-backslash path salvages via loose parse', () => {
  const fileTools = [
    {
      name: 'read',
      description: 'Read a file',
      parameters: {
        type: 'object',
        required: ['file_path'],
        properties: { file_path: { type: 'string' } },
      },
    },
    {
      name: 'write',
      description: 'Write a file',
      parameters: {
        type: 'object',
        required: ['file_path', 'content'],
        properties: { file_path: { type: 'string' }, content: { type: 'string' } },
      },
    },
    {
      name: 'edit',
      description: 'Edit a file',
      parameters: {
        type: 'object',
        required: ['file_path', 'old_string', 'new_string'],
        properties: {
          file_path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
      },
    },
  ]
  const rawBrokenJson = '{"file_path": "G:\\Leonida\\_port\\README.md"}'
  const leaked =
    T('function_calls') + T('invoke name="commentary"') +
    P('arguments', rawBrokenJson) +
    TC('invoke') + TC('function_calls')
  const { text, calls } = rescueText(leaked, fileTools)
  assert.equal(text, '')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'read')
  assert.equal(calls[0].arguments.file_path, 'G:\\Leonida\\_port\\README.md')
})

test('prose mentioning a marker without a call is unchanged', () => {
  const prose = 'The ' + 'atem:' + 'function_calls marker is mentioned, no call follows.'
  const { text, calls } = rescueText(prose, TOOLS)
  assert.equal(text, prose)
  assert.equal(calls.length, 0)
})

test('scanner works on tiny streaming chunks', () => {
  const scanner = new LeakScanner()
  let clean = ''
  for (let i = 0; i < leakedWrite.length; i += 3) {
    clean += scanner.push(leakedWrite.slice(i, i + 3))
  }
  clean += scanner.flush()
  assert.equal(clean, 'before  after')
  assert.equal(scanner.segments.length, 1)
  const parsed = parseLeakedToolCalls(scanner.segments[0], TOOLS)
  assert.equal(parsed.valid, true)
  assert.equal(parsed.calls[0].name, 'write')
})

function fakeCtx() {
  const handlers = {}
  const sections = []
  return {
    handlers,
    sections,
    effect(fn) { fn(); return () => {} },
    on(name, fn) { handlers[name] = fn; return () => {} },
    systemPrompt: {
      getSectionOrder() { return 500 },
      section(sec) { sections.push(sec); return () => {} },
    },
  }
}

async function runStream(handler, options, chunks) {
  async function* upstream() { for (const ch of chunks) yield ch }
  const out = []
  for await (const ch of handler(options, upstream)) out.push(ch)
  return out
}

test('llm/stream rescue re-emits a native tool-call block', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  assert.equal(ctx.sections.length, 1)
  assert.match(ctx.sections[0].text, /native tool-call channel/)
  const handler = ctx.handlers['llm/stream']
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from({ length: Math.ceil(leakedWrite.length / 9) }, (_, i) => ({
      type: 'text-delta', index: 0, text: leakedWrite.slice(i * 9, i * 9 + 9),
    })),
    { type: 'block-end', index: 0, block: { type: 'text', text: leakedWrite } },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await runStream(handler, { provider: 'muse', model: 'muse-spark', tools: TOOLS }, chunks)
  const visibleText = out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.ok(!visibleText.includes('function_calls'))
  const toolEnds = out.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.equal(toolEnds.length, 1)
  assert.equal(toolEnds[0].block.name, 'write')
  const args = JSON.parse(toolEnds[0].block.arguments)
  assert.equal(args.file_path, 'D:\\Github\\x\\PortModalDialogTest.cs')
  const textEnd = out.find((c) => c.type === 'block-end' && c.block.type === 'text')
  assert.equal(textEnd.block.text, 'before  after')
  const finish = out.find((c) => c.type === 'finish')
  assert.equal(finish.reason.kind, 'tool-calls')
})

test('non-matching model passes through untouched', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const handler = ctx.handlers['llm/stream']
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: leakedWrite },
    { type: 'block-end', index: 0, block: { type: 'text', text: leakedWrite } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await runStream(handler, { provider: 'deepseek', model: 'deepseek-chat', tools: TOOLS }, chunks)
  assert.deepEqual(out, chunks)
})

test('ordinary clean text streams through unchanged', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const handler = ctx.handlers['llm/stream']
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Hello atem world, this is atoms ' },
    { type: 'text-delta', index: 0, text: 'of text.' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello atem world, this is atoms of text.' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await runStream(handler, { provider: 'muse', model: 'muse-spark', tools: TOOLS }, chunks)
  const joined = out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(joined, 'Hello atem world, this is atoms of text.')
})

test('rescued call ids never repeat across separate streams', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const handler = ctx.handlers['llm/stream']
  const makeChunks = () => ([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: leakedWrite },
    { type: 'block-end', index: 0, block: { type: 'text', text: leakedWrite } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const options = { provider: 'muse', model: 'muse-spark', tools: TOOLS }
  const ids = []
  for (let run = 0; run < 3; run += 1) {
    const out = await runStream(handler, options, makeChunks())
    for (const chunk of out) {
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') ids.push(chunk.block.id)
      if (chunk.type === 'tool-call-delta') ids.push(chunk.id)
    }
  }
  assert.equal(ids.length, 6)
  assert.equal(new Set(ids.filter((id) => id.startsWith('call-rescued-'))).size, 3)
  assert.ok(ids.every((id) => /^call-rescued-\d+-[0-9a-z]+$/i.test(id)))
})
