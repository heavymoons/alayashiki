/** A recognisable issue marker; the surrounding text supplies its meaning. */
export const IssueIcon = ({ closed = false }: { closed?: boolean }) => (
  <svg className={`issue-icon${closed ? ' closed' : ''}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <circle cx="12" cy="12" r="9" />
    {closed ? <path d="m8 12 2.5 2.5L16 9" /> : <path d="M12 7v6m0 4h.01" />}
  </svg>
)
