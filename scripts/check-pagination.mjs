#!/usr/bin/env node
// check-pagination: flags list queries that read without a bound, and OFFSET paging (rules/pagination-for-every-list.md).
// Dependency-free; scans the SQL string literals of JS/TS/Vue sources.
//
//   node scripts/check-pagination.mjs [paths...] [--baseline file] [--write-baseline] [--json]
//
//   offset          a SQL literal pages with OFFSET (or MySQL "LIMIT a, b"). Use a keyset cursor (Shared pagination/keyset.mjs).
//   unbounded-list  a SELECT with no LIMIT whose rows are all fetched: followed by .all( / .raw( / .toArray(, or iterated
//                   with for...of over sql.exec(...). Aggregate-only selects (COUNT/SUM/... without GROUP BY) are not lists.
//
// A query that is bounded another way (a primary-key IN list of known size, a table capped at a few rows) carries
// "pagination-ok: <reason>" inside the SQL (/* pagination-ok: ... */) or in a comment on one of the three lines above it.
// With no paths it scans "git ls-files". Tests, migrations, fixtures, vendored and built code are skipped.
// Adopting it in a repo with old findings: --write-baseline records them in .pagination-baseline.json (commit it);
// later runs fail only on findings that are not in the baseline, so new code cannot add more. Exit 1 on new findings.
// Limits: it sees one literal at a time, so SQL assembled from pieces or prepared in one statement and run in another
// is missed; reviewers still check those.
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync } from 'node:fs'
import { join, relative, sep, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const EXTS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx', '.vue']
export const SKIP = [/(^|\/)node_modules\//, /(^|\/)(dist|build|out|coverage|vendor|\.wrangler|\.git)\//, /\.(test|spec)\.[cm]?[jt]sx?$/, /(^|\/)(test|tests|__tests__|fixtures|migrations|e2e)\//, /\.d\.[cm]?ts$/, /(^|\/)shared\/pagination\//, /\.min\.js$/]
export const DEFAULT_BASELINE = '.pagination-baseline.json'
const BT = String.fromCharCode(96)

/** String literals of a JS/TS source: { text, start, end, line }. A template substitution becomes "?". */
export function literals(src) {
  const out = []
  let i = 0, line = 1, prevSig = ''
  const n = src.length
  while (i < n) {
    const c = src[i]
    if (c === '\n') { line++; i++; continue }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); const stop = e < 0 ? n : e + 2; for (let k = i; k < stop; k++) if (src[k] === '\n') line++; i = stop; continue }
    if (c === '/' && (prevSig === '' || '(,=:[!&|?{};+-*%~^'.includes(prevSig) || /\b(return|typeof|case|in|of)$/.test(src.slice(Math.max(0, i - 8), i).trimEnd()))) {
      // A regex literal: skip it so quotes inside it are not read as strings.
      let k = i + 1, cls = false
      while (k < n && src[k] !== '\n') { const d = src[k]; if (d === '\\') { k += 2; continue } if (d === '[') cls = true; else if (d === ']') cls = false; else if (d === '/' && !cls) break; k++ }
      // An unterminated "regex" (a JSX closing tag, a division) stops at the newline, which is still counted.
      i = src[k] === '\n' ? k : k + 1; prevSig = ')'; continue
    }
    if (c === "'" || c === '"' || c === BT) {
      const startLine = line, start = i
      let text = '', k = i + 1
      while (k < n) {
        const d = src[k]
        if (d === '\\') { text += src.slice(k, k + 2); if (src[k + 1] === '\n') line++; k += 2; continue }
        if (d === c) break
        if (d === '\n') { if (c !== BT) break; line++ }
        if (c === BT && d === '$' && src[k + 1] === '{') {
          let depth = 1; k += 2
          while (k < n && depth) { const e = src[k]; if (e === '{') depth++; else if (e === '}') depth--; else if (e === '\n') line++; k++ }
          text += '?'
          continue
        }
        text += d; k++
      }
      out.push({ text, start, end: k + 1, line: startLine })
      // A quote that never closes on its line (an apostrophe in JSX text) stops at the newline, which is still counted.
      i = src[k] === '\n' && c !== BT ? k : k + 1; prevSig = ')'; continue
    }
    if (!/\s/.test(c)) prevSig = c
    i++
  }
  return out
}

