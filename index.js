/**
 * Muse tool-call rescue for DeepSeek Harness.
 *
 * Some models (notably some Muse routes) emit tool calls as visible
 * `atem:`/`antml:` XML in the assistant text instead of using the native
 * structured tool-call channel. The harness then displays the raw markup
 * and nothing is executed.
 *
 * This plugin works on two layers:
 *
 * 1. Prevention — a system-prompt section tells the model to use only the
 *    native tool-call channel and never write tool-call markup as text.
 * 2. Rescue — an `llm/stream` waterfall listener scans text blocks. When a
 *    complete leaked `<...function_calls>...` (or bare `<...invoke>...`)
 *    segment appears, it is parsed (tolerating backtick-quoted attribute
 *    values, which is how the leak usually breaks strict XML parsers),
 *    argument values are coerced against the declared tool schemas, and
 *    the segment is re-emitted as proper `tool-call` stream chunks with
 *    the finish reason rewritten to `tool-calls`. Segments that do not
 *    parse, or that name a tool that is not in the declared tool list,
 *    are passed through as ordinary text so no content is ever lost.
 *
 * Live streaming is preserved for ordinary text: the scanner only holds
 * back a short suffix that could still grow into a marker, plus the
 * contents of a suspected leaked segment until its closing tag arrives.
 */

/** Opening markers that start a leaked tool-call segment. */
const WRAPPER_OPEN_MARKERS = [
  '<antml:function_calls',
  '<atem:function_calls',
  '<function_calls',
  'antml:function_calls>',
  'atem:function_calls>',
]
const INVOKE_OPEN_MARKERS = ['<antml:invoke', '<atem:invoke', '<invoke']
const OPEN_MARKERS = [
  ...WRAPPER_OPEN_MARKERS.map((text) => ({ text, kind: 'wrapper' })),
  ...INVOKE_OPEN_MARKERS.map((text) => ({ text, kind: 'invoke' })),
]
const WRAPPER_CLOSE_MARKERS = [
  '</antml:function_calls>',
  '</atem:function_calls>',
  '</function_calls>',
]
const INVOKE_CLOSE_MARKERS = ['</antml:invoke>', '</atem:invoke>', '</invoke>']

function earliestHit(text, markers) {
  let best = null
  for (const marker of markers) {
    const needle = typeof marker === 'string' ? marker : marker.text
    const index = text.indexOf(needle)
    if (index !== -1 && (best === null || index < best.index)) {
      best = { index, marker: typeof marker === 'string' ? { text: marker } : marker }
    }
  }
  return best
}

/** Length of the longest suffix of `text` that is a proper prefix of a marker. */
function suffixHoldbackLength(text, markers) {
  const maxLen = Math.max(...markers.map((m) => (typeof m === 'string' ? m : m.text).length)) - 1
  const upper = Math.min(text.length, maxLen)
  for (let len = upper; len > 0; len -= 1) {
    const suffix = text.slice(text.length - len)
    if (markers.some((m) => (typeof m === 'string' ? m : m.text).startsWith(suffix))) return len
  }
  return 0
}

/**
 * Incremental scanner separating clean text from suspected leaked segments.
 * Feed it text-deltas with `push()` (returns text that is safe to emit now)
 * and call `flush()` at block end. Completed segments land in `segments`;
 * `parts` keeps clean/segment pieces in original order for `rescueText()`.
 */
export class LeakScanner {
  constructor() {
    /** @type {null | 'wrapper' | 'invoke'} */
    this.mode = null
    this.held = ''
    this.leak = ''
    /** @type {string[]} completed raw leaked segments, in order */
    this.segments = []
    /** @type {{kind: 'clean' | 'segment', text: string}[]} ordered pieces */
    this.parts = []
  }

