import { NextResponse } from 'next/server'
import crypto from 'crypto'
import { Pool } from 'pg'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 300

// One-off tool: moves the website's public Cloudinary images into our own storage (Vercel Blob),
// then points the database at the new copies. Safe to run again. Nothing is deleted, and
// ?undo=1 puts the old addresses back. Needs MEDIA_MIGRATE_KEY.
// Consent PDFs are health data and are deliberately left alone: they must never go into
// public storage.
//   ?status=1  quick look   ?verify=1  check every copy opens   (nothing) find and copy
//   ?rewrite=1 switch the database   ?retry=1 retry failures   ?undo=1 put it back

const URL_RE = /https:\/\/res\.cloudinary\.com\/dfllse3az\/[^\s"'\\<>)]+/g
const PRIVATE = /\/consent\/|\/raw\/upload\/|\.pdf(\?|$)/i
const TYPES = ['text', 'character varying', 'json', 'jsonb']
const BLOB_API = process.env.VERCEL_BLOB_API_URL || 'https://vercel.com/api/blob'
const ident = (s) => `"${String(s).replace(/"/g, '""')}"`
let pool
const pg = () => (pool ||= new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }))

function allowed(request) {
  const key = process.env.MEDIA_MIGRATE_KEY
  const given = new URL(request.url).searchParams.get('key') || ''
  return !!key && given.length === key.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key))
}