const isSelect = (sql) => /^\s*(\(\s*)?(with\b[\s\S]*?\bselect|select)\b/i.test(sql) && /\bfrom\b/i.test(sql)
const AGG = /^(count|sum|min|max|avg|total|group_concat|string_agg|array_agg|json_group_array|exists)\s*\(/i

// SQL string values and comments out (a '--' or a LIMIT inside them is not SQL); quoted identifiers kept.
const stripValues = (raw) => raw.replace(/'(?:[^'\\]|\\.|'')*'/g, "''").replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ')
// Quoted identifiers out too (a column named "limit" is not a LIMIT).
const stripIdents = (s) => s.replace(/"[^"]*"|\x60[^\x60]*\x60|\[[^\]]*\]/g, 'x')
// The statement at bracket depth 0: subqueries and CTE bodies emptied, so their LIMIT or "id = ?" do not count.
function topLevel(s) {
  // A whole statement in brackets is the statement.
  for (let t = s.trim(); t.startsWith('(') && t.endsWith(')') && topLevelOnce(t.slice(1, -1)); t = t.slice(1, -1).trim()) s = t.slice(1, -1)
  let prev; do { prev = s; s = s.replace(/\([^()]*\)/g, '()') } while (s !== prev); return s }

function aggregateOnly(top) {
  if (/\bgroup\s+by\b/i.test(top)) return false
  const m = /\bselect\b([\s\S]*?)\bfrom\b/i.exec(top)
  if (!m) return false
  return m[1].split(',').every((c) => AGG.test(c.trim().replace(/^distinct\s+/i, '')) || /^\s*\d+\s*(as\s+\w+)?\s*$/i.test(c))
}

function topLevelOnce(s) { let d = 0; for (const ch of s) { if (ch === '(') d++; else if (ch === ')' && --d < 0) return false } return d === 0 }

// The first call that runs the prepared statement, within the same statement as the literal.
function terminalCall(src, end) {
  // String arguments out first, so a ';' inside .bind('x;y') does not end the statement.
  const after = src.slice(end, end + 400).replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, "''")
    // Type arguments of the run call out too: .all<{ id: number; name: string }>() has a ';' inside.
    .replace(/(\.(?:all|raw|toArray|first|run|get|one|exec)\s*)<[^()]*?>(?=\s*\()/g, '$1')
  const stop = after.search(/;|\n\s*\n|\n\s*(const|let|var|return|await|if|for|while|export|function|throw|yield)\b/)
  const tail = stop >= 0 ? after.slice(0, stop) : after
  // Type arguments allowed: D1's TypeScript API is generic (.all<Row>()).
  const m = /\.(all|raw|toArray|first|run|get|one)\s*(?:<[^()]*>)?\s*\(\s*\)?(\s*\[\s*0\s*\])?/.exec(tail)
  if (!m) return null
  if (m[1] === 'toArray' && m[2]) return 'one'
  return m[1]
}

// WHERE id = ? on the listed table itself: no JOIN at the top level, and a qualifier (t.id) must be the FROM table or
// its alias. "WHERE c.id = ?" on a joined parent table returns every child, so it is still a list.
function primaryKeyLookup(top) {
  if (/\bjoin\b/i.test(top) || /,\s*["\x60]?\w+["\x60]?\s*(\bas\b\s*)?\w*\s*\bwhere\b/i.test(top.replace(/^[\s\S]*?\bfrom\b/i, 'from '))) return false
  const from = /\bfrom\s+["\x60]?(\w+)["\x60]?(?:\s+(?:as\s+)?(?!where\b)(\w+))?/i.exec(top)
  const names = new Set(from ? [from[1], from[2]].filter(Boolean).map((s) => s.toLowerCase()) : [])
  const re = /\bwhere\b([\s\S]*)/i.exec(top)
  if (!re) return false
  for (const m of re[1].matchAll(/(^|[^\w.])(?:["\x60]?(\w+)["\x60]?\.)?["\x60]?id["\x60]?\s*=\s*(\?|\$|:|@)/gi)) if (!m[2] || names.has(m[2].toLowerCase())) return true
  return false
}

