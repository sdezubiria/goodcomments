// Storage layer. All queries live here and run through an executor from sql.js
// (a SQLite file on this Mac). Every function is async.
import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';
import { openDatabase } from './sql.js';

export const STATUSES = ['open', 'fixed', 'done'];
const PALETTE = ['#7c5cff', '#ff7a59', '#2bb3a3', '#3b82f6', '#e5487a', '#f2a93b', '#6c8a3a', '#9b6bd6'];
export const MAX_ATTACHMENT = 8 * 1024 * 1024;

const db = await openDatabase();
export const DB_KIND = db.kind;
export const DB_PATH = db.where;

await db.exec(`
  create table if not exists projects (
    id          text primary key,
    name        text not null,
    color       text not null,
    path        text,
    created_at  text not null
  );
  create table if not exists comments (
    id          integer primary key autoincrement,
    project_id  text references projects(id) on delete set null,
    body        text not null,
    source      text,
    author      text,
    location    text,
    status      text not null default 'open' check (status in ('open','fixed','done')),
    fix_note    text,
    fixed_by    text,
    fixed_at    text,
    done_at     text,
    created_at  text not null,
    updated_at  text not null
  );
  create index if not exists comments_status on comments(status, project_id);
  create table if not exists events (
    id          integer primary key autoincrement,
    comment_id  integer not null references comments(id) on delete cascade,
    at          text not null,
    actor       text,
    type        text not null,
    note        text
  );
  create table if not exists attachments (
    id          integer primary key autoincrement,
    comment_id  integer not null references comments(id) on delete cascade,
    name        text,
    type        text not null,
    size        integer not null,
    data        blob not null,
    created_at  text not null
  );
  create index if not exists attachments_comment on attachments(comment_id);
  create table if not exists settings (
    key         text primary key,
    value       text
  )
`);

// migrations for databases created by older versions
const cols = async (t) => (await db.all(`pragma table_info(${t})`)).map((c) => c.name);
const addCol = async (t, def) => { if (!(await cols(t)).includes(def.split(' ')[0])) await db.exec(`alter table ${t} add column ${def}`); };
await addCol('comments', 'archived_at text');
await addCol('comments', 'deleted_at text');   // deleted: hidden everywhere, back with undo, gone for good after DELETED_DAYS
// some older databases keyed settings by board: back to one row per key
if ((await cols('settings')).includes('workspace_id')) {
  await db.exec(`
    create table settings_v1 (key text primary key, value text);
    insert or ignore into settings_v1 (key, value) select key, value from settings where workspace_id = 'default';
    drop table settings;
    alter table settings_v1 rename to settings`);
}

const now = () => new Date().toISOString();
const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function slugify(s) {
  return String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
}

// ---------- projects ----------

export async function listProjects() {
  const rows = await db.all(`
    select p.*,
      sum(c.status = 'open')  as open,
      sum(c.status = 'fixed') as fixed,
      sum(c.status = 'done')  as done
    from projects p left join comments c on c.project_id = p.id and c.archived_at is null and c.deleted_at is null
    group by p.id order by p.name collate nocase
  `);
  return rows.map((p) => ({ ...p, open: p.open || 0, fixed: p.fixed || 0, done: p.done || 0 }));
}

export const getProject = (id) => db.get('select * from projects where id = ?', [id]);

/** Find a project by id, by name, or by a filesystem path inside its folder. */
export async function resolveProject(ref) {
  if (!ref) return null;
  const byId = (await getProject(ref)) || (await getProject(slugify(ref)));
  if (byId) return byId;
  const byName = await db.get('select * from projects where lower(name) = lower(?)', [ref]);
  if (byName) return byName;
  if (ref.startsWith('/') || ref.startsWith('~')) {
    const target = resolve(ref.replace(/^~/, homedir()));
    const withPath = await db.all('select * from projects where path is not null');
    // longest matching path wins (nested repos)
    return withPath
      .filter((p) => target === p.path || target.startsWith(p.path + sep))
      .sort((a, b) => b.path.length - a.path.length)[0] || null;
  }
  return null;
}

