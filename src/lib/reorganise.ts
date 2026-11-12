import type { Locale } from '@/../amplify/shared/decisions'

/**
 * The request a person copies to their own AI agent to have the wiki
 * reorganised for a purpose (#185).
 *
 * The screen does not call an agent and the server sends nothing: the person
 * pastes this into the agent they already work with, which reaches the wiki
 * through MCP. What the text carries is what a request written by hand tends
 * to leave out — what to read before proposing, what a proposal has to say,
 * and that nothing is changed until the person agrees — so the difference
 * between proposing and editing does not depend on how the request was
 * worded. The rules every connection gets say the same (`guidance.ts`); this
 * says it again where the person starts.
 */
export const reorganisationRequest = (args: { locale: Locale; title: string; purpose: string }): string => {
  const purpose = args.purpose.trim()
  if (args.locale === 'ja') {
    return [
      `alayashiki の Wiki を、次の用途に向けて整理したいです。`,
      '',
      `用途: ${purpose}`,
      `いま見ているページ: 「${args.title}」（必要なら Wiki 全体を対象にしてください）`,
      '',
      '1. まず現状を読んでください: survey_wiki、list_pages（unlinked と recent）、必要なら read_page と pages_linking。',
      '2. 用途に沿った構造案を示してください: 作る・書き換える・閉じる（inactive にする）ページの一覧と、それぞれの理由（読んだ結果のどこから言えるか）、確かめていないこと。',
      '3. 私が了承するまで、どのページも書き換えないでください（Home を含みます）。了承した範囲だけを、読んだ版に対して（expectedRevisionId）1つずつ編集し、何を動かしたかを comment に残してください。消さずに動かし（リダイレクトと inactive）、ほかの人の文章は書き換えないでください。',
    ].join('\n')
  }
  return [
    'I want this alayashiki wiki reorganised for the purpose below.',
    '',
    `Purpose: ${purpose}`,
    `The page I am looking at: "${args.title}" (take the whole wiki in if that is what the purpose needs)`,
    '',
    '1. Read it first: survey_wiki, list_pages (unlinked and recent), and read_page and pages_linking where you need them.',
    "2. Propose a structure for that purpose: the pages you would make, rewrite or close (make inactive), each with why — what you read that says so — and what you have not checked.",
    "3. Change no page until I agree, Home included. Then edit only what I agreed to, one change at a time, against the revision you read (expectedRevisionId), saying in comment what moved. Move rather than delete (redirects and inactive), and do not rewrite other people's text.",
  ].join('\n')
}