  #emitClean(out) {
    if (!out) return ''
    const last = this.parts[this.parts.length - 1]
    if (last?.kind === 'clean') last.text += out
    else this.parts.push({ kind: 'clean', text: out })
    return out
  }

  #emitSegment(raw) {
    if (!raw) return
    this.segments.push(raw)
    this.parts.push({ kind: 'segment', text: raw })
  }

  /** @returns {string} clean text that may be emitted downstream right now */
  push(chunk) {
    let out = ''
    this.held += chunk
    for (;;) {
      if (this.mode === null) {
        const hit = earliestHit(this.held, OPEN_MARKERS)
        if (!hit) {
          const keep = suffixHoldbackLength(this.held, OPEN_MARKERS)
          out += this.#emitClean(this.held.slice(0, this.held.length - keep))
          this.held = this.held.slice(this.held.length - keep)
          break
        }
        out += this.#emitClean(this.held.slice(0, hit.index))
        this.mode = hit.marker.kind
        this.leak = this.held.slice(hit.index)
        this.held = ''
      } else {
        // Already inside a suspected segment: this chunk belongs to it.
        this.leak += this.held
        this.held = ''
      }
      // Inside a suspected segment: wait for its closing tag.
      const closes = this.mode === 'wrapper' ? WRAPPER_CLOSE_MARKERS : INVOKE_CLOSE_MARKERS
      const close = earliestHit(this.leak, closes)
      if (!close) break
      const end = close.index + close.marker.text.length
      this.#emitSegment(this.leak.slice(0, end))
      this.held = this.leak.slice(end)
      this.leak = ''
      this.mode = null
    }
    return out
  }

  /**
   * End of the text block. Returns any remaining clean text; an
   * unterminated suspected segment is recorded as a segment so the caller
   * can try to parse it or pass it through verbatim.
   */
  flush() {
    let out = ''
    if (this.mode !== null) {
      this.#emitSegment(this.leak + this.held)
      this.leak = ''
      this.mode = null
    } else {
      out = this.#emitClean(this.held)
    }
    this.held = ''
    return out
  }
}

/** Decode the small set of XML entities models commonly emit. */
export function decodeEntities(value) {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * Coerce one raw parameter string using its declared JSON-schema property,
 * when known. Unknown properties stay strings except JSON-looking values.
 */
export function coerceParameterValue(rawValue, schemaProp) {
  const value = typeof rawValue === 'string' ? rawValue : String(rawValue ?? '')
  if (!schemaProp || typeof schemaProp !== 'object') {
    const trimmed = value.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { return JSON.parse(trimmed) } catch { /* keep the string */ }
    }
    return value
  }
  if (Array.isArray(schemaProp.anyOf) || Array.isArray(schemaProp.oneOf)) {
    const options = schemaProp.anyOf ?? schemaProp.oneOf
    const nonString = options.find((o) => o?.type && o.type !== 'string')
    if (nonString) {
      const coerced = coerceParameterValue(value, nonString)
      if (coerced !== value) return coerced
    }
    return value
  }
  switch (schemaProp.type) {
    case 'string':
      return value
    case 'number':
    case 'integer': {
      const num = Number(value.trim())
      return Number.isFinite(num) ? num : value
    }
    case 'boolean': {
      const lowered = value.trim().toLowerCase()
      if (lowered === 'true') return true
      if (lowered === 'false') return false
      return value
    }
    case 'array':
    case 'object': {
      try { return JSON.parse(value.trim()) } catch { return value }
    }
    default:
      return value
  }
}

const NAME_ATTR = String.raw`name\s*=\s*(?:"([^"]+)"|'([^']+)'|` + '`([^`]+)`)'
const INVOKE_RE = new RegExp(
  String.raw`<(?:antml:|atem:)?invoke\s[^>]*?${NAME_ATTR}[^>]*>([\s\S]*?)<\/(?:antml:|atem:)?invoke\s*>`,
  'g',
)
const PARAMETER_RE = new RegExp(
  String.raw`<(?:antml:|atem:)?parameter\s[^>]*?${NAME_ATTR}[^>]*>([\s\S]*?)<\/(?:antml:|atem:)?parameter\s*>`,
  'g',
)

function attrName(match) {
  return match[1] ?? match[2] ?? match[3]
}

function toToolMap(tools) {
  if (!tools) return new Map()
  if (tools instanceof Map) return tools
  return new Map(tools.map((tool) => [tool.name, tool]))
}

/**
 * Parse one raw leaked segment into validated tool calls.
 * @returns {{valid: boolean, reason?: string, calls: {name: string, arguments: Record<string, unknown>}[]}}
 */
/** Common parameter aliases models use instead of the declared schema name. */
const PARAM_ALIASES = { path: 'file_path', filepath: 'file_path', file: 'file_path', filename: 'file_path' }