export async function createProject({ name, color, path, id }) {
  name = clean(name);
  if (!name) throw new HttpError(400, 'name is required');
  const base = slugify(id || name);
  if (await getProject(base)) throw new HttpError(409, `project "${base}" already exists`);
  // ids are unique across boards: another board's "website" makes this one "website-2"
  let pid = base;
  for (let i = 2; await db.get('select 1 from projects where id = ?', [pid]); i++) pid = `${base}-${i}`;
  const { n } = await db.get('select count(*) n from projects');
  await db.run('insert into projects (id, name, color, path, created_at) values (?, ?, ?, ?, ?)',
    [pid, name, clean(color) || PALETTE[n % PALETTE.length], normPath(path), now()]);
  return getProject(pid);
}

export async function updateProject(id, { name, color, path }) {
  const p = await getProject(id);
  if (!p) throw new HttpError(404, `project "${id}" not found`);
  await db.run('update projects set name = ?, color = ?, path = ? where id = ?', [
    clean(name) ?? p.name, clean(color) ?? p.color, path === undefined ? p.path : normPath(path), id]);
  return getProject(id);
}

export async function deleteProject(id) {
  if (!(await getProject(id))) throw new HttpError(404, `project "${id}" not found`);
  await db.run('delete from projects where id = ?', [id]);
}

function normPath(p) {
  p = clean(p);
  return p ? resolve(p.replace(/^~/, homedir())).replace(/\/$/, '') : null;
}

// ---------- comments ----------

const SELECT = `
  select c.*, p.name as project_name, p.color as project_color,
    (select json_group_array(json_object('id', a.id, 'name', a.name, 'type', a.type, 'size', a.size, 'created_at', a.created_at))
       from attachments a where a.comment_id = c.id) as attachments,
    (select e.note from events e where e.comment_id = c.id and e.type = 'reopened' order by e.id desc limit 1) as reopen_note,
    (select e.at from events e where e.comment_id = c.id and e.type = 'reopened' order by e.id desc limit 1) as reopened_at,
    (select e.actor from events e where e.comment_id = c.id and e.type = 'reopened' order by e.id desc limit 1) as reopened_by,
    (select json_group_array(json_object('id', e.id, 'type', e.type, 'at', e.at, 'actor', e.actor, 'note', e.note))
       from events e where e.comment_id = c.id and e.type in ('fixed', 'reopened')
       and exists (select 1 from events r where r.comment_id = c.id and r.type = 'reopened')) as thread
  from comments c left join projects p on p.id = c.project_id`;

// thread: every fix and reopen, oldest first — only for comments that came back at least once
const withAttachments = (c) => c && {
  ...c,
  attachments: JSON.parse(c.attachments || '[]'),
  thread: JSON.parse(c.thread || '[]').sort((a, b) => a.id - b.id),
};

export async function listComments({ project, status, q, limit = 500, archived } = {}) {
  const where = ['c.deleted_at is null'];
  const args = [];
  // archived (cleaned off the pile) comments are hidden unless asked for
  if (archived === 'only') where.push('c.archived_at is not null');
  else if (archived !== 'all') where.push('c.archived_at is null');
  if (project) { where.push('c.project_id = ?'); args.push(project); }
  if (status && status !== 'all') {
    const list = String(status).split(',').filter((s) => STATUSES.includes(s));
    if (list.length) { where.push(`c.status in (${list.map(() => '?').join(',')})`); args.push(...list); }
  }
  if (q) {
    where.push('(c.body like ? or c.source like ? or c.location like ? or c.fix_note like ?)');
    args.push(...Array(4).fill(`%${q}%`));
  }
  const rows = await db.all(`${SELECT}
    where ${where.join(' and ')}
    order by case c.status when 'fixed' then 0 when 'open' then 1 else 2 end,
             coalesce(c.done_at, c.fixed_at, c.created_at) desc
    limit ?`, [...args, Number(limit) || 500]);
  return rows.map(withAttachments);
}

