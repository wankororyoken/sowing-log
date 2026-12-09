import { useLiveQuery } from 'dexie-react-hooks'
import { useRef, useState } from 'react'
import { Page } from '../../components/Layout'
import { db } from '../../db/db'
import {
  countPhotosSince,
  exportBackup,
  exportPhotos,
  importBackup,
  readBackup,
  saveBackupFile,
  sortBackups,
  summarizeBackup,
  type ImportResult,
} from '../../lib/backup'
import { formatDate } from '../../lib/format'
import { photoStats, shrinkStoredPhotos } from '../../lib/photos'

const LAST_BACKUP_KEY = 'lastBackupAt'
const LAST_PHOTO_BACKUP_KEY = 'lastPhotoBackupAt'

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`
const fileSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : mb(bytes))

export function BackupPage() {
  const fileRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const lastBackup = useLiveQuery(async () => (await db.local.get(LAST_BACKUP_KEY))?.value as string | undefined)
  const lastPhotoBackup = useLiveQuery(async () => (await db.local.get(LAST_PHOTO_BACKUP_KEY))?.value as string | undefined)
  const persisted = useLiveQuery(async () => (navigator.storage?.persisted ? navigator.storage.persisted() : false))
  const newPhotos = useLiveQuery(() => countPhotosSince(lastPhotoBackup), [lastPhotoBackup])
  const stats = useLiveQuery(() => photoStats())

  async function runExport(make: () => Promise<File>, key: string) {
    setBusy(true)
    setMessage('')
    try {
      const file = await make()
      const r = await saveBackupFile(file)
      if (r === 'cancelled') return
      await db.local.put({ key, value: new Date().toISOString() })
      setMessage(`${file.name}（${fileSize(file.size)}）を書き出しました。`)
    } catch (e) {
      setMessage(`書き出しに失敗しました: ${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  async function onShrink() {
    if (!confirm('保存済みの写真を圧縮し直して容量を減らします。種袋の文字が読める画質は保ちますが、元の画質には戻せません。よろしいですか？')) return
    setBusy(true)
    setMessage('')
    try {
      const r = await shrinkStoredPhotos((done, total) => setMessage(`写真を圧縮しています… ${done} / ${total}`))
      setMessage(
        r.shrunk
          ? `${r.shrunk} 枚を圧縮しました（${mb(r.before)} → ${mb(r.after)}）。写真のバックアップも書き出し直してください。`
          : '圧縮し直せる写真はありませんでした。',
      )
    } catch (e) {
      setMessage(`圧縮に失敗しました: ${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  async function onImport(files: FileList | null) {
    const list = Array.from(files ?? [])
    if (fileRef.current) fileRef.current.value = ''
    if (!list.length) return
    setBusy(true)
    setMessage('')
    try {
      const backups = sortBackups(await Promise.all(list.map(readBackup)))
      const lines = backups.map((b) => {
        const n = summarizeBackup(b)
        const from = b.exportedBy ? `${b.exportedBy}さんの端末で` : ''
        const what =
          b.kind === 'photos'
            ? `写真 ${n.photos}枚`
            : `播種記録 ${n.records}件・種 ${n.seeds}件・経過 ${n.events}件${b.kind === 'data' ? '' : `・写真 ${n.photos}枚`}`
        return `${from}${formatDate(b.exportedAt)} に書き出した${b.kind === 'photos' ? '写真' : 'データ'}です。\n${what}`
      })
      const ok = confirm(
        `${lines.join('\n\n')}\n\n` +
          'この端末のデータに統合します。この端末のデータは消えず、同じ記録は更新日時が新しい方を残します。よろしいですか？',
      )
      if (!ok) return
      const total: Omit<ImportResult, 'mode'> = { added: 0, updated: 0, skipped: 0, unified: 0 }
      let restored = false
      for (const b of backups) {
        const r = await importBackup(b)
        total.added += r.added
        total.updated += r.updated
        total.skipped += r.skipped
        total.unified += r.unified
        restored ||= r.mode === 'restore'
      }
      const parts = [`追加 ${total.added} 件`, `更新 ${total.updated} 件`, `変更なし ${total.skipped} 件`]
      if (total.unified) parts.push(`同じ名前の作物・圃場などを ${total.unified} 件まとめました`)
      const photosMissing = !backups.some((b) => b.kind !== 'data')
      setMessage(
        `${restored ? '復元' : '統合'}しました（${parts.join(' / ')}）。` +
          (photosMissing ? '写真は別ファイル（sowing-log-photos-….zip）を読み込むと戻ります。' : ''),
      )
      if (restored) {
        alert('バックアップのデータを復元しました。画面を再読み込みします。')
        location.reload()
      }
    } catch (e) {
      setMessage(`読み込みに失敗しました: ${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Page title="バックアップ" back="/more">
      <section className="card">
        <h2>書き出し</h2>
        <p className="small">
          データ（種・記録・経過など）と写真は別々のファイルに書き出します。データは軽いのでこまめに、写真は新しい写真が増えたときに書き出してください。iPhone
          では共有メニューの「"ファイル"に保存」から iCloud Drive を選んでください。
        </p>
        <p className="muted small">前回のデータの書き出し: {lastBackup ? formatDate(lastBackup) : 'まだありません'}</p>
        <button type="button" className="btn primary block" disabled={busy} onClick={() => runExport(exportBackup, LAST_BACKUP_KEY)}>
          {busy ? '処理中…' : 'データを書き出す（写真なし）'}
        </button>
        <p className="muted small">
          前回の写真の書き出し: {lastPhotoBackup ? formatDate(lastPhotoBackup) : 'まだありません'}
          {newPhotos ? `（その後に追加・変更した写真 ${newPhotos}枚）` : ''}
        </p>
        <button type="button" className="btn block" disabled={busy} onClick={() => runExport(exportPhotos, LAST_PHOTO_BACKUP_KEY)}>
          写真を書き出す（ZIP）
        </button>
      </section>

      <section className="card">
        <h2>読み込み・他の端末と統合</h2>
        <p className="small">
          別の端末で書き出したファイルを読み込むと、この端末のデータに統合します。この端末のデータは消えず、同じ記録は更新日時が新しい方を残します。同じ名前の作物・圃場・ロール・経過の種類は1つにまとめます。
        </p>
        <details className="howto">
          <summary>2台の端末をそろえる手順</summary>
          <ol className="small">
            <li>端末Aで「データを書き出す」（写真も必要なら「写真を書き出す」も）→ AirDrop・iCloud Drive・LINE などで端末Bへ送る</li>
            <li>端末Bで「バックアップファイルを選ぶ」→ データと写真のファイルをまとめて選んで統合（Bには A と B の両方の記録がそろう）</li>
            <li>端末Bで書き出し → 端末Aで読み込む（Aにも両方がそろう）</li>
          </ol>
          <p className="muted small">片方で削除・編集した記録も、新しい方としてもう一方に反映されます。</p>
        </details>
        <button type="button" className="btn block" disabled={busy} onClick={() => fileRef.current?.click()}>
          バックアップファイルを選ぶ
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json,application/zip,.zip"
          multiple
          hidden
          onChange={(e) => onImport(e.target.files)}
        />
      </section>

      {message && <p className="notice">{message}</p>}

      <section className="card">
        <h2>写真の容量</h2>
        <p className="small">
          この端末の写真: {stats ? `${stats.count}枚・${mb(stats.bytes)}` : '…'}
          <br />
          以前の設定で保存した写真を圧縮し直すと、容量を3〜4割ほど減らせます（種袋の文字が読める画質は保ちます）。
        </p>
        <button type="button" className="btn block" disabled={busy || !stats?.count} onClick={onShrink}>
          保存済みの写真を圧縮し直す
        </button>
      </section>

      <section className="card">
        <h2>保存状態</h2>
        <p className="small">
          {persisted
            ? 'この端末ではデータが自動で消されないよう保護されています。'
            : 'データの保護が有効になっていません。iPhone ではホーム画面に追加したアプリから使うと保護されます。'}
        </p>
      </section>
    </Page>
  )
}
