import type { Locale } from '@/../amplify/shared/decisions'

/** Which alayashiki this is, as the screen read it: the ref every connection's instructions also show. */
export type RequestWorkspace = { ref: string; label?: string | null } | null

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
 * says it again where the person starts. The review note on the guide to the
 * contents (#187) — what `survey_wiki`'s `lastReview` reads, and what quiets
 * the connection's offer — is proposed with the rest of the structure and
 * written only if the person agrees to it too (#192 review): a comment is a
 * write like any other, and nothing is written beyond what was agreed.
 *
 * **And which wiki** (#186 review). An agent can be connected to several
 * alayashiki at once, and every one of them has a page titled Home: a title
 * says nothing about which. The request names the workspace by its ref — the
 * `Ref:` line at the top of each connection's instructions, the one thing a
 * second connection cannot make ambiguous — and tells the agent to use only
 * the connection that shows it, and to stop and ask when none does, or more
 * than one, or when the screen could not read the ref at all.
 */
export const reorganisationRequest = (args: {
  locale: Locale
  title: string
  purpose: string
  workspace: RequestWorkspace
}): string => {
  const purpose = args.purpose.trim()
  const { workspace } = args
  if (args.locale === 'ja') {
    const which = workspace
      ? [
          `対象の Wiki: Ref ${workspace.ref}${workspace.label ? `（Label: ${workspace.label}）` : ''}`,
          '0. 接続している alayashiki のうち、instructions の Ref がこの値と一致するものだけを使ってください。一致するものが無い、または複数あるときは、何も読み書きせずに、どの接続を使うか私に確認してください。ページのタイトル（Home など）では、どの Wiki かを判断しないでください。',
        ]
      : [
          '対象の Wiki: 画面から識別子を読めませんでした。',
          '0. 何かを読み書きする前に、接続している alayashiki の Ref と Label を挙げ、どれを使うか私に確認してください。ページのタイトル（Home など）では、どの Wiki かを判断しないでください。',
        ]
    return [
      `alayashiki の Wiki を、次の用途に向けて整理したいです。`,
      '',
      `用途: ${purpose}`,
      which[0],
      `いま見ているページ: 「${args.title}」（必要なら、その Wiki 全体を対象にしてください）`,
      '',
      which[1],
      '1. まず現状を読んでください: survey_wiki、list_pages（unlinked と recent）、必要なら read_page と pages_linking。',
      '2. 用途に沿った構造案を示してください: 作る・書き換える・閉じる（inactive にする）ページの一覧と、それぞれの理由（読んだ結果のどこから言えるか）、確かめていないこと。あわせて、見直しの記録として残すコメントの案も示してください: どのページ（目次のガイド「目次の育て方」または「Growing the contents」）に、どんな内容（何を動かすかと、整理の前後の survey_wiki の数）を書くか。ガイドが見当たらなければ、そう書いてください。',
      '3. 私が了承するまで、どのページも書き換えないでください（Home を含みます）。了承した範囲だけを、読んだ版に対して（expectedRevisionId）1つずつ編集し、何を動かしたかを comment に残してください。消さずに動かし（リダイレクトと inactive）、ほかの人の文章は書き換えないでください。',
      '4. 見直しの記録のコメントは、私がその案も了承したときだけ、了承した編集が終わってから、ガイドに単独のコメントとして残してください。これが次に読むときの比べる基準になります。了承していない場合や、ガイドが無い場合は、どこにも書かずに、残すはずだった内容を私に伝えてください。',
    ].join('\n')
  }
  const which = workspace
    ? [
        `The wiki: Ref ${workspace.ref}${workspace.label ? ` (Label: ${workspace.label})` : ''}`,
        '0. Of the alayashiki you are connected to, use only the one whose instructions show this Ref. If none does, or more than one, read and write nothing and ask me which connection to use. Do not tell the wikis apart by a page title such as Home.',
      ]
    : [
        'The wiki: the screen could not read which one this is.',
        '0. Before reading or writing anything, list the Ref and Label of each alayashiki you are connected to and ask me which to use. Do not tell the wikis apart by a page title such as Home.',
      ]
  return [
    'I want this alayashiki wiki reorganised for the purpose below.',
    '',
    `Purpose: ${purpose}`,
    which[0],
    `The page I am looking at: "${args.title}" (take that whole wiki in if that is what the purpose needs)`,
    '',
    which[1],
    '1. Read it first: survey_wiki, list_pages (unlinked and recent), and read_page and pages_linking where you need them.',
    "2. Propose a structure for that purpose: the pages you would make, rewrite or close (make inactive), each with why — what you read that says so — and what you have not checked. Propose the review note too: which page it would go on (the guide to the contents, Growing the contents or 目次の育て方) and what it would say — what moves, and survey_wiki's numbers before and after. If you find no guide, say so.",
    "3. Change no page until I agree, Home included. Then edit only what I agreed to, one change at a time, against the revision you read (expectedRevisionId), saying in comment what moved. Move rather than delete (redirects and inactive), and do not rewrite other people's text.",
    "4. Leave the review note only if I agreed to it as well: once the agreed edits are done, as a comment of its own on the guide. That is what the next look compares against. If I did not agree to it, or there is no guide, write it nowhere and tell me what it would have said.",
  ].join('\n')
}