function targetPath(from) {
  const after = from.split('/upload/')[1] || from.replace(/^https:\/\/[^/]+\//, '')
  const clean = decodeURIComponent(after.split('?')[0]).replace(/^v\d+\//, '').replace(/\/v\d+\//, '/').replace(/[^\w.\-/]+/g, '_')
  const hash = crypto.createHash('sha1').update(from).digest('hex').slice(0, 6)
  const m = /^(.*?)(\.[a-z0-9]{2,5})?$/i.exec(clean)
  return `etherealsmile/migrated/${m[1]}-${hash}${m[2] || ''}`
}

async function putOwn(pathname, body, contentType) {
  const res = await fetch(`${BLOB_API}/?${new URLSearchParams({ pathname })}`, {
    method: 'PUT',
    body,
    headers: {
      authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}`,
      'x-api-version': '11',
      'x-content-type': contentType || 'application/octet-stream',
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
      'x-cache-control-max-age': '31536000',
    },
  })
  if (!res.ok) {
    let msg = `Storage upload failed (${res.status})`
    try { const j = await res.json(); msg = j?.error?.message || msg } catch {}
    throw new Error(msg)
  }
  return (await res.json()).url
}

export async function GET(request) {
  if (!allowed(request)) return NextResponse.json({ error: 'Not allowed' }, { status: 401 })
  const q = new URL(request.url).searchParams
  const started = Date.now()
  const db = pg()
  try {
    await db.query(`create table if not exists media_migrations (
      from_url text primary key, to_url text, status text not null default 'pending', error text,
      bytes bigint, rewritten boolean not null default false, updated_at timestamptz default now())`)
    const summary = async (extra = {}) => {
      const totals = (await db.query(`select status, rewritten, count(*)::int as n, coalesce(sum(bytes),0)::bigint as bytes from media_migrations group by 1, 2`)).rows
      const failed = (await db.query(`select from_url, error from media_migrations where status = 'failed' limit 50`)).rows
      return NextResponse.json({ ...extra, totals, failed, seconds: Math.round((Date.now() - started) / 1000) })
    }
    if (q.get('status') === '1') return summary()

    if (q.get('verify') === '1') {
      const done = (await db.query(`select to_url from media_migrations where status = 'done'`)).rows
      const bad = []
      for (let i = 0; i < done.length; i += 20) {
        await Promise.all(done.slice(i, i + 20).map(async (d) => {
          try { const r = await fetch(d.to_url, { method: 'HEAD', cache: 'no-store' }); if (!r.ok) bad.push({ to: d.to_url, status: r.status }) }
          catch (e) { bad.push({ to: d.to_url, status: String(e?.message || e) }) }
        }))
      }
      return summary({ checked: done.length, notOpening: bad.length, bad: bad.slice(0, 20) })
    }

    const cols = (await db.query(
      `select table_name, column_name, data_type from information_schema.columns
       where table_schema = 'public' and data_type = any($1) and table_name <> 'media_migrations'`, [TYPES])).rows
    const cast = (c) => (c.data_type === 'character varying' ? 'varchar' : c.data_type)

    // Find every Cloudinary address in the database, and which columns hold them
    const found = new Set()
    const skipped = new Set()
    const hot = []
    for (const c of cols) {
      const rows = (await db.query(
        `select ${ident(c.column_name)}::text as v from ${ident(c.table_name)}
         where position('res.cloudinary.com/dfllse3az/' in ${ident(c.column_name)}::text) > 0`)).rows
      if (rows.length) hot.push(c)
      for (const r of rows) for (const raw of String(r.v).match(URL_RE) || []) {
        const u = raw.replace(/[.,;]+$/, '')
        if (PRIVATE.test(u)) skipped.add(u); else found.add(u)
      }
    }

    if (q.get('undo') === '1' || q.get('rewrite') === '1') {
      const undo = q.get('undo') === '1'
      const rows = (await db.query(undo
        ? `select from_url, to_url from media_migrations where rewritten = true`
        : `select from_url, to_url from media_migrations where status = 'done' and rewritten = false order by length(from_url) desc`)).rows
      const all = undo ? cols : hot
      let rowsChanged = 0
      for (const d of rows) {
        const [a, b] = undo ? [d.to_url, d.from_url] : [d.from_url, d.to_url]
        for (const c of all) {
          const r = await db.query(
            `update ${ident(c.table_name)} set ${ident(c.column_name)} = replace(${ident(c.column_name)}::text, $1, $2)::${cast(c)}
             where position($1 in ${ident(c.column_name)}::text) > 0`, [a, b])
          rowsChanged += r.rowCount || 0
        }
        await db.query(`update media_migrations set rewritten = $2 where from_url = $1`, [d.from_url, !undo])
      }
      return summary({ [undo ? 'undone' : 'switched']: rows.length, rowsChanged })
    }

    for (const u of found) await db.query(`insert into media_migrations (from_url) values ($1) on conflict do nothing`, [u])
    if (!process.env.BLOB_READ_WRITE_TOKEN) return summary({ error: 'Own storage is not connected', found: found.size })
    if (q.get('retry') === '1') await db.query(`update media_migrations set status = 'pending', error = null where status = 'failed'`)
    const pending = (await db.query(`select from_url from media_migrations where status = 'pending'`)).rows
    const budget = Math.min(Math.max(Number(q.get('budget')) || 45, 5), 200) * 1000
    let copied = 0
    for (let i = 0; i < pending.length; i += 5) {
      if (Date.now() - started > budget) break
      await Promise.all(pending.slice(i, i + 5).map(async (p) => {
        const from = p.from_url
        try {
          const res = await fetch(from, { cache: 'no-store' })
          if (!res.ok) throw new Error(`Download failed (${res.status})`)
          const type = (res.headers.get('content-type') || 'application/octet-stream').split(';')[0]
          const buf = Buffer.from(await res.arrayBuffer())
          const to = await putOwn(targetPath(from), buf, type)
          await db.query(`update media_migrations set to_url = $2, status = 'done', bytes = $3, error = null, updated_at = now() where from_url = $1`, [from, to, buf.length])
          copied++
        } catch (e) {
          await db.query(`update media_migrations set status = 'failed', error = $2, updated_at = now() where from_url = $1`, [from, String(e?.message || e)])
        }
      }))
    }
    return summary({ foundInDatabaseNow: found.size, leftAlonePrivate: skipped.size, columnsWithMedia: hot.map((c) => `${c.table_name}.${c.column_name}`), copiedThisRun: copied })
  } catch (e) {
    console.error('[migrate-media]', e)
    return NextResponse.json({ error: String(e?.message || e) }, { status: 500 })
  }
}
