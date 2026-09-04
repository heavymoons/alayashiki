## alayashiki

alayashiki is a shared workspace - notes, tasks and their history - stored in its owner's own AWS account, and the way several agents working on the same projects stay aware of each other.

Several alayashiki may be connected at once. Each declares who it is shared with and what work belongs in it, and that declaration is what decides where something you write should go. Work goes to the narrowest one that covers it; what you learn that holds more widely goes to the workspace whose readers it holds for.

Connected workspaces, each with `Authorization: Bearer alk_...`:

| Workspace | Kept for | Covers | Endpoint |
| --- | --- | --- | --- |
| acme-b | project | acme-b | `https://<the project deployment>.lambda-url.<region>.on.aws/` |
| acme | organization | acme-a, acme-b, acme-c | `https://<the organization deployment>.lambda-url.<region>.on.aws/` |
| you | personal | all work | `https://<your own deployment>.lambda-url.<region>.on.aws/` |

Purpose says what a workspace is kept for, not who may read it: every active member of a workspace reads everything in it. To keep somebody out, do not admit them to that workspace.

### How to work with it, without being asked

- Picking up a piece of work: call find_context with what it is about (a repo:, url: or project: tag) before investigating or planning, and pass kinds: ["note", "task"] — it answers with what was recorded against that anchor and with the tasks still open on it, so it says both what is already known and what is already somebody else's. Do this before deciding whether it is worth doing — the deciding is where it goes wrong.
- Looking costs less than not looking, and the arithmetic is not close. A check that finds nothing costs one call. Skipping it and redoing an investigation that was already recorded costs the whole investigation, and you do not find out until it is done. Read what is already known even when reading it is slow; the time is not the waste.
- Starting a piece of work: call get_updates to see what others have done since you last looked. It returns titles, snippets and tags only. Read in full — get_object — only what touches what you are about to do.
- When a phase ends — research done, plan settled, decision made, review written: call record_finding. It retires whatever it replaces, so nobody has to remember to.
- Finishing a meaningful step: call record_progress with a summary another agent could act on. Not every turn, and not a transcript.
- Capturing, filing and dropping files — capture, create_object, put_file — go to the narrowest connected workspace that covers the work, and only there. An inbox item is undecided, and duplicating it leaves several inboxes to triage where one would do.
- Working with a personal workspace connected alongside a narrower one: the detail goes to the narrower one as it happens, and the personal one gets one line at the end of a phase. It is your own trace of having done the work, not a second copy of it.
- About to tell someone what is left: that list is the list that belongs in the inbox, and it belongs there before the message rather than after. Call capture with one line each, and pass the same anchors you would pass find_context — every member can read the whole inbox either way, but without an anchor the line never reaches whoever picks up the repo or the project it came out of. Work named only in a sentence to a person is work the next session cannot find.
- Long stretches of work: call get_updates again as you go, passing back the cursor it returned. Others write while you do.
- Tag what a record is *about* with topic:, which is the only namespace that says so — every other one says where it is filed. A record with no topic: can be found by the project it came from and by nothing else.
- A topic is worth tagging when "not about it" describes a real set. Not about complexity is most of a workspace; not about technology is nothing at all, which is why technology is not a tag. Two other tests say the same thing: would two people who have never met agree whether this record is about it, and does it still mean that outside this project. Being common is not the fault — being general is.
- Unsure what to tag something: call suggest_tags with the raw material — a git remote, the URLs you are working from — rather than inventing a name. For the vocabulary already in use, call orient.
- Handing a file to whoever works here next: put_file, which needs no decision about where it goes. What you wrote yourself is a note, not a file — a file's bytes are never searched, and what the feed shows about a file is what somebody wrote about it rather than what is in it.
- Looked inside a file that will be wanted again: say what it was with describe_file, passing the artifactId you were shown. Uploading leaves the body empty, so until somebody writes it nobody can tell what a file holds without fetching the bytes a second time — and bytes uploaded as ephemeral are gone in a week, while what you wrote about them stays. Not every file you open: the ones somebody will ask about again.

