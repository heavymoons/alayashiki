import type { TitleIssue } from '../../amplify/shared/keys'
import type { MessageKey } from './i18n'

/**
 * The title problem to show under the title field, in the reader's language,
 * or undefined when there is none to show yet (#155).
 *
 * An empty title is a reason the page cannot be saved, and the save stays
 * disabled for it, but it is not a mistake somebody has made until they have
 * touched the field: a new page opens with no title, and opening it is not an
 * error. Every other problem only exists because of what was typed, so it is
 * said as soon as it is there.
 */
export const titleMessage = (
  issue: TitleIssue | undefined,
  touched: boolean,
  title: string,
  t: (key: MessageKey) => string,
): string | undefined => {
  if (!issue) return undefined
  switch (issue.kind) {
    case 'empty':
      return touched ? t('edit.titleEmpty') : undefined
    case 'lineBreak':
      return t('edit.titleLineBreak')
    case 'issueLike':
      return t('edit.titleIssueLike').replace('{title}', () => title)
    case 'tooLong':
      return t('edit.titleTooLong')
        .replace('{max}', String(issue.max))
        .replace('{bytes}', String(issue.bytes))
    case 'tooLongNormalised':
      return t('edit.titleTooLongNormalised')
        .replace('{max}', String(issue.max))
        .replace('{bytes}', String(issue.bytes))
  }
}
