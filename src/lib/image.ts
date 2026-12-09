export interface CompressedImage {
  blob: Blob
  width: number
  height: number
}

// 写真の保存設定。
// 種袋裏面の小さな字（1.5mm 程度）は長辺 1280px だとつぶれて読みにくくなるため、解像度は 1600px のまま、
// JPEG 品質を 0.82 → 0.7 に下げて容量を約4割減らす（文字の読みやすさはほぼ変わらない）。
export const PHOTO_MAX_EDGE = 1600
export const PHOTO_QUALITY = 0.7

// 写真を長辺 maxEdge px の JPEG に縮小する。
export async function compressImage(file: Blob, maxEdge = PHOTO_MAX_EDGE, quality = PHOTO_QUALITY): Promise<CompressedImage> {
  const bitmap = await loadBitmap(file)
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height))
  const width = Math.round(bitmap.width * scale)
  const height = Math.round(bitmap.height * scale)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas not supported')
  ctx.drawImage(bitmap, 0, 0, width, height)
  if ('close' in bitmap) bitmap.close()
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/jpeg', quality),
  )
  return { blob, width, height }
}

async function loadBitmap(file: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if ('createImageBitmap' in window) {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' })
    } catch {
      // Safari の一部バージョンはオプション付きで失敗するので img にフォールバック
    }
  }
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    return img
  } finally {
    URL.revokeObjectURL(url)
  }
}