/** Blank everything outside <script> blocks of a Vue file (newlines kept, so lines still match). */
export function vueScripts(src) {
  return src.replace(/([\s\S]*?)(<script\b[^>]*>[\s\S]*?<\/script>|$)/g, (m, outside, script) => outside.replace(/[^\n]/g, ' ') + (script || ''))
}

/** Findings in one source text: { line, rule, sql, message }. */
export function scanSource(src, { vue = false } = {}) {
  if (vue) src = vueScripts(src)
  const found = []
  const lines = src.split('\n')
  for (const lit of literals(src)) {
    const raw = lit.text
    if (!/\b(select|offset|limit)\b/i.test(raw)) continue
    const above = lines.slice(Math.max(0, lit.line - 4), lit.line).join('\n')
    if (/pagination-ok\s*:\s*\S/.test(raw) || /pagination-ok\s*:\s*\S/.test(above)) continue
    const values = stripValues(raw)
    const sql = stripIdents(values)
    const top = topLevel(sql)
    // A bare fragment (sql += ' OFFSET ?') counts only in upper case, so UI text such as 'offset' is not read as SQL.
    const fragment = /^\s*OFFSET(\s*$|\s+(\?|\$\d|\d|:\w|@\w))/.test(sql)
    // SQL-looking: a SELECT, a clause fragment in upper case, or a LIMIT bound to a placeholder (not UI text that mentions LIMIT).
    const sqlish = isSelect(sql) || /^\s*(LIMIT|ORDER\s+BY|WHERE|AND)\b/.test(sql) || /\blimit\s+(\?|\$\d|:\w|@\w)/i.test(sql)
    if (fragment || (sqlish && (/\boffset\s+(\?|\$\d|\d|:\w|@\w)/i.test(sql) || /\blimit\s+(\?|\d+|\$\d+|:\w+)\s*,\s*(\?|\d+|\$\d+|:\w+)/i.test(sql)))) {
      found.push({ line: lit.line, rule: 'offset', sql: raw, message: 'OFFSET paging reads every skipped row; use a keyset cursor (WHERE (k, id) < (?, ?) ORDER BY k DESC, id DESC LIMIT n+1)' })
    }
    // Not lists: a lookup by primary key (WHERE id = ?, t.id, "id") at the top level, and SQLite's own catalogue tables.
    const byId = primaryKeyLookup(topLevel(values))
    const catalogue = /\bfrom\s+"?(sqlite_master|sqlite_schema|sqlite_sequence|pragma_\w+)\b/i.test(values)
    if (isSelect(sql) && !/\blimit\b/i.test(top) && !aggregateOnly(top) && !byId && !catalogue) {
      const call = terminalCall(src, lit.end)
      const before = src.slice(Math.max(0, lit.start - 200), lit.start).replace(/\.exec\s*<[^()]*>\s*\(\s*$/, '.exec(')
      const fetchesAll = call === 'all' || call === 'raw' || call === 'toArray' || /for\s*(await\s*)?\(\s*(const|let|var)\s+[^;]*?\bof\s+[\w.$\[\]]*\.exec\s*(?:<[^()]*>)?\s*\(\s*$/.test(before)
      if (fetchesAll) found.push({ line: lit.line, rule: 'unbounded-list', sql: raw, message: 'SELECT with no LIMIT fetches every row; page it (Shared pagination d1Page/doSqlPage, default 50, max 200)' })
    }
  }
  return found
}

function fnv(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 } return h.toString(16).padStart(8, '0') }
/** Baseline key of a finding: file, rule and the SQL with spacing collapsed, so moving a line does not matter. */
export const keyOf = (f) => f.file + '|' + f.rule + '|' + fnv(f.sql.replace(/\s+/g, ' ').trim().toLowerCase())

function walk(dir, root, out) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    const rel = relative(root, p).split(sep).join('/')
    if (e.isDirectory()) { if (!SKIP.some((re) => re.test(rel + '/'))) walk(p, root, out) } else out.push(rel)
  }
  return out
}