function aliasedParams(rawParams, properties) {
  const args = {}
  for (const [paramName, rawValue] of Object.entries(rawParams)) {
    const target = PARAM_ALIASES[paramName]
    const finalName =
      target && properties && target in properties && !(paramName in properties) ? target : paramName
    args[finalName] = coerceParameterValue(rawValue, properties?.[finalName])
  }
  return args
}

function toolProperties(tool) {
  return tool?.parameters?.properties ?? {}
}

/**
 * Resolve a leaked invoke to a declared tool. Direct name match wins.
 * Otherwise (e.g. the model put a channel word like "commentary" in the
 * invoke name) infer the tool only when the aliased parameter names match
 * exactly one declared tool's schema and satisfy its required properties.
 */
function unescapeLoose(text) {
  return text.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (m, esc) => {
    if (esc[0] === 'u') return String.fromCodePoint(Number.parseInt(esc.slice(1), 16))
    return { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[esc] ?? esc
  })
}

/**
 * Salvage fields from a broken arguments JSON string: inner unescaped
 * quotes inside string values and single-backslash Windows paths both make
 * JSON.parse fail. Field boundaries are located via the next declared key.
 */
function looseSalvageArguments(raw, properties) {
  const keys = Object.keys(properties)
  const out = {}
  for (const key of keys) {
    const prop = properties[key]
    if (prop?.type === 'number' || prop?.type === 'integer' || prop?.type === 'boolean') {
      const m = raw.match(new RegExp(`"${key}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?|true|false)`))
      if (m) out[key] = coerceParameterValue(m[1], prop)
      continue
    }
    const keyMatch = new RegExp(`"${key}"\\s*:\\s*"`).exec(raw)
    if (!keyMatch) continue
    const start = keyMatch.index + keyMatch[0].length
    let end = -1
    for (const other of keys) {
      if (other === key) continue
      let idx = raw.indexOf(`"${other}"`, start)
      while (idx !== -1) {
        const q = raw.lastIndexOf('"', idx - 1)
        if (q >= start && /^\s*,\s*$/.test(raw.slice(q + 1, idx))) {
          if (end === -1 || q < end) end = q
          break
        }
        idx = raw.indexOf(`"${other}"`, idx + 1)
      }
    }
    const tail = /"\s*}\s*$/.exec(raw)
    if (tail && tail.index >= start && (end === -1 || tail.index < end)) end = tail.index
    if (end === -1) continue
    out[key] = unescapeLoose(raw.slice(start, end))
  }
  return out
}

function coerceResolvedValue(value, schemaProp) {
  if (!schemaProp || typeof schemaProp !== 'object') return value
  const type = schemaProp.type
  if (type === 'string') return typeof value === 'string' ? value : String(value ?? '')
  if ((type === 'number' || type === 'integer') && typeof value === 'number') return value
  if (type === 'boolean' && typeof value === 'boolean') return value
  if ((type === 'array' || type === 'object') && value !== null && typeof value === 'object') return value
  return coerceParameterValue(value, schemaProp)
}

function resolvedArgs(obj, properties) {
  const args = {}
  for (const [key, value] of Object.entries(obj)) {
    const target = PARAM_ALIASES[key]
    const finalName =
      target && properties && target in properties && !(key in properties) ? target : key
    args[finalName] = coerceResolvedValue(value, properties?.[finalName])
  }
  return args
}

/**
 * Unwrap meta-level nesting seen in the wild, e.g. an outer invoke named
 * "commentary" whose parameters are name=<real tool> plus
 * arguments=<JSON>, or a parameter whose value contains a nested invoke.
 */
