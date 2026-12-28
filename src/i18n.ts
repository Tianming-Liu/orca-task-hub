const en: Record<string, string> = {
  待授权: 'Auth needed',
  授权: 'Auth',
  待拍板: 'Decision',
  未读: 'Unread',
  超时催办: 'Response overdue',
  目标到期: 'Target due',
  回看到期: 'Review due',
  到期: 'Due',
  今日: 'Today',
  拍板: 'decision'
}
export const translate = (language: string | undefined, text: string) =>
  language === 'en' ? (en[text] ?? text) : text