export function listFiles(root, paths) {
  let files
  if (paths.length) {
    files = paths.flatMap((p) => { const abs = resolve(root, p); return statSync(abs).isDirectory() ? walk(abs, root, []) : [relative(root, abs).split(sep).join('/')] })
  } else {
    const r = spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 << 20 })
    files = r.status === 0 ? r.stdout.split('\0').filter(Boolean) : walk(root, root, [])
  }
  return files.filter((f) => EXTS.some((x) => f.endsWith(x)) && !SKIP.some((re) => re.test(f)))
}

export function scanRepo(root, paths = []) {
  const findings = []
  for (const file of listFiles(root, paths)) {
    const abs = join(root, file)
    let src
    try { if (statSync(abs).size > 1 << 20) continue; src = readFileSync(abs, 'utf8') } catch { continue }
    for (const f of scanSource(src, { vue: file.endsWith('.vue') })) findings.push({ file, ...f })
  }
  return findings
}

/** Split findings into new ones and ones the baseline already lists (counted, so a second copy of an old query is new). */
export function applyBaseline(findings, baseline) {
  const left = new Map()
  for (const k of baseline || []) left.set(k, (left.get(k) || 0) + 1)
  const fresh = [], known = []
  for (const f of findings) { const k = keyOf(f); if (left.get(k)) { left.set(k, left.get(k) - 1); known.push(f) } else fresh.push(f) }
  const stale = [...left].filter(([, c]) => c > 0).map(([k]) => k)
  return { fresh, known, stale }
}

export function main(argv, root = process.cwd()) {
  const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null }
  const flags = new Set(['--baseline', '--write-baseline', '--json'])
  const paths = argv.filter((a, i) => !flags.has(a) && argv[i - 1] !== '--baseline')
  const findings = scanRepo(root, paths)
  const blPath = resolve(root, val('--baseline') || DEFAULT_BASELINE)
  if (argv.includes('--write-baseline')) {
    writeFileSync(blPath, JSON.stringify({ rule: 'rules/pagination-for-every-list.md', note: 'Old findings, to be paged. Do not add entries by hand: fix the query.', findings: findings.map(keyOf).sort() }, null, 2) + '\n')
    console.log('check-pagination: wrote ' + findings.length + ' finding(s) to ' + relative(root, blPath))
    return 0
  }
  const baseline = existsSync(blPath) ? JSON.parse(readFileSync(blPath, 'utf8')).findings : []
  const { fresh, known, stale } = applyBaseline(findings, baseline)
  if (argv.includes('--json')) console.log(JSON.stringify({ fresh, known: known.length, stale }, null, 2))
  else {
    for (const f of fresh) console.log(f.file + ':' + f.line + ' [' + f.rule + '] ' + f.message + '\n    ' + f.sql.replace(/\s+/g, ' ').trim().slice(0, 140))
    if (stale.length) console.log('check-pagination: ' + stale.length + ' baseline entr' + (stale.length === 1 ? 'y is' : 'ies are') + ' fixed; run --write-baseline to drop them')
    console.log('check-pagination: ' + fresh.length + ' new finding(s), ' + known.length + ' in the baseline (rules/pagination-for-every-list.md)')
  }
  return fresh.length ? 1 : 0
}

const isMain = () => { try { return resolve(process.argv[1]) === fileURLToPath(import.meta.url) } catch { return false } }
if (process.argv[1] && isMain()) process.exitCode = main(process.argv.slice(2))