export async function getComment(id) {
  const c = withAttachments(await db.get(`${SELECT} where c.id = ? and c.deleted_at is null`, [Number(id)]));
  if (!c) throw new HttpError(404, `comment #${id} not found`);
  c.events = await db.all('select at, actor, type, note from events where comment_id = ? order by id', [c.id]);
  return c;
}

const logEvent = (commentId, type, actor, note) =>
  db.run('insert into events (comment_id, at, actor, type, note) values (?, ?, ?, ?, ?)',
    [commentId, now(), clean(actor), type, clean(note)]);

async function projectIdFrom(ref) {
  if (!ref) return null;
  const p = await resolveProject(ref);
  if (!p) throw new HttpError(404, `project "${ref}" not found — create it first`);
  return p.id;
}

export async function createComment({ body, project, source, author, location, actor }) {
  body = clean(body);
  if (!body) throw new HttpError(400, 'body is required');
  const t = now();
  const { lastInsertRowid } = await db.run(`
    insert into comments (project_id, body, source, author, location, created_at, updated_at)
    values (?, ?, ?, ?, ?, ?, ?)`,
    [await projectIdFrom(project), body, clean(source), clean(author), clean(location), t, t]);
  await logEvent(lastInsertRowid, 'created', actor || author, null);
  return getComment(lastInsertRowid);
}

export async function updateComment(id, fields) {
  const c = await getComment(id);
  const next = {
    body: fields.body !== undefined ? clean(fields.body) : c.body,
    source: fields.source !== undefined ? clean(fields.source) : c.source,
    author: fields.author !== undefined ? clean(fields.author) : c.author,
    location: fields.location !== undefined ? clean(fields.location) : c.location,
    project_id: fields.project !== undefined ? await projectIdFrom(fields.project) : c.project_id,
  };
  if (!next.body) throw new HttpError(400, 'body cannot be empty');
  // one history line per save, saying what changed
  const names = { body: 'text', project_id: 'project', location: 'where', source: 'source', author: 'author' };
  const changed = Object.keys(names).filter((k) => (next[k] ?? null) !== (c[k] ?? null)).map((k) => names[k]);
  if (!changed.length) return c;
  await db.run('update comments set body=?, source=?, author=?, location=?, project_id=?, updated_at=? where id=?',
    [next.body, next.source, next.author, next.location, next.project_id, now(), c.id]);
  await logEvent(c.id, 'edited', fields.actor, changed.join(', '));
  return getComment(c.id);
}

/**
 * open  → fixed : someone (usually an agent) says it's handled. A note is required.
 * fixed → done  : you checked it. Only humans should do this.
 * any   → open  : reopen, with a note saying what's still wrong.
 */
