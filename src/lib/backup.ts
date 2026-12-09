import { db } from '../db/db'
import { updateSession } from '../db/init'
import { getSession, listAlive } from '../db/repo'
import type { BaseEntity, Photo } from '../db/types'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { normalizeName, remapForFarm, rollKey, type LocalNames, type Row, type Tables } from './merge'

// 同期対象のテーブル（local は端末ごとの設定なので含めない）
const TABLES = [
  'farms',
  'fields',
  'crops',
  'seeds',
  'machines',
  'rolls',
  'sprocketCombos',
  'spacingEntries',
  'sowingRecords',
  'sowingSeeds',
  'eventTypes',
  'progressEvents',
  'photos',
] as const
type TableName = (typeof TABLES)[number]

// kind: data = 写真を除いたデータ（JSON）、photos = 写真だけ（ZIP）、未指定 = 以前の形式（写真も JSON に含む）
export interface BackupFile {
  app: 'sowing-log'
  format: 1
  kind?: 'data' | 'photos'
  exportedAt: string
  farmId: string
  exportedBy?: string // 書き出した端末の記録者名
  tables: Partial<Record<TableName, Record<string, unknown>[]>>
}

const PHOTO_MANIFEST = 'photos.json'

async function dataUrlToBlob(url: string): Promise<Blob> {
  return (await fetch(url)).blob()
}

function stamp(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

function header(kind: BackupFile['kind']): Omit<BackupFile, 'tables'> {
  return { app: 'sowing-log', format: 1, kind, exportedAt: new Date().toISOString(), farmId: getSession().farmId, exportedBy: getSession().userName }
}

// 削除されていない種袋・ロール・播種記録・経過から使われている写真の ID。
// 外した写真や撮り直す前の写真は端末には残っているが、バックアップには含めない。
async function referencedPhotoIds(): Promise<Set<string>> {
  const ids = new Set<string>()
  const add = (v: unknown) => {
    if (typeof v === 'string' && v) ids.add(v)
  }
  for (const s of await aliveRows('seeds')) [s.photoFrontId, s.photoBackId].forEach(add)
  for (const r of await aliveRows('rolls')) add(r.photoId)
  for (const t of ['sowingRecords', 'progressEvents'] as const) {
    for (const r of await aliveRows(t)) (r.photoIds as string[] | undefined)?.forEach(add)
  }
  return ids
}

async function photosToBackUp(): Promise<Photo[]> {
  const ids = await referencedPhotoIds()
  return (await listAlive(db.photos)).filter((p) => ids.has(p.id) && p.blob)
}

// 前回の写真の書き出しより後に追加・変更された写真の枚数（書き出しを促す表示用）
export async function countPhotosSince(since: string | undefined): Promise<number> {
  const photos = await photosToBackUp()
  return since ? photos.filter((p) => p.updatedAt > since).length : photos.length
}

// 写真を除いたデータ。写真は別ファイル（exportPhotos）にして、毎回のバックアップを軽くする。
export async function exportBackup(): Promise<File> {
  const farmId = getSession().farmId
  const tables: BackupFile['tables'] = {}
  for (const name of TABLES) {
    if (name === 'photos') continue
    tables[name] = (await db.table(name).where('farmId').equals(farmId).toArray()) as Record<string, unknown>[]
  }
  const body: BackupFile = { ...header('data'), tables }
  return new File([JSON.stringify(body)], `sowing-log-${stamp()}.json`, { type: 'application/json' })
}

// 写真だけを ZIP に書き出す（photos.json に写真の情報、photos/ に JPEG そのもの）。
// JSON に Base64 で埋め込むより約3割小さく、ZIP を開けば写真を直接見られる。
export async function exportPhotos(): Promise<File> {
  const photos = await photosToBackUp()
  const files: Record<string, [Uint8Array, { level: 0 }]> = {}
  const rows: Record<string, unknown>[] = []
  for (const p of photos) {
    const { blob, ...meta } = p
    const path = `photos/${p.id}.${blob.type === 'image/png' ? 'png' : 'jpg'}`
    files[path] = [new Uint8Array(await blob.arrayBuffer()), { level: 0 }] // JPEG はこれ以上縮まないので無圧縮で格納
    rows.push({ ...meta, blob: path })
  }
  const manifest: BackupFile = { ...header('photos'), tables: { photos: rows } }
  files[PHOTO_MANIFEST] = [strToU8(JSON.stringify(manifest)), { level: 0 }]
  const zip = zipSync(files)
  return new File([zip as Uint8Array<ArrayBuffer>], `sowing-log-photos-${stamp()}.zip`, { type: 'application/zip' })
}

// iPhone では共有シートから「ファイルに保存」→ iCloud Drive を選べる。使えない環境ではダウンロード。
export async function saveBackupFile(file: File): Promise<'shared' | 'downloaded' | 'cancelled'> {
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: file.name })
      return 'shared'
    } catch (e) {
      if ((e as Error).name === 'AbortError') return 'cancelled'
    }
  }
  const url = URL.createObjectURL(file)
  const a = document.createElement('a')
  a.href = url
  a.download = file.name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return 'downloaded'
}

