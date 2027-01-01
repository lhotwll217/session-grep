// OpenCode sessions: ~/.local/share/opencode/opencode.db. OpenCode stores
// messages in SQLite rather than one JSONL file per session. 1.x writes
// session/message/part; 2.x writes session_v2/session_message and, since 2.4,
// session_part. materialize() exports the conversational parts to temporary
// JSONL so the shared search, ranking, budgeting, and pointer code can stay
// format-agnostic.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { contentToText } from './_shared.mjs';

const materialized = new Map();

function databaseAt(root) {
  const base = path.basename(root);
  if (base === 'opencode.db' || /^opencode-.+\.db$/.test(base)) return root;
  const preferred = path.join(root, 'opencode.db');
  if (fs.existsSync(preferred)) return preferred;
  try {
    const channel = fs.readdirSync(root).find((name) => /^opencode-.+\.db$/.test(name));
    if (channel) return path.join(root, channel);
  } catch { /* missing or unreadable root */ }
  return preferred;
}

function sqliteRows(database, query, visit) {
  return new Promise((resolve) => {
    const child = spawn('sqlite3', ['-batch', '-noheader', '-readonly', database, query], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    let error = null;
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on('error', (cause) => {
      error = `sqlite3 is required to read OpenCode sessions (${cause.code ?? cause.message})`;
    });
    lines.on('line', (line) => {
      if (!line || error) return;
      try {
        visit(line);
      } catch (cause) {
        error = `could not materialize OpenCode sessions: ${cause.message}`;
        child.kill();
      }
    });
    child.on('close', (code) => {
      if (!error && code !== 0) error = stderr.trim() || `sqlite3 exited with status ${code}`;
      resolve(error);
    });
  });
}

async function sqliteTables(database) {
  const names = new Set();
  const error = await sqliteRows(database, "SELECT name FROM sqlite_master WHERE type='table'", (line) => names.add(line));
  return { names, error };
}

function toolText(state) {
  if (!state || typeof state !== 'object') return null;
  if (typeof state.output === 'string') return state.output;
  if (Array.isArray(state.content)) {
    const texts = state.content.filter((item) => item?.type === 'text' && typeof item.text === 'string').map((item) => item.text);
    if (texts.length) return texts.join('\n');
  }
  if (typeof state.error === 'string') return state.error;
  if (state.error && typeof state.error.message === 'string') return state.error.message;
  return null;
}

function partContent(part, opts) {
  if (!part || typeof part !== 'object') return null;
  if (part.type === 'text' && typeof part.text === 'string') {
    if (part.synthetic) {
      return opts.includeTools ? { type: 'tool_result', content: part.text } : null;
    }
    return { type: 'text', text: part.text };
  }
  if (part.type === 'reasoning' && typeof part.text === 'string' && part.text.trim()) {
    return { type: 'thinking', thinking: part.text };
  }
  if (opts.includeTools && part.type === 'tool') {
    const value = toolText(part.state) ?? part.tool_output ?? part.tool_error;
    if (value != null) {
      return {
        type: 'tool_result',
        content: typeof value === 'string' ? value : JSON.stringify(value),
      };
    }
  }
  return null;
}

function createWriter(destination, database) {
  fs.mkdirSync(destination, { recursive: true });
  let sessionId = null;
  let messageId = null;
  let output = null;
  let message = null;
  const flushMessage = () => {
    if (output == null || !message?.message.content.length) return;
    fs.writeSync(output, `${JSON.stringify(message)}\n`);
  };
  const closeSession = () => {
    flushMessage();
    if (output != null) fs.closeSync(output);
    output = null;
    message = null;
    messageId = null;
  };
  return {
    add(row, content) {
      if (!content) return;
      if (row.session_id !== sessionId) {
        closeSession();
        sessionId = row.session_id;
        const file = path.resolve(path.join(destination, `${sessionId}.jsonl`));
        output = fs.openSync(file, 'w', 0o600);
        materialized.set(file, { database, directory: row.directory, sessionId });
      }
      if (row.message_id !== messageId) {
        flushMessage();
        messageId = row.message_id;
        message = {
          type: 'opencode_message',
          timestamp: new Date(row.time_created).toISOString(),
          message: { role: row.role, content: [] },
        };
      }
      message.message.content.push(content);
    },
    close() {
      closeSession();
      if (output != null) fs.closeSync(output);
    },
  };
}

function v1Query(includeTools, excludeImported) {
  const types = includeTools ? "('text','tool','reasoning')" : "('text','reasoning')";
  const imported = excludeImported ? 'AND m.session_id NOT IN (SELECT id FROM session_v2)' : '';
  return `
    SELECT json_object(
      'session_id', m.session_id,
      'message_id', m.id,
      'role', json_extract(m.data, '$.role'),
      'time_created', m.time_created,
      'part_type', json_extract(p.data, '$.type'),
      'text', json_extract(p.data, '$.text'),
      'synthetic', coalesce(json_extract(p.data, '$.synthetic'), 0),
      'tool_output', json_extract(p.data, '$.state.output'),
      'tool_error', json_extract(p.data, '$.state.error'),
      'part_data', p.data,
      'directory', s.directory
    )
    FROM message m
    JOIN part p ON p.message_id = m.id
    JOIN session s ON s.id = m.session_id
    WHERE json_extract(m.data, '$.role') IN ('user', 'assistant')
      AND json_extract(p.data, '$.type') IN ${types}
      ${imported}
    ORDER BY m.session_id, m.time_created, m.id, p.time_created, p.id
  `;
}

function v2Query(includeTools, includeSkillBodies, hasParts) {
  const types = ["'user'", "'assistant'"];
  if (includeTools) types.push("'synthetic'", "'shell'");
  if (includeSkillBodies) types.push("'skill'");
  const partSelect = hasParts
    ? `'part_ordinal', p.ordinal, 'part_type', p.type, 'part_data', p.data`
    : `'part_ordinal', NULL, 'part_type', NULL, 'part_data', NULL`;
  const partJoin = hasParts ? 'LEFT JOIN session_part p ON p.message_id = m.id' : '';
  const partOrder = hasParts ? ', p.ordinal' : '';
  return `
    SELECT json_object(
      'session_id', m.session_id,
      'message_id', m.id,
      'type', m.type,
      'seq', m.seq,
      'time_created', m.time_created,
      'data', m.data,
      'directory', s.directory,
      ${partSelect}
    )
    FROM session_message m
    JOIN session_v2 s ON s.id = m.session_id
    ${partJoin}
    WHERE m.type IN (${types.join(',')})
    ORDER BY m.session_id, m.seq, m.id${partOrder}
  `;
}

function parseJson(value) {
  if (value == null) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

async function materializeV1(database, writer, opts, excludeImported) {
  return sqliteRows(database, v1Query(opts.includeTools, excludeImported), (line) => {
    let row;
    try { row = JSON.parse(line); } catch { return; }
    const part = parseJson(row.part_data) ?? {
      type: row.part_type,
      text: row.text,
      synthetic: row.synthetic,
      state: { output: row.tool_output, error: row.tool_error },
    };
    writer.add(row, partContent(part, opts));
  });
}

async function materializeV2(database, writer, opts, hasParts) {
  let current = null;
  const flush = () => {
    if (!current) return;
    const data = parseJson(current.data) ?? {};
    const role = current.type === 'assistant' ? 'assistant' : 'user';
    const row = { session_id: current.session_id, message_id: current.message_id, role, time_created: current.time_created, directory: current.directory };
    if (current.type === 'user' && typeof data.text === 'string') {
      writer.add(row, { type: 'text', text: data.text });
    } else if (current.type === 'synthetic' && opts.includeTools && typeof data.text === 'string') {
      writer.add(row, { type: 'tool_result', content: data.text });
    } else if (current.type === 'skill' && opts.includeSkillBodies && typeof data.text === 'string') {
      writer.add(row, { type: 'text', text: data.text });
    } else if (current.type === 'shell' && opts.includeTools) {
      const output = data.output?.output ?? data.command;
      if (output != null) writer.add(row, { type: 'tool_result', content: typeof output === 'string' ? output : JSON.stringify(output) });
    } else if (current.type === 'assistant') {
      const parts = current.parts.length ? current.parts : (Array.isArray(data.content) ? data.content : []);
      const inline = current.parts.length && Array.isArray(data.content) ? data.content : [];
      for (const part of [...parts, ...inline]) writer.add(row, partContent(part, opts));
    }
    current = null;
  };
  const error = await sqliteRows(database, v2Query(opts.includeTools, opts.includeSkillBodies, hasParts), (line) => {
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (!current || current.message_id !== row.message_id) {
      flush();
      current = { ...row, parts: [] };
    }
    const part = parseJson(row.part_data);
    if (part) current.parts.push(part);
  });
  flush();
  return error;
}

export default {
  name: 'opencode',
  detect: (file) => materialized.has(path.resolve(file)) || file.includes('/.local/share/opencode/'),
  detectRoot: (root) => fs.existsSync(databaseAt(root)),
  async materialize(root, destination, opts = {}) {
    const database = databaseAt(root);
    if (!fs.existsSync(database)) return { roots: [] };

    const { names, error: tableError } = await sqliteTables(database);
    if (tableError) return { roots: [], error: tableError };

    const writer = createWriter(destination, database);
    let error = null;
    try {
      if (names.has('session_v2') && names.has('session_message')) {
        error = await materializeV2(database, writer, opts, names.has('session_part'));
        if (!error && names.has('session') && names.has('message') && names.has('part')) {
          error = await materializeV1(database, writer, opts, true);
        }
      } else if (names.has('session') && names.has('message') && names.has('part')) {
        error = await materializeV1(database, writer, opts, false);
      }
    } finally {
      writer.close();
    }
    if (error) return { roots: [], error };
    return { roots: [destination] };
  },
  displayPath(file) {
    const meta = materialized.get(path.resolve(file));
    if (!meta) return file;
    return `${meta.database}#${meta.sessionId} (${meta.directory})`;
  },
  backingPath(file) {
    return materialized.get(path.resolve(file))?.database ?? file;
  },
  message(obj, opts) {
    if (obj.type !== 'opencode_message' || !obj.message) return null;
    const role = obj.message.role;
    if (!['user', 'assistant'].includes(role)) return null;
    return {
      role,
      text: contentToText(obj.message.content, opts),
      timestamp: obj.timestamp,
    };
  },
};
