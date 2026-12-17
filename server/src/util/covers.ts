export function resizeCover(url: string, size: number): string {
  if (!url) return url
  url = url.replace(/^http:\/\//, 'https://')
  if (url.includes('126.net')) {
    const base = url.split('?')[0]
    return `${base}?param=${size}y${size}`
  }
  url = url.replace(/T00[12]R\d+x\d+M000/, (m) => m.replace(/R\d+x\d+/, `R${size}x${size}`))
  // 酷狗：https://imge.kugou.com/stdmusic/{size}/...
  if (url.includes('kugou.com/stdmusic/')) return url.replace(/\/stdmusic\/\d+\//, `/stdmusic/${size}/`)
  // 酷我：https://img1.kuwo.cn/star/albumcover/{size}/...
  if (url.includes('/star/albumcover/')) return url.replace(/\/star\/albumcover\/\d+\//, `/star/albumcover/${size}/`)
  // 汽水/抖音图：~tplv-xxx-resize:800:800.jpeg
  return url.replace(/(~tplv-[^/]+?-resize:)\d+:\d+/, (_, p) => `${p}${size}:${size}`)
}

export function withCoverSize<T extends { cover?: string }>(items: T[], size: number): T[] {
  return items.map((item) => (item.cover ? { ...item, cover: resizeCover(item.cover, size) } : item))
}

export function withAvatarSize<T extends { avatar?: string }>(items: T[], size: number): T[] {
  return items.map((item) =>
    item.avatar ? { ...item, avatar: item.avatar.replace(/R\d+x\d+/, `R${size}x${size}`) } : item,
  )
}
