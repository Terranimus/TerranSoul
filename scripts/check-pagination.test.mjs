import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanSource, literals, scanRepo, applyBaseline, keyOf, main } from './check-pagination.mjs'

const BT = String.fromCharCode(96)
const tpl = (s) => BT + s + BT
const rules = (src) => scanSource(src).map((f) => f.rule)

test('flags a D1 list query with no LIMIT fetched with .all()', () => {
  const src = "const { results } = await env.DB.prepare('SELECT id, title FROM invoices WHERE company_id = ? ORDER BY created_at DESC').bind(c).all()\n"
  assert.deepEqual(rules(src), ['unbounded-list'])
  assert.equal(scanSource(src)[0].line, 1)
})

test('flags a multi-line template query, DO SQL toArray and a for...of over sql.exec', () => {
  const a = 'const rows = db.prepare(' + tpl('\n  SELECT *\n  FROM threads\n  WHERE owner = ' + '$' + '{owner}\n') + ').all()\n'
  assert.deepEqual(rules(a), ['unbounded-list'])
  assert.deepEqual(rules("const rows = this.ctx.storage.sql.exec('SELECT * FROM messages ORDER BY ts').toArray()"), ['unbounded-list'])
  assert.deepEqual(rules("for (const r of this.sql.exec('SELECT id FROM devices')) out.push(r)"), ['unbounded-list'])
})

test('flags OFFSET paging and MySQL LIMIT a, b', () => {
  assert.deepEqual(rules("db.prepare('SELECT id FROM t ORDER BY id LIMIT ? OFFSET ?').bind(n, o).all()"), ['offset'])
  assert.deepEqual(rules("const q = 'SELECT id FROM t ORDER BY id LIMIT ' + n + ' OFFSET ' + o"), ['offset'])
  assert.deepEqual(rules(tpl('SELECT id FROM t LIMIT ' + '$' + '{off}, ' + '$' + '{n}')), ['offset'])
  assert.deepEqual(rules("sql += ' OFFSET ?'"), ['offset'], 'an upper-case OFFSET fragment is SQL')
  assert.deepEqual(rules("el.getAttribute('offset'); const s = 'offset by 3 px'"), [], 'UI text is not')
})

test('does not flag bounded, single-row, aggregate or exempted queries', () => {
  for (const src of [
    "db.prepare('SELECT id FROM t WHERE company_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').bind(c, 51).all()",
    "db.prepare('SELECT * FROM t WHERE id = ?').bind(id).first()",
    "db.prepare('SELECT COUNT(*) AS n FROM t WHERE company_id = ?').bind(c).all()",
    "db.prepare('SELECT count(*) AS n, max(ts) AS last FROM t').all()",
    "// pagination-ok: the settings table has one row per company\nconst r = await db.prepare('SELECT key, value FROM settings WHERE company_id = ?').bind(c).all()",
    "db.prepare('SELECT id FROM t WHERE id IN (?, ?, ?) /* pagination-ok: three known ids */').bind(a, b, c).all()",
    "const label = 'Select a file from the list'",
    "db.prepare('SELECT detail FROM monitor_results WHERE id = ? AND org_id = ?').bind(i, o).all()",
    "db.prepare('SELECT name FROM sqlite_master WHERE type = \\'table\\'').all()",
    "db.prepare('SELECT id FROM t')\nconst x = 1\n\nfoo.all()",
  ]) assert.deepEqual(rules(src), [], src)
  assert.deepEqual(rules("db.prepare('SELECT status, COUNT(*) FROM t GROUP BY status').all()"), ['unbounded-list'], 'GROUP BY makes it a list')
  assert.deepEqual(rules("db.prepare('SELECT id, \"limit\" FROM quotas WHERE org = ?').all()"), ['unbounded-list'], 'a column named limit is not a LIMIT')
  assert.deepEqual(rules("db.prepare('SELECT id FROM audit /* LIMIT intentionally absent */').all()"), ['unbounded-list'], 'a LIMIT in a comment is not a LIMIT')
  assert.deepEqual(rules("db.prepare('SELECT * FROM runs WHERE org_id = ? ORDER BY ts').all()"), ['unbounded-list'], 'a tenant column is not the primary key')
})