export interface ImportResult {
  added: number
  updated: number
  skipped: number
  unified: number // 同じ名前の作物・圃場などを1つにまとめた件数
  mode: 'same' | 'merge' | 'restore'
}

const NOT_BACKUP = '播種記録のバックアップファイルではありません'

function checkHeader(json: BackupFile) {
  if (json?.app !== 'sowing-log' || json.format !== 1) throw new Error(NOT_BACKUP)
  return json
}

export async function readBackup(file: Blob): Promise<BackupFile> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return checkHeader(JSON.parse(strFromU8(bytes)) as BackupFile) // "PK" で始まらなければ JSON
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(bytes)
  } catch {
    throw new Error(NOT_BACKUP)
  }
  if (!entries[PHOTO_MANIFEST]) throw new Error(NOT_BACKUP)
  const manifest = checkHeader(JSON.parse(strFromU8(entries[PHOTO_MANIFEST])) as BackupFile)
  const photos = (manifest.tables.photos ?? []).flatMap((p) => {
    const data = entries[p.blob as string]
    return data ? [{ ...p, blob: new Blob([data as Uint8Array<ArrayBuffer>], { type: (p.mime as string) || 'image/jpeg' }) }] : []
  })
  return { ...manifest, tables: { photos } }
}

// 複数ファイルを選んだときは、データ → 写真の順に取り込む（農場の切り替えをデータ側で先に済ませるため）
export function sortBackups(list: BackupFile[]): BackupFile[] {
  return [...list].sort((a, b) => Number(a.kind === 'photos') - Number(b.kind === 'photos'))
}

// 取り込み前の確認用（削除済みを除いた件数）
export function summarizeBackup(b: BackupFile) {
  const count = (t: TableName) => (b.tables[t] ?? []).filter((r) => !r.deletedAt).length
  return { records: count('sowingRecords'), seeds: count('seeds'), events: count('progressEvents'), photos: count('photos') }
}

// この農場の削除されていない行（テーブル名で引く汎用版）
async function aliveRows(t: TableName): Promise<Row[]> {
  return (await db.table(t).where('farmId').equals(getSession().farmId).toArray()).filter((r: Row) => !r.deletedAt)
}

// この端末に、まだ利用者が入力したデータがあるか（初期マスタだけなら「空」）
async function hasOwnData(): Promise<boolean> {
  for (const t of ['sowingRecords', 'seeds', 'fields', 'crops', 'rolls'] as const) {
    if ((await aliveRows(t)).length > 0) return true
  }
  return false
}

async function localNames(): Promise<LocalNames> {
  const names = async (t: TableName) => new Map((await aliveRows(t)).map((r) => [normalizeName(r.name), r.id]))
  return {
    crops: await names('crops'),
    fields: await names('fields'),
    eventTypes: await names('eventTypes'),
    rolls: new Map((await listAlive(db.rolls)).map((r) => [rollKey(r.machineId, r.name), r.id])),
  }
}

// 取り込みのしかた
//  - 同じ農場（自分のバックアップ）: そのまま突き合わせる
//  - この端末が空（機種変更など）: バックアップの農場に切り替えて復元する
//  - 別の端末で記録したデータ: この端末の農場に書き換えて統合する（同じ名前の作物・圃場などは1つにまとめる）
// いずれも id ごとに「更新日時が新しい方を残す」（将来のクラウド同期と同じ考え方）。
export async function importBackup(backup: BackupFile): Promise<ImportResult> {
  const localFarm = getSession().farmId
  const mode: ImportResult['mode'] = backup.farmId === localFarm ? 'same' : (await hasOwnData()) ? 'merge' : 'restore'
  const result: ImportResult = { added: 0, updated: 0, skipped: 0, unified: 0, mode }

  let tables = backup.tables as Tables
  if (mode === 'merge') {
    const remapped = remapForFarm(tables, backup.farmId, localFarm, await localNames())
    tables = remapped.tables
    result.unified = remapped.unified
  }

  // IndexedDB のトランザクション中に fetch などを待つと自動コミットされてしまうため、写真の復元は先に済ませる
  const photos = await Promise.all(
    (tables.photos ?? []).map(async (p) => ({ ...p, blob: typeof p.blob === 'string' ? await dataUrlToBlob(p.blob) : p.blob })),
  )
  const rowsOf = (name: TableName): Row[] => (name === 'photos' ? photos : (tables[name] ?? []))
  await db.transaction('rw', TABLES.map((t) => db.table(t)), async () => {
    for (const name of TABLES) {
      const table = db.table(name)
      for (const row of rowsOf(name)) {
        const incoming = row as unknown as BaseEntity
        const existing = (await table.get(incoming.id)) as BaseEntity | undefined
        if (!existing) {
          await table.add(row)
          result.added++
        } else if (incoming.updatedAt > existing.updatedAt) {
          await table.put(row)
          result.updated++
        } else {
          result.skipped++
        }
      }
    }
  })
  if (mode === 'restore') await updateSession({ farmId: backup.farmId })
  return result
}