function unwrapNestedTool(rawParams, toolsByName) {
  const innerName = typeof rawParams.name === 'string' ? rawParams.name.trim() : ''
  const innerArgsRaw = rawParams.arguments
  if (innerName && typeof innerArgsRaw === 'string') {
    const tool = toolsByName.get(innerName)
    if (tool) {
      const properties = toolProperties(tool)
      let base = {}
      let parsedOk = false
      try {
        const parsed = JSON.parse(innerArgsRaw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          base = resolvedArgs(parsed, properties)
          parsedOk = true
        }
      } catch { /* broken/truncated JSON: salvage below */ }
      if (!parsedOk) {
        // The model often abandons the JSON mid-string and continues with
        // sibling XML parameters. Salvage complete string fields from the
        // broken JSON (e.g. file_path) and merge the sibling params.
        for (const prop of Object.keys(properties)) {
          const re = new RegExp(`"${prop}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`)
          const m = innerArgsRaw.match(re)
          if (!m) continue
          try { base[prop] = JSON.parse(`"${m[1]}"`) }
          catch { base[prop] = m[1].replace(/\\(.)/g, '$1') }
        }
      }
      const args = { ...base }
      for (const [key, value] of Object.entries(rawParams)) {
        if (key === 'invoke' || key === 'name' || key === 'arguments') continue
        const target = PARAM_ALIASES[key]
        const finalName =
          target && target in properties && !(key in properties) ? target : key
        args[finalName] = coerceResolvedValue(value, properties[finalName])
      }
      const required = Array.isArray(tool.parameters?.required) ? tool.parameters.required : []
      const keysOk = Object.keys(args).every((k) => k in properties)
      const requiredOk = required.every((r) => r in args)
      if (Object.keys(args).length > 0 && keysOk && requiredOk) return { tool, args }
    } else if (toolsByName.size === 0) {
      try {
        const parsed = JSON.parse(innerArgsRaw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return {
            tool: { name: innerName, parameters: { properties: {} } },
            args: resolvedArgs(parsed, {}),
          }
        }
      } catch { /* not JSON arguments; fall through */ }
    }
  }
  // Arguments-only shape: no inner name at all, just arguments=<JSON>.
  // Infer the tool from the JSON keys; break pwsh/bash ties by command idiom.
  if (typeof innerArgsRaw === 'string' && toolsByName.size > 0) {
    let parsedObj = null
    try {
      const parsed = JSON.parse(innerArgsRaw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) parsedObj = parsed
    } catch { /* broken JSON: salvage below */ }
    if (!parsedObj) {
      const unionProps = {}
      for (const tool of toolsByName.values()) Object.assign(unionProps, toolProperties(tool))
      const salvaged = looseSalvageArguments(innerArgsRaw, unionProps)
      if (Object.keys(salvaged).length > 0) parsedObj = salvaged
    }
    if (parsedObj) {
      const inferred = inferFromObjectArgs(parsedObj, toolsByName)
      if (inferred) return inferred
    }
  }
  for (const value of Object.values(rawParams)) {
    if (typeof value !== 'string' || !value.includes('invoke')) continue
    const inner = parseLeakedToolCalls(value, toolsByName)
    if (inner.valid && inner.calls.length === 1) {
      const [call] = inner.calls
      const tool = toolsByName.get(call.name) ?? { name: call.name, parameters: { properties: {} } }
      return { tool, args: call.arguments }
    }
  }
  return null
}

function inferFromObjectArgs(obj, toolsByName) {
  const candidates = []
  for (const tool of toolsByName.values()) {
    const properties = toolProperties(tool)
    if (Object.keys(properties).length === 0) continue
    const args = resolvedArgs(obj, properties)
    const keys = Object.keys(args)
    if (keys.length === 0 || !keys.every((k) => k in properties)) continue
    const required = Array.isArray(tool.parameters?.required) ? tool.parameters.required : []
    if (!required.every((r) => r in args)) continue
    candidates.push({ tool, args })
  }
  if (candidates.length === 1) return candidates[0]
  if (candidates.length === 0) return null
  // Ambiguous (typically pwsh vs bash, whose schemas overlap): use the
  // command idiom only when every candidate is a shell tool.
  const command = typeof obj.command === 'string' ? obj.command : ''
  const allShell = candidates.every((c) => 'command' in toolProperties(c.tool))
  if (allShell && command) {
    const pwshLike =
      /(Select-String|Where-Object|ForEach-Object|Write-Output|Get-[A-Za-z]+|Set-[A-Za-z]+|Test-Path|\$env:|\$[A-Za-z_]\w*\s*=)/.test(command)
    const bashLike = /(^|\n)\s*(export|source|chmod|sudo|apt-get|brew|curl|wget)\b/.test(command)
    if (pwshLike && !bashLike) {
      const pwsh = candidates.find((c) => c.tool.name === 'pwsh')
      if (pwsh) return pwsh
    }
    if (bashLike && !pwshLike) {
      const bash = candidates.find((c) => c.tool.name === 'bash')
      if (bash) return bash
    }
  }
  return null
}

