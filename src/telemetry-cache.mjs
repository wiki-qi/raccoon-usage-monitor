import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const signature = (st) => (st ? [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':') : '-');
export function fileSignature(file) {
  try {
    return file ? signature(fs.statSync(file, { throwIfNoEntry: false })) : '-';
  } catch {
    return '-';
  }
}

export function remember(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
  return value;
}

// Keep bytes until a newline, including multibyte characters crossing a block.
// An incomplete trailing record is retried from its original byte offset.
function* records(fd, cursor, size) {
  const block = Buffer.allocUnsafe(65536);
  let pos = cursor.offset;
  let fragments = [];
  while (pos < size) {
    const n = fs.readSync(fd, block, 0, Math.min(size - pos, block.length), pos);
    if (!n) throw new Error('JSONL truncated during scan');
    const bytes = block.subarray(0, n);
    let start = 0;
    for (let i = bytes.indexOf(10); i >= 0; i = bytes.indexOf(10, start)) {
      const piece = bytes.subarray(start, i);
      const buf = fragments.length ? Buffer.concat([...fragments, piece]) : piece;
      yield { line: buf.toString(), offset: cursor.offset, length: buf.length };
      fragments = [];
      start = i + 1;
      cursor.offset = pos + start;
    }
    if (start < n) fragments.push(Buffer.from(bytes.subarray(start)));
    pos += n;
  }
  if (fragments.length) {
    const buf = Buffer.concat(fragments);
    const line = buf.toString();
    try {
      JSON.parse(line);
    } catch {
      return;
    }
    yield { line, offset: cursor.offset, length: buf.length };
    cursor.offset = size;
  }
}

// Summaries can outlive their heavier parser states. Never evict an unchanged
// summary just because a directory contains more files than the parser pool.
const cursors = new Map();
export function scanJsonl(file, st, createParser) {
  const fd = fs.openSync(file, 'r');
  try {
    const current = fs.fstatSync(fd);
    if (current.ino !== st.ino || current.dev !== st.dev || current.size < st.size)
      throw new Error('JSONL rotated during scan');
    let cursor = cursors.get(file);
    cursors.delete(file);
    if (
      !cursor ||
      cursor.ino !== st.ino ||
      cursor.dev !== st.dev ||
      st.size <= cursor.size ||
      st.mtimeMs < cursor.mtimeMs ||
      !sameBoundary(fd, cursor)
    ) {
      cursor = { dev: st.dev, ino: st.ino, offset: 0, parser: createParser() };
    }
    cursor.parser.consume(records(fd, cursor, st.size));
    cursor.size = st.size;
    cursor.mtimeMs = st.mtimeMs;
    cursor.tail = Buffer.alloc(Math.min(st.size, 128));
    fs.readSync(fd, cursor.tail, 0, cursor.tail.length, st.size - cursor.tail.length);
    const value = cursor.parser.snapshot(st);
    remember(cursors, file, cursor, 256);
    return value;
  } finally {
    fs.closeSync(fd);
  }
}

function sameBoundary(fd, cursor) {
  // Detect a truncate-and-refill on the same inode between two polls.
  const prior = Buffer.alloc(cursor.tail.length);
  fs.readSync(fd, prior, 0, prior.length, cursor.size - prior.length);
  return prior.equals(cursor.tail);
}

// Persist only offsets for prompt previews. Re-read just the referenced records
// when displaying the selected session or searching past questions.
export function readPreviews(file, refs, extract) {
  const previews = Object.create(null);
  if (!refs || !Object.keys(refs).length) return previews;
  const fd = fs.openSync(file, 'r');
  try {
    for (const [turn, [offset, length]] of Object.entries(refs)) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > 32 * 1024 * 1024
      )
        continue;
      const buf = Buffer.alloc(length);
      if (fs.readSync(fd, buf, 0, length, offset) !== length) continue;
      const data = JSON.parse(buf.toString()).data;
      previews[turn] = extract(data);
    }
  } finally {
    fs.closeSync(fd);
  }
  return previews;
}

const pending = new Map();
const lastWrite = new Map();
function flush(file) {
  const job = pending.get(file);
  if (!job) return;
  pending.delete(file);
  clearTimeout(job.timer);
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    if (!fs.existsSync(path.dirname(file))) return;
    fs.writeFileSync(temp, JSON.stringify(job.value), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
    remember(lastWrite, file, Date.now(), 32);
  } catch {
    try {
      fs.unlinkSync(temp);
    } catch {}
  }
}
export function flushTelemetry() {
  for (const file of pending.keys()) flush(file);
}
process.once('exit', flushTelemetry);

// Publish the first index immediately. Coalesce subsequent writes, including
// across multiple updates to the same session, and flush on normal exit.
export function saveIndex(file, value) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return;
  }
  if (pending.has(file)) {
    pending.get(file).value = value;
    return;
  }
  const job = { value };
  pending.set(file, job);
  const delay = (lastWrite.get(file) || 0) + 10000 - Date.now();
  if (delay <= 0) flush(file);
  else job.timer = setTimeout(() => flush(file), delay).unref();
}
