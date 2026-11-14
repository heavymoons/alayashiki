/**
 * The tools the object model offered, and what does their work now (#66).
 *
 * #123 replaced them with the page tools, and nothing else about a connection
 * says so. A hook installed before then, or an instruction file that still
 * names them, calls one and is told only that the tool is unknown — which
 * neither the agent nor the person reading the hook's line can act on. Real
 * use hit exactly that: every session started with "unknown tool
 * find_context", from a hook copy older than the one in this repository.
 *
 * So a call to one of these names is still refused, as any unknown tool is,
 * but the refusal says what to use instead and where the stale name came from.
 * The replacements are names in `tools.ts`; `retired.test.ts` holds them to
 * that, and holds this list apart from the tools offered now.
 */
export const RETIRED_TOOLS: Readonly<Record<string, string>> = {
  orient: 'pages_linking, with the keyword of the work, and list_pages open_issues',
  find_context: 'pages_linking, with the keyword of the work (repo:github.com/<owner>/<name> for a repository)',
  get_object: 'read_page',
  list_objects: 'list_pages',
  search_titles: 'list_pages, with prefix or contains',
  list_revisions: 'page_history',
  create_object: 'write_page',
  update_object: 'write_page',
  record_finding: 'write_page, rewriting the document on the subject',
  record_progress: 'comment_on_page',
  capture: 'write_page, as an issue',
  delete_object: 'delete_page',
  list_tasks: 'list_pages open_issues',
  claim_task: 'write_page, putting your name in the issue body',
  clarify_task: 'write_page or comment_on_page on the issue',
  block_task: 'comment_on_page on the issue',
  complete_task: 'set_page_status inactive, or comment_on_page with status inactive',
  retag: 'write_page, with [[keyword]] links in the body',
  suggest_tags: 'list_keywords',
  review_vocabulary: 'list_keywords',
  list_directory: 'list_pages',
  create_node: 'write_page',
  rename_node: 'write_page, with a new title',
  move_node: 'write_page',
  delete_node: 'delete_page',
  put_file: 'upload_file',
  initiate_upload: 'upload_file',
  complete_upload: 'upload_file',
  describe_file: 'upload_file',
  get_download_url: 'file_url',
  view_file: 'file_url',
}

/**
 * What `tools/call` says for a name it does not offer.
 *
 * A retired name gets its replacement and the fix for whatever still names it;
 * any other name gets the plain refusal it always did.
 */
export const unknownToolMessage = (name: string | undefined): string => {
  const instead = name === undefined ? undefined : RETIRED_TOOLS[name]
  if (instead === undefined) return `unknown tool ${name}`
  return (
    `unknown tool ${name}: it was retired when the page tools replaced the object model; use ${instead}. ` +
    'An instruction or hook that names it is out of date: reinstall the hook (pnpm hook:install) and ' +
    'take the alayashiki block from docs/agents-block.md.'
  )
}