export async function setStatus(id, { status, note, actor }) {
  if (!STATUSES.includes(status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
  const c = await getComment(id);
  if (c.status === status) throw new HttpError(409, `comment #${c.id} is already ${status}`);
  if (status === 'fixed' && !clean(note)) throw new HttpError(400, 'a note describing the fix is required');
  const t = now();
  if (c.archived_at) await db.run('update comments set archived_at=null where id=?', [c.id]);
  if (status === 'fixed') {
    await db.run('update comments set status=?, fix_note=?, fixed_by=?, fixed_at=?, done_at=null, updated_at=? where id=?',
      ['fixed', clean(note), clean(actor), t, t, c.id]);
  } else if (status === 'done') {
    await db.run('update comments set status=?, done_at=?, updated_at=? where id=?', ['done', t, t, c.id]);
  } else {
    await db.run('update comments set status=?, done_at=null, updated_at=? where id=?', ['open', t, c.id]);
  }
  await logEvent(c.id, status === 'open' ? 'reopened' : status, actor, note);
  return getComment(c.id);
}

export async function addNote(id, { note, actor }) {
  const c = await getComment(id);
  if (!clean(note)) throw new HttpError(400, 'note is required');
  await logEvent(c.id, 'note', actor, note);
  await db.run('update comments set updated_at=? where id=?', [now(), c.id]);
  return getComment(c.id);
}

/** Delete: the comment leaves every list but stays restorable (undo) for DELETED_DAYS, then purgeDeleted removes it. */
export const DELETED_DAYS = 30;
export async function deleteComment(id, actor) {
  const c = await getComment(id);
  const t = now();
  await db.run('update comments set deleted_at = ?, updated_at = ? where id = ?', [t, t, c.id]);
  await logEvent(c.id, 'deleted', actor, null);
}

/** Bring deleted comments back. → the ids that came back. */
export async function restoreDeleted({ ids, actor }) {
  const list = (ids || []).map(Number).filter(Boolean);
  if (!list.length) return [];
  const rows = await db.all(`select id from comments where deleted_at is not null and id in (${list.map(() => '?').join(',')})`, list);
  for (const { id } of rows) {
    await db.run('update comments set deleted_at = null, updated_at = ? where id = ?', [now(), id]);
    await logEvent(id, 'undeleted', actor, null);
  }
  return rows.map((r) => r.id);
}

/** Remove comments deleted more than DELETED_DAYS ago (with their history and attachments). → how many. */
export async function purgeDeleted() {
  const before = new Date(Date.now() - DELETED_DAYS * 86400000).toISOString();
  const r = await db.run('delete from comments where deleted_at is not null and deleted_at < ?', [before]);
  return r.changes || 0;
}

// ---------- several comments at once (the board's multi-select) ----------
/**
 * Spell out a bulk request: { ids, action, status, note, project, letGo } or { items: [{ id, … }] }.
 * Each item takes the request's own fields unless it has its own (undo sends a note per comment).
 * action: 'status' (status, note, letGo: fixed and then done), 'move' (project) or 'delete'.
 */
export function bulkItems(body = {}) {
  const { items, ids, ...shared } = body;
  const list = Array.isArray(items) ? items : Array.isArray(ids) ? ids.map((id) => ({ id })) : null;
  if (!list?.length) throw new HttpError(400, 'send ids (or items) to change');
  if (list.length > 1000) throw new HttpError(400, 'at most 1000 comments at once');
  const out = list.map((x) => ({ ...shared, ...x }));
  for (const x of out) if (!['status', 'move', 'delete'].includes(x.action)) throw new HttpError(400, 'action must be status, move or delete');
  return out;
}

/** One change on one comment on this side. → the comment after it (null when deleted). */
export async function bulkOne(x, actor) {
  if (x.action === 'delete') { await deleteComment(x.id, actor); return null; }
  if (x.action === 'move') return updateComment(x.id, { project: x.project ?? null, actor });
  let c = await setStatus(x.id, { status: x.status, note: x.note, actor });
  if (x.letGo && x.status === 'fixed') c = await setStatus(c.id, { status: 'done', actor });
  return c;
}

/** Run each item; one that can't change is skipped with the reason, the rest go on. */
export async function bulk(items, actor) {
  const done = [];
  const skipped = [];
  for (const x of items) {
    try { await bulkOne(x, actor); done.push({ id: Number(x.id) }); } catch (e) { skipped.push({ id: Number(x.id), why: e.message }); }
  }
  return { done, skipped };
}

// ---------- cleaning the pile ----------

/** Archive done comments (all, one project's, or the given ids; olderThan: only those done before that time). Returns the ids that were archived. */
export async function cleanPile({ project, ids, olderThan, actor } = {}) {
  let rows;
  if (olderThan) {
    rows = await db.all(`select id from comments where status = 'done' and archived_at is null and deleted_at is null and done_at < ?`, [olderThan]);
  } else if (Array.isArray(ids) && ids.length) {
    const list = ids.map(Number).filter(Boolean);
    rows = await db.all(`select id from comments where status = 'done' and archived_at is null and deleted_at is null and id in (${list.map(() => '?').join(',')})`, list);
  } else if (project) {
    rows = await db.all(`select id from comments where status = 'done' and archived_at is null and deleted_at is null and project_id = ?`, [await projectIdFrom(project)]);
  } else {
    rows = await db.all(`select id from comments where status = 'done' and archived_at is null and deleted_at is null`);
  }
  const t = now();
  for (const { id } of rows) {
    await db.run('update comments set archived_at = ?, updated_at = ? where id = ?', [t, t, id]);
    await logEvent(id, 'archived', actor, null);
  }
  return rows.map((r) => r.id);
}

/** Put archived comments back on the pile. */
export async function restorePile({ ids, actor }) {
  const list = (ids || []).map(Number).filter(Boolean);
  if (!list.length) return [];
  const rows = await db.all(`select id from comments where archived_at is not null and id in (${list.map(() => '?').join(',')})`, list);
  for (const { id } of rows) {
    await db.run('update comments set archived_at = null, updated_at = ? where id = ?', [now(), id]);
    await logEvent(id, 'unarchived', actor, null);
  }
  return rows.map((r) => r.id);
}

// ---------- settings ----------

const bool = (k, v) => { if (![true, false, 'true', 'false', 1, 0, '1', '0'].includes(v)) throw new HttpError(400, `${k} must be true or false`); return v === true || v === 'true' || v === 1 || v === '1'; };

// auto_clean_days: archive done comments this many days after they were approved (0 = never)
const SETTINGS = { auto_clean_days: { fallback: 0, parse: (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 365) throw new HttpError(400, 'auto_clean_days must be a whole number of days from 0 (never) to 365'); return n; } },
  // Deleting screenshots and files automatically: on or off, how long after (in hours), and counted from when —
  // 'archived' (the comment was cleaned off the pile), 'done' (it was approved) or 'attached' (any comment).
  files_auto_delete: { fallback: true, parse: (v) => bool('files_auto_delete', v) },
  files_delete_after_hours: { fallback: 90 * 24, parse: (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 10 * 365 * 24) throw new HttpError(400, 'files_delete_after_hours must be a whole number of hours from 1 to 87600 (10 years)'); return n; } },
  files_delete_from: { fallback: 'archived', parse: (v) => { if (!['archived', 'done', 'attached'].includes(v)) throw new HttpError(400, 'files_delete_from must be archived, done or attached'); return v; } },
  // ask_before_agent / ask_before_delete: confirm before Ask Claude opens a session, and before a comment is deleted
  ask_before_agent: { fallback: true, parse: (v) => bool('ask_before_agent', v) },
  ask_before_delete: { fallback: true, parse: (v) => bool('ask_before_delete', v) },
  // theme: the board's look, everywhere it's open (Mac panel, quick window, browser)
  // language: the board's words (auto follows each device's language)
  language: { fallback: 'auto', parse: (v) => { if (!['auto', 'en', 'es'].includes(v)) throw new HttpError(400, 'language must be auto, en or es'); return v; } },
  // look: the monkeys, or a simple board without them
  look: { fallback: 'monkeys', parse: (v) => { if (!['monkeys', 'simple'].includes(v)) throw new HttpError(400, 'look must be monkeys or simple'); return v; } },
  theme: { fallback: 'system', parse: (v) => { if (!['system', 'light', 'dark'].includes(v)) throw new HttpError(400, 'theme must be system, light or dark'); return v; } },
};

