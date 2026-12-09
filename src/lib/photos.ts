import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect, useState } from 'react'
import { db } from '../db/db'
import { createEntity, listAlive, updateEntity } from '../db/repo'
import { compressImage } from './image'

export async function savePhoto(file: File): Promise<string> {
  const { blob, width, height } = await compressImage(file)
  const photo = await createEntity(db.photos, { blob, mime: blob.type, width, height })
  return photo.id
}

export function usePhotoUrl(photoId: string | null | undefined): string | null {
  const photo = useLiveQuery(() => (photoId ? db.photos.get(photoId) : undefined), [photoId])
  const [entry, setEntry] = useState<{ blob: Blob; url: string } | null>(null)
  const blob = photo && !photo.deletedAt ? photo.blob : null
  useEffect(() => {
    if (!blob) return
    // Blob URL は外部リソースなので、作成と解放を effect で対にする
    const url = URL.createObjectURL(blob)
    // oxlint-disable-next-line react/set-state-in-effect
    setEntry({ blob, url })
    return () => URL.revokeObjectURL(url)
  }, [blob])
  return blob && entry?.blob === blob ? entry.url : null
}

export interface PhotoStats {
  count: number
  bytes: number
}

export async function photoStats(): Promise<PhotoStats> {
  const photos = await listAlive(db.photos)
  return { count: photos.length, bytes: photos.reduce((n, p) => n + (p.blob?.size ?? 0), 0) }
}

export interface ShrinkResult {
  shrunk: number
  before: number // 縮小した写真の元の合計バイト数
  after: number
}

// 以前の設定（品質 0.82 など）で保存した写真を今の設定で圧縮し直す。
// 1割以上小さくならない写真はそのまま（同じ写真を何度も劣化させないため）。
// 更新日時が新しくなるので、他の端末と統合しても縮小後の写真が残る。
export async function shrinkStoredPhotos(onProgress?: (done: number, total: number) => void): Promise<ShrinkResult> {
  const photos = await listAlive(db.photos)
  const result: ShrinkResult = { shrunk: 0, before: 0, after: 0 }
  for (const [i, p] of photos.entries()) {
    onProgress?.(i, photos.length)
    if (!p.blob) continue
    try {
      const { blob, width, height } = await compressImage(p.blob)
      if (blob.size < p.blob.size * 0.9) {
        await updateEntity(db.photos, p.id, { blob, mime: blob.type, width, height })
        result.shrunk++
        result.before += p.blob.size
        result.after += blob.size
      }
    } catch {
      // 読めない写真は飛ばす
    }
  }
  onProgress?.(photos.length, photos.length)
  return result
}