function resolveLeakedTool(name, rawParams, toolsByName) {
  const direct = toolsByName.get(name)
  const directProps = direct ? toolProperties(direct) : {}
  const directHasMetaProps = 'name' in directProps && 'arguments' in directProps
  if (!directHasMetaProps) {
    const unwrapped = unwrapNestedTool(rawParams, toolsByName)
    if (unwrapped) return unwrapped
  }
  if (direct) {
    return { tool: direct, args: aliasedParams(rawParams, toolProperties(direct)) }
  }
  if (toolsByName.size === 0) {
    // No declared tool list (pure text rescue): keep the legacy behavior
    // of accepting the invoke name verbatim with uncoerced string params.
    return { tool: { name, parameters: { properties: {} } }, args: aliasedParams(rawParams, {}) }
  }
  const candidates = []
  for (const tool of toolsByName.values()) {
    const properties = toolProperties(tool)
    const propNames = Object.keys(properties)
    if (propNames.length === 0) continue
    const args = aliasedParams(rawParams, properties)
    const argNames = Object.keys(args)
    if (argNames.length === 0) continue
    if (!argNames.every((argName) => argName in properties)) continue
    const required = Array.isArray(tool.parameters?.required) ? tool.parameters.required : []
    if (!required.every((req) => req in args)) continue
    candidates.push({ tool, args })
  }
  return candidates.length === 1 ? candidates[0] : null
}

export function parseLeakedToolCalls(segment, tools) {
  const toolsByName = toToolMap(tools)
  const calls = []
  let sawInvoke = false
  for (const match of String(segment).matchAll(INVOKE_RE)) {
    sawInvoke = true
    const name = attrName(match)
    const body = match[4]
    const rawParams = {}
    for (const param of body.matchAll(PARAMETER_RE)) {
      rawParams[attrName(param)] = decodeEntities(param[4])
    }
    const resolved = resolveLeakedTool(name, rawParams, toolsByName)
    // When a tool list was declared, never fabricate a call to a tool that
    // cannot be resolved unambiguously from the declared schemas.
    if (!resolved) {
      return { valid: false, reason: `unknown-tool:${name}`, calls: [] }
    }
    calls.push({ name: resolved.tool.name, arguments: resolved.args })
  }
  if (!sawInvoke) return { valid: false, reason: 'no-invoke', calls: [] }
  return { valid: true, calls }
}

/**
 * Pure text-block rescue: strip valid leaked segments, keep everything else
 * (including invalid segments) verbatim and in order.
 * @returns {{text: string, calls: {name: string, arguments: Record<string, unknown>}[]}}
 */
export function rescueText(text, tools) {
  const scanner = new LeakScanner()
  scanner.push(String(text))
  scanner.flush()
  const calls = []
  let cleaned = ''
  for (const part of scanner.parts) {
    if (part.kind === 'clean') {
      cleaned += part.text
      continue
    }
    const parsed = parseLeakedToolCalls(part.text, tools)
    if (parsed.valid) calls.push(...parsed.calls)
    else cleaned += part.text
  }
  return { text: cleaned, calls }
}

/** Backwards-friendly alias used by tests and embedders. */
export const extractLeakedToolCalls = rescueText

let rescuedCallSeq = 0

/**
 * Globally unique id for a rescued tool call. The counter must NOT reset
 * per stream: a fixed per-response id (e.g. always `call-rescued-1`) ends
 * up duplicated in session history across turns/retries, which providers
 * reject ("Duplicate function_call_output" / orphan `tool_use` blocks).
 */
function newRescuedCallId() {
  rescuedCallSeq += 1
  const randomPart =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 10)
  return `call-rescued-${rescuedCallSeq}-${randomPart}`
}

function compileModelPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return /muse/i
  try {
    return new RegExp(pattern, 'i')
  } catch {
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{enabled?: boolean, rescueToolCalls?: boolean, promptGuard?: boolean, modelPattern?: string}} config
 */
export const inject = ['systemPrompt']