export async function getSettings() {
  const rows = await db.all('select key, value from settings');
  const saved = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return Object.fromEntries(Object.entries(SETTINGS).map(([k, d]) => [k, k in saved ? d.parse(saved[k]) : d.fallback]));
}

export async function updateSettings(fields = {}) {
  for (const [k, v] of Object.entries(fields)) {
    if (!SETTINGS[k]) throw new HttpError(400, `unknown setting "${k}"`);
    await db.run('insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value', [k, String(SETTINGS[k].parse(v))]);
  }
  return getSettings();
}

// ---------- attachments (screenshots, images, PDFs) ----------

export async function addAttachment(commentId, { name, type, data, actor }) {
  const c = await getComment(commentId);
  type = (type || '').toLowerCase() || 'application/octet-stream';
  // anything goes (screenshots, PDFs, Word, Excel, zips…) except types a browser would run as a page or script
  if (/^(text\/html|application\/xhtml|image\/svg|text\/javascript|application\/(x-)?javascript|application\/ecmascript)/.test(type)) {
    throw new HttpError(415, 'web pages, SVGs and scripts can’t be attached; zip them first');
  }
  if (!data?.length) throw new HttpError(400, 'empty file');
  if (data.length > MAX_ATTACHMENT) throw new HttpError(413, 'file is larger than 8 MB');
  const { lastInsertRowid } = await db.run(
    'insert into attachments (comment_id, name, type, size, data, created_at) values (?, ?, ?, ?, ?, ?)',
    [c.id, clean(name) || 'screenshot', type, data.length, data, now()]);
  await logEvent(c.id, 'attached', actor, clean(name) || 'screenshot');
  return { id: lastInsertRowid, comment_id: c.id, name: clean(name) || 'screenshot', type, size: data.length };
}