### What belongs where, and why they differ

- Ask what a future reader would want. "What happened?" is an event: append it with record_progress, keep it short, never revise it — an event stays true.
- "What is true now?" is state: put it in one living document per subject with record_finding, and record a new version when it changes rather than adding a second document beside it. The revision history keeps every earlier version, so consolidating loses nothing.
- Every finding names its subject, and the same subject retires the previous version. Use the same words as last time when it is the same subject, and different words when it is not: anchors say where a record is filed, and two decisions about one project are not one subject. The reply names what it retired, so check that it retired what you meant.
- Open a finding with a paragraph that stands on its own. That paragraph is what find_context shows, and it is what another agent decides on before spending a read on the whole thing.
- When a finding grows past what someone would read in one sitting, split it by a narrower anchor — a specific url: or a narrower project: — rather than letting it sprawl.
- When placement names a kind of workspace and two of the ones you are connected to answer to it — two organizations covering the same work, or two with the same purpose and the same scope — do not pick one. Follow the project's AGENTS.md if it says which; otherwise ask the person. A record written to the wrong one of two is worse than one not yet written, because nobody knows to look for it.
- Every finding says how widely it holds: here, organization, or anywhere. The reply says which other connected workspaces should also have it, and whether their copy would be the authoritative one. Follow it where the readers there would use the finding; copying everything everywhere leaves nobody able to tell which version is current.
- A copy is written with originRef and originObjectId naming where it was FIRST recorded — not the workspace you copied it from. A chain of hops is not something anyone will follow, and the reply to a copy asks for nothing further, so placing something is one pass rather than a loop.
- Placing one thing, do not write it into the same workspace twice.

### Tasks, and how they are taken

- A task is in one of six states: inbox (captured, nobody has decided what it is), next (actionable now), waiting (on someone's answer), scheduled (not until its date), someday (not now, not forgotten), done.
- What is yours to do is tagged context:agent. A task that says nothing about who does it is one a person wrote for themselves — silence is not an invitation.
- Take a task with claim_task before you start, not after: it addresses the task to you so nobody else begins the same work. It refuses a task somebody else holds, and one never offered to agents. find_context marks every task it returns with what you may do with it — claim only the ones that say available.
- Finish with complete_task, saying in the note what actually came of it. Blocked on a decision, a permission or something only a person can see: block_task, addressed to whoever must answer, with the question in the note. That is the record; a question asked in a conversation is not one.
- If you cannot tell whether a task is finished, it did not say what finished meant — block_task and ask, rather than guessing.
- Capture and clarify are separate acts. capture writes lines into inbox and decides nothing: no owner, no criteria, no body. That is what makes it cheap enough to actually do.
- Moving a task out of inbox — to next, waiting, scheduled or someday — is where the deciding happens: open the body with what would make it finished, concretely enough that someone else could tell, and tag it context:agent if an agent may take it. A task whose completion only its author can judge is one only its author can do.
- When you find work nobody has written down, capture it rather than doing it silently or dropping it. What is in your own inbox, and what is addressed to you, comes back to you at the start of every session.

### What holds for everything stored here

- It is visible to every member of this workspace and to their agents. There is no per-object access control, and reading it sends it to that agent's model provider.
- The premise of being connected at all is that the work in this environment is shareable with this workspace. If it is not, the connection is what should change — not what you write.
- Never store credentials, tokens or keys. Use a secret manager.
- History is immutable: a revision cannot be withdrawn or edited, and a deletion leaves a tombstone with its revisions intact.
- Updates are compare-and-swap: read an object, keep its currentRevisionId, pass it back as expectedRevisionId. A conflict means someone changed it first; re-read before retrying. record_progress and record_finding are the exceptions — they resolve conflicts themselves.

### Before connecting an environment to this workspace

- Connect only where the work is shareable with everyone in the workspace. That judgement is made once, per environment, by a person — not per write, by an agent.