test('literals skip comments and regex literals, and count lines', () => {
  const src = "// 'SELECT * FROM a'\n/* \"SELECT * FROM b\" */\nconst re = /'x\"/g\nconst s = 'one'\n" + tpl('two\nthree') + "\nconst t = 'four'"
  const l = literals(src)
  assert.deepEqual(l.map((x) => x.text), ['one', 'two\nthree', 'four'])
  assert.deepEqual(l.map((x) => x.line), [4, 5, 7])
})

test('scanRepo skips tests, migrations, vendored pagination and node_modules; baseline lets old findings pass and blocks new ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-pag-'))
  try {
    const put = (p, s) => { mkdirSync(join(dir, p, '..'), { recursive: true }); writeFileSync(join(dir, p), s) }
    const bad = "export const list = (db) => db.prepare('SELECT * FROM logs').all()\n"
    put('src/routes/logs.ts', bad)
    put('src/routes/logs.test.ts', bad)
    put('migrations/0001.ts', bad)
    put('src/shared/pagination/keyset.mjs', bad)
    put('node_modules/x/index.js', bad)
    const found = scanRepo(dir, ['.'])
    assert.deepEqual(found.map((f) => f.file), ['src/routes/logs.ts'])
    assert.equal(main(['.'], dir), 1, 'new finding fails')
    assert.equal(main(['.', '--write-baseline'], dir), 0)
    assert.match(readFileSync(join(dir, '.pagination-baseline.json'), 'utf8'), /src\/routes\/logs\.ts\|unbounded-list\|/)
    assert.equal(main(['.'], dir), 0, 'baselined finding passes')
    put('src/routes/logs.ts', '\n\n' + bad)
    assert.equal(main(['.'], dir), 0, 'moving the line keeps it baselined')
    put('src/routes/audit.ts', "export const a = (db) => db.prepare('SELECT * FROM audit').all()\n")
    assert.equal(main(['.'], dir), 1, 'a new unbounded list fails')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('applyBaseline counts duplicates and reports fixed entries', () => {
  const f = { file: 'a.ts', rule: 'offset', sql: 'SELECT 1 FROM t LIMIT ? OFFSET ?' }
  const k = keyOf(f)
  const r = applyBaseline([f, { ...f }], [k])
  assert.equal(r.known.length, 1)
  assert.equal(r.fresh.length, 1, 'a second copy of an old query is new')
  assert.deepEqual(applyBaseline([], [k]).stale, [k])
})

test('review cases: statement window, JSX and Vue line numbers, LIMIT in a subquery, primary-key lookups, SQL strings', () => {
  // A .first() lookup is not blamed for the .all() of the next statement (no semicolons).
  assert.deepEqual(rules("const u = await db.prepare('SELECT name FROM users WHERE email = ?').bind(e).first()\nconst b = await db.prepare('SELECT x FROM y LIMIT 10').all()"), [])
  assert.deepEqual(rules("const one = this.sql.exec('SELECT v FROM state WHERE k = ?', k).toArray()[0]"), [], 'toArray()[0] is one row')
  // JSX closing tags do not shift line numbers.
  const jsx = "const A = () => <div>\n  <p>x</p>\n</div>\nconst r = db.prepare('SELECT * FROM t').all()"
  assert.deepEqual(scanSource(jsx).map((f) => f.line), [4])
  // Vue: only <script> is read, and lines still match the file.
  const vue = "<template>\n  <p>Don't select from here</p>\n  <a href='x'>y</a>\n</template>\n<script setup lang=\"ts\">\nconst x = 1\nconst r = db.prepare('SELECT * FROM t').all()\n</script>\n"
  assert.deepEqual(scanSource(vue, { vue: true }).map((f) => f.line), [7])
  // A LIMIT inside a subquery or CTE does not bound the outer list.
  assert.deepEqual(rules("db.prepare('SELECT * FROM t WHERE org = ? AND x IN (SELECT x FROM y ORDER BY z LIMIT 1)').all()"), ['unbounded-list'])
  assert.deepEqual(rules("db.prepare('WITH l AS (SELECT id FROM y ORDER BY z LIMIT 1) SELECT * FROM t JOIN l ON 1').all()"), ['unbounded-list'])
  // Primary-key lookups in their usual spellings; an inner "id = ?" does not exempt the outer list.
  assert.deepEqual(rules("db.prepare('SELECT * FROM t WHERE \"id\" = ?').all()"), [])
  assert.deepEqual(rules("db.prepare('SELECT * FROM t WHERE t.id = ?').all()"), [])
  assert.deepEqual(rules("db.prepare('SELECT * FROM items WHERE parent IN (SELECT p FROM g WHERE id = ?)').all()"), ['unbounded-list'])
  // '--' inside a SQL string value is not a comment.
  assert.deepEqual(rules("db.prepare(\"SELECT * FROM t WHERE note <> '--' LIMIT 5\").all()"), [])
  // A UI hint that mentions LIMIT is not SQL.
  assert.deepEqual(rules("const hint = 'Use LIMIT 0, 20 to test the SQL console'"), [])
})

// AI.Template only (the synced copy in an app repo skips it: an app adopts the lint with its own baseline).
test('round-2 review cases: apostrophes in JSX, joined parent ids, bracketed statements, semicolons in arguments', () => {
  assert.deepEqual(scanSource("const A = () => <p>Don't stop</p>\nconst B = 1\nconst r = db.prepare('SELECT * FROM t').all()").map((f) => f.line), [3])
  assert.deepEqual(rules("db.prepare('SELECT m.* FROM messages m JOIN channels c ON m.channel_id = c.id WHERE c.id = ?').bind(id).all()"), ['unbounded-list'])
  assert.deepEqual(rules("db.prepare('SELECT * FROM orders o WHERE o.customer_id = ? OR c.id = ?').all()"), ['unbounded-list'])
  assert.deepEqual(rules("db.prepare('SELECT * FROM orders o WHERE o.id = ?').all()"), [], 'qualified by the FROM alias')
  assert.deepEqual(rules("db.prepare('SELECT * FROM orders AS o WHERE o.id = ?').all()"), [])
  assert.deepEqual(rules("db.prepare('SELECT * FROM orders WHERE orders.id = ?').all()"), [])
  assert.deepEqual(rules("db.prepare('(SELECT * FROM t ORDER BY id LIMIT 5)').all()"), [])
  assert.deepEqual(rules("db.prepare('SELECT * FROM t WHERE a = ?').bind('x;y').all()"), ['unbounded-list'])
  assert.deepEqual(rules("db.prepare('SELECT * FROM t WHERE a = ?').bind('none; nothing', \"it's; n\").all()"), ['unbounded-list'], 'n and both quote kinds')
})

test('round-3 review case: typed D1 and DO calls', () => {
  assert.deepEqual(rules("const r = await db.prepare<Row>('SELECT * FROM t').all<Row>()"), ['unbounded-list'])
  assert.deepEqual(rules("const r = await db.prepare('SELECT * FROM t').raw<[number, string]>()"), ['unbounded-list'])
  assert.deepEqual(rules("const u = await db.prepare('SELECT * FROM t WHERE email = ?').bind(e).first<Row>()"), [])
  assert.deepEqual(rules("for (const r of this.sql.exec<Row>('SELECT id FROM devices')) out.push(r)"), ['unbounded-list'])
  // Inline object types carry ';' (Prettier's one-line style).
  assert.deepEqual(rules("const { results } = await env.DB.prepare('SELECT id, name FROM t').all<{ id: number; name: string }>()"), ['unbounded-list'])
  assert.deepEqual(rules("for (const r of this.sql.exec<{ a: number; b: string }>('SELECT a, b FROM devices')) out.push(r)"), ['unbounded-list'])
  assert.deepEqual(rules("const u = await db.prepare('SELECT * FROM t WHERE email = ?').bind(e).first<{ id: number; n: string }>()\nconst x = await db.prepare('SELECT 1 FROM y LIMIT 1').all()"), [])
})

test('this repository passes its own lint', { skip: !existsSync(join(import.meta.dirname, 'sync-to-repos.mjs')) && 'not AI.Template' }, () => {
  const root = join(import.meta.dirname, '..')
  const found = scanRepo(root)
  assert.deepEqual(found.map((f) => f.file + ':' + f.line + ' ' + f.rule), [])
})