const FROM = {
  archived: { where: 'c.archived_at is not null and c.archived_at < ?', why: 'the comment had been cleaned off the pile' },
  done: { where: "c.status = 'done' and c.done_at < ?", why: 'the comment had been approved' },
  attached: { where: 'a.created_at < ?', why: 'they were old enough' },
};

/** How many attachments a rule would delete right now (the settings ask before saving one that deletes some). */
export async function countOldFiles({ olderThan, from = 'archived' }) {
  const rule = FROM[from] || FROM.archived;
  const r = await db.get(`select count(*) as n from attachments a join comments c on c.id = a.comment_id where ${rule.where}`, [olderThan]);
  return r?.n || 0;
}

/**
 * Delete attachments whose clock ran out: counted from the clean-up, the approval, or when they were attached.
 * Each comment that lost some gets a history line. Returns how many went.
 */
export async function forgetOldFiles({ olderThan, from = 'archived', actor }) {
  const rule = FROM[from] || FROM.archived;
  const rows = await db.all(`select a.id, a.comment_id from attachments a join comments c on c.id = a.comment_id
    where ${rule.where}`, [olderThan]);
  const byComment = new Map();
  for (const r of rows) byComment.set(r.comment_id, [...(byComment.get(r.comment_id) || []), r.id]);
  for (const [commentId, ids] of byComment) {
    await db.run(`delete from attachments where id in (${ids.map(() => '?').join(',')})`, ids);
    await logEvent(commentId, 'note', actor, `${ids.length} attachment(s) deleted automatically: ${rule.why}`);
  }
  return rows.length;
}

/** Give the space of deleted rows (screenshots) back to the disk. */
export async function compact() {
  await db.exec('vacuum; pragma wal_checkpoint(truncate);');
}

export async function getAttachment(id) {
  const a = await db.get('select * from attachments where id = ?', [Number(id)]);
  if (!a) throw new HttpError(404, `attachment ${id} not found`);
  return { ...a, data: Buffer.from(a.data) };
}

export async function deleteAttachment(id) {
  const a = await db.get('select comment_id, name from attachments where id = ?', [Number(id)]);
  if (!a) throw new HttpError(404, `attachment ${id} not found`);
  await db.run('delete from attachments where id = ?', [Number(id)]);
  await logEvent(a.comment_id, 'detached', null, a.name);
}
