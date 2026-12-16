/** 没有真实头像的平台（Apple wrapper 占位账号等）使用本地默认头像，避免外网图片失效 */
export function providerFallbackAvatar(provider?: string): string {
  if (provider === 'apple') return '/avatars/apple.svg'
  if (provider === 'qishui') return '/avatars/qishui.svg'
  return ''
}

export function accountAvatar(account?: { provider?: string; avatar?: string }): string {
  if (!account) return ''
  return account.avatar || providerFallbackAvatar(account.provider)
}

/** 远端头像地址失效时回退到平台默认头像 */
export function handleAvatarError(account: { provider?: string } | undefined, event: Event): void {
  const img = event.target as HTMLImageElement | null
  if (!img || !account) return
  const fallback = providerFallbackAvatar(account.provider)
  if (!fallback || img.dataset.fallback === '1') return
  img.dataset.fallback = '1'
  img.src = fallback
}