export function apply(ctx, config = {}) {
  const enabled = config.enabled !== false
  if (!enabled) return
  const modelPattern = compileModelPattern(config.modelPattern)
  const rescueEnabled = config.rescueToolCalls !== false

  // Layer 1: prevention via a system-prompt section (weakest sufficient mechanism).
  if (config.promptGuard !== false && ctx.systemPrompt) {
    let order = 400
    try {
      if (typeof ctx.systemPrompt.getSectionOrder === 'function') {
        order = ctx.systemPrompt.getSectionOrder('PLAN_POLICY') - 50
      }
    } catch { /* keep the fallback order */ }
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'tool-calling:native-only',
      order,
      interpolate: false,
      text: [
        'Tool-call discipline: call tools only through the native tool-call channel provided by this harness.',
        'Never write tool-call markup, invoke/parameter XML, atem/antml tags, or any pseudo tool-call syntax in your visible reply text; markup written as text does not execute anything.',
        'If a needed tool is not in the declared tool list, say which tool is missing instead of fabricating a call in text.',
      ].join('\n'),
    }))
  }

  if (!rescueEnabled) return

  // Layer 2: rescue leaked segments inside the model stream.
  ctx.effect(() => ctx.on('llm/stream', async function* rescueStream(options, next) {
    const route = `${options.provider ?? ''}/${options.model ?? ''}`
    if (!modelPattern.test(route)) {
      yield* next()
      return
    }
    const toolsByName = toToolMap(options.tools)
    /** @type {Map<number, LeakScanner>} */
    const scanners = new Map()
    /** @type {Map<number, string>} clean text already emitted per block index */
    const emittedClean = new Map()
    let maxIndex = -1
    let rescuedCalls = 0

    const noteIndex = (chunk) => {
      if (typeof chunk.index === 'number' && chunk.index > maxIndex) maxIndex = chunk.index
    }

    for await (const chunk of next()) {
      noteIndex(chunk)

      if (chunk.type === 'text-delta') {
        let scanner = scanners.get(chunk.index)
        if (!scanner) {
          scanner = new LeakScanner()
          scanners.set(chunk.index, scanner)
          emittedClean.set(chunk.index, '')
        }
        const clean = scanner.push(chunk.text)
        if (clean) {
          emittedClean.set(chunk.index, (emittedClean.get(chunk.index) ?? '') + clean)
          yield { type: 'text-delta', index: chunk.index, text: clean }
        }
        continue
      }

      if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
        const scanner = scanners.get(chunk.index)
        const calls = []
        if (scanner) {
          const flushed = scanner.flush()
          if (flushed) {
            emittedClean.set(chunk.index, (emittedClean.get(chunk.index) ?? '') + flushed)
            yield { type: 'text-delta', index: chunk.index, text: flushed }
          }
          for (const segment of scanner.segments) {
            const parsed = parseLeakedToolCalls(segment, toolsByName)
            if (parsed.valid) {
              calls.push(...parsed.calls)
            } else {
              // Never lose content: an unparseable or unknown-tool segment
              // goes back out as ordinary text.
              emittedClean.set(chunk.index, (emittedClean.get(chunk.index) ?? '') + segment)
              yield { type: 'text-delta', index: chunk.index, text: segment }
            }
          }
          scanners.delete(chunk.index)
        }
        const finalText = scanner ? (emittedClean.get(chunk.index) ?? '') : chunk.block.text
        yield { ...chunk, block: { type: 'text', text: finalText } }
        emittedClean.delete(chunk.index)

        for (const call of calls) {
          const index = ++maxIndex
          const id = newRescuedCallId()
          const argsJson = JSON.stringify(call.arguments)
          rescuedCalls += 1
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: argsJson }
          yield {
            type: 'block-end',
            index,
            block: { type: 'tool-call', id, name: call.name, arguments: argsJson },
          }
        }
        continue
      }

      if (chunk.type === 'finish' && rescuedCalls > 0 && chunk.reason?.kind === 'stop') {
        yield { ...chunk, reason: { kind: 'tool-calls' } }
        continue
      }

      yield chunk
    }

    // Stream ended without block-end (aborted/truncated upstream): flush
    // held clean text and any suspected segment verbatim; never fabricate
    // tool execution from an incomplete stream.
    for (const [index, scanner] of scanners) {
      const flushed = scanner.flush()
      if (flushed) yield { type: 'text-delta', index, text: flushed }
      for (const segment of scanner.segments) {
        yield { type: 'text-delta', index, text: segment }
      }
    }
  }))
}
