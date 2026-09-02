/**
 * The message table, and nothing that decides which language to read it in.
 *
 * No `'use client'`: the server has to resolve the language before the first
 * byte of HTML, so this module is reachable from both sides. Choosing is
 * `locale-server.ts` on the way in and `locale.tsx` on the way down.
 *
 * Stored field names, enum values and tag namespaces stay English — they are
 * identifiers, and translating them would fork the vocabulary agents share.
 * What is translated is what a person reads.
 */
import type { Locale } from '@/../amplify/shared/decisions'

export type { Locale }

const STRINGS = {
  en: {
    'nav.notes': 'Notes',
    'nav.tasks': 'Tasks',
    'nav.files': 'Files',
    'nav.search': 'Search',
    'nav.account': 'Account',
    'nav.keys': 'API keys',
    'nav.members': 'Members',
    'auth.signIn': 'Sign in',
    'auth.register': 'Register',
    'auth.email': 'Email',
    'auth.password': 'Password',
    'auth.passkey': 'Sign in with a passkey',
    'auth.addPasskey': 'Add a passkey',
    'auth.signOut': 'Sign out',
    'auth.noSession': 'No session in this tab. A session lasts until the tab is closed.',
    'auth.waiting':
      'Your account is waiting for an administrator to approve it. No confirmation mail is sent — approval happens inside the workspace.',
    'common.loading': 'Loading…',
    'common.save': 'Save',
    'common.cancel': 'Cancel',
    'common.delete': 'Delete',
    'common.back': 'Back',
    'account.language': 'Language',
    'account.languageHint': 'Which language this workspace speaks to you in. Agents keep their own.',
  },
  ja: {
    'nav.notes': 'ノート',
    'nav.tasks': 'タスク',
    'nav.files': 'ファイル',
    'nav.search': '検索',
    'nav.account': 'アカウント',
    'nav.keys': 'APIキー',
    'nav.members': 'メンバー',
    'auth.signIn': 'サインイン',
    'auth.register': '登録',
    'auth.email': 'メールアドレス',
    'auth.password': 'パスワード',
    'auth.passkey': 'パスキーでサインイン',
    'auth.addPasskey': 'パスキーを追加',
    'auth.signOut': 'サインアウト',
    'auth.noSession': 'このタブにセッションがありません。セッションはタブを閉じるまで続きます。',
    'auth.waiting':
      'このアカウントは管理者の承認待ちです。確認メールは送られません。承認はワークスペースの内側で行われます。',
    'common.loading': '読み込み中…',
    'common.save': '保存',
    'common.cancel': 'キャンセル',
    'common.delete': '削除',
    'common.back': '戻る',
    'account.language': '言語',
    'account.languageHint': 'この画面があなたに話しかける言語です。エージェント側は別に決まります。'
  },
} as const

export type MessageKey = keyof (typeof STRINGS)['en']

/**
 * English is the fallback, so a missing translation degrades to readable
 * rather than blank.
 *
 * The locale is a required argument. It used to default to one read from
 * `navigator`, which meant the server rendered English and the browser then
 * rendered Japanese over it — React discarded the tree on every page.
 */
export const translate = (key: MessageKey, locale: Locale): string =>
  STRINGS[locale][key] ?? STRINGS.en[key]
