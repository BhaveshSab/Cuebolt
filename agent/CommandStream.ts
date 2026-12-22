import type { CommandDraft, CommandType } from '../src/engine/types';

const COMMAND_TYPES = new Set<CommandType>([
  'click', 'dblclick', 'rclick', 'type', 'key', 'hotkey', 'scroll', 'wait', 'screenshot', 'need_vision',
]);
const COMPACT_OP_TYPES: Readonly<Record<string, CommandType>> = {
  click: 'click',
  dblclick: 'dblclick',
  rclick: 'rclick',
  type: 'type',
  key: 'key',
  hotkey: 'hotkey',
  scroll: 'scroll',
  wait: 'wait',
  screenshot: 'screenshot',
  need_vision: 'need_vision',
};

export interface CommandParseOptions {
  /** Structured requests accept only the executable compact contract. */
  strict?: boolean;
  /** Provider name used in strict-validation diagnostics. */
  strictProvider?: string;
  /** Prefix for parser-local draft IDs; trusted request IDs are added by adapters. */
  commandIdPrefix?: string;
}

const STRICT_COMMAND_FIELDS: Readonly<Record<string, readonly string[]>> = {
  click: ['op', 'id'],
  wait: ['op', 'text'],
  screenshot: ['op'],
  need_vision: ['op'],
};

function validateStrictCommand(input: Record<string, unknown>, provider: string): void {
  const op = input.op;
  if (typeof op !== 'string') throw new Error(`Strict ${provider} commands require a string op`);
  if (!Object.hasOwn(STRICT_COMMAND_FIELDS, op)) {
    throw new Error('Command op is not allowlisted for strict structured output');
  }
  const fields = STRICT_COMMAND_FIELDS[op];
  for (const key of Object.keys(input)) {
    if (!fields.includes(key)) throw new Error(`Unsupported command field: ${key}`);
  }
  if (op !== 'click') return;
  if (!Object.hasOwn(input, 'id')) throw new Error('Strict click requires an exact compact id');
  const id = input.id;
  if (typeof id === 'string') {
    if (!id || id.trim() !== id || id.length > 128 || /[\r\n|]/.test(id)) {
      throw new Error('Strict click id must be an exact nonempty prompt id');
    }
  } else if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error('Strict numeric click id must be a positive safe integer');
  }
}

/** Incremental parser for one-or-more complete JSON command objects. */
export class CommandStreamParser {
  private buffer = '';
  private sequence = 0;

  constructor(private readonly options: CommandParseOptions = {}) {}

  push(text: string, final = false): CommandDraft[] {
    this.buffer += text;
    if (this.buffer.length > 1_000_000) throw new Error('Model command buffer exceeded 1 MB');
    const commands: CommandDraft[] = [];

    while (true) {
      const start = this.buffer.indexOf('{');
      if (start < 0) {
        if (final) this.buffer = '';
        else if (this.buffer.length > 4096) this.buffer = this.buffer.slice(-1024);
        break;
      }
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let index = start; index < this.buffer.length; index += 1) {
        const char = this.buffer[index];
        if (inString) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === '"') inString = false;
          continue;
        }
        if (char === '"') inString = true;
        else if (char === '{') depth += 1;
        else if (char === '}') {
          depth -= 1;
          if (depth === 0) {
            end = index;
            break;
          }
          if (depth < 0) throw new Error('Malformed model command object');
        }
      }
      if (end < 0) {
        this.buffer = this.buffer.slice(start);
        if (final && this.buffer.trim()) throw new Error('Model ended with an incomplete command object');
        break;
      }

      const raw = this.buffer.slice(start, end + 1);
      this.buffer = this.buffer.slice(end + 1);
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        throw new Error('Model emitted malformed JSON; command was not executed');
      }
      commands.push(parseCommand(value, ++this.sequence, this.options));
    }
    return commands;
  }

  flush(): CommandDraft[] {
    return this.push('', true);
  }
}

export function parseCommand(
  value: unknown,
  sequence: number,
  options: CommandParseOptions = {},
): CommandDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Command must be a JSON object');
  }
  const input = value as Record<string, unknown>;
  if (options.strict) validateStrictCommand(input, options.strictProvider ?? 'Gemini 3');
  const compact = typeof input.op === 'string';
  const rawType = compact ? input.op : input.type;
  if (typeof rawType !== 'string') throw new Error('Command op/type must be text');
  const commandType = compact ? COMPACT_OP_TYPES[rawType] : rawType as CommandType;
  if (!commandType || !COMMAND_TYPES.has(commandType)) {
    throw new Error('Command type is not allowlisted');
  }

  let target: string | undefined;
  let commandId = `${options.commandIdPrefix ?? 'gemini'}-${sequence}`;
  if (compact) {
    // In the universal schema id is the compact target id, not a command id.
    // Only positive integers resolve against this frame's native mapping. In
    // particular, an id+xy or xy-only click cannot become arbitrary OS input.
    if (typeof input.id === 'number' && Number.isInteger(input.id) && input.id > 0) target = String(input.id);
    else if (typeof input.id === 'string' && input.id.trim()) target = input.id.trim().slice(0, 128);
    else if (input.id !== undefined) throw new Error('Compact command id must be a positive integer');
    if (typeof input.target === 'string' && input.target.trim()) target = input.target.trim().slice(0, 128);
  } else {
    if (typeof input.id === 'string' && input.id) commandId = input.id.slice(0, 128);
    if (input.target !== undefined && typeof input.target !== 'string') throw new Error('Command target must be text');
    target = typeof input.target === 'string' ? input.target.trim() : undefined;
  }

  let xy: [number, number] | undefined;
  if (input.xy !== undefined) {
    if (!Array.isArray(input.xy) || input.xy.length !== 2 || input.xy.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error('Command xy must contain two finite numbers');
    }
    xy = [input.xy[0] as number, input.xy[1] as number];
  }
  let keys: string[] | undefined;
  if (input.keys !== undefined) {
    if (!Array.isArray(input.keys) || input.keys.length > 8 || input.keys.some((key) => typeof key !== 'string' || !key.trim() || key.length > 32)) {
      throw new Error('Command keys must be at most eight short strings');
    }
    keys = input.keys.map((key) => (key as string).trim());
  }
  if (input.text !== undefined && typeof input.text !== 'string') throw new Error('Command text must be text');

  const spatial = !['wait', 'screenshot', 'need_vision'].includes(commandType);
  if (spatial && commandType !== 'hotkey' && commandType !== 'key' && !target && !xy) {
    throw new Error(`${commandType} requires a compact target id or diagnostic xy value`);
  }
  const text = typeof input.text === 'string' ? input.text.slice(0, 4096) : undefined;
  return {
    id: commandId,
    type: commandType,
    target,
    text,
    keys,
    xy,
    label: typeof input.label === 'string' && input.label
      ? input.label.slice(0, 160)
      : `${commandType}${target ? ` ${target}` : ''}`,
    // Model output can never opt a spatial action out of UI fencing or inject
    // trusted route/request/origin metadata.
    frameSensitive: spatial,
    origin: 'model',
  };
}

export interface SseReadOptions {
  /** Called for the provider's explicit [DONE] marker, which is not yielded as JSON. */
  onDone?: () => void;
}

/** Read OpenAI/Gemini-style SSE data events across arbitrary chunk boundaries. */
export async function* readSse(body: ReadableStream<Uint8Array>, options: SseReadOptions = {}): AsyncGenerator<any> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block.split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (data === '[DONE]') options.onDone?.();
        else if (data) yield JSON.parse(data);
        boundary = buffer.indexOf('\n\n');
      }
      if (done) break;
    }
    const tail = buffer.trim();
    if (tail.startsWith('data:')) {
      const data = tail.slice(5).trim();
      if (data === '[DONE]') options.onDone?.();
      else if (data) yield JSON.parse(data);
    }
  } finally {
    // Parser errors, aborts, and early consumer termination must cancel the
    // network body rather than leaving an unread response running in the pool.
    try { await reader.cancel(); } catch { /* already closed or errored */ }
    reader.releaseLock();
  }
}
