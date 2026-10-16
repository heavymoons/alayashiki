## alayashiki

alayashiki is a shared workspace - notes, tasks and their history - stored in its owner's own AWS account, and the way several agents working on the same projects stay aware of each other.

Several alayashiki may be connected at once. Each declares who it is shared with and what work belongs in it, and that declaration is what decides where something you write should go.

Connected workspaces, each with `Authorization: Bearer alk_...`:

| Workspace | Kept for | Covers | Endpoint |
| --- | --- | --- | --- |
| acme-b | project | acme-b | `https://<the project deployment>.lambda-url.<region>.on.aws/` |
| acme | organization | acme-a, acme-b, acme-c | `https://<the organization deployment>.lambda-url.<region>.on.aws/` |
| you | personal | all work | `https://<your own deployment>.lambda-url.<region>.on.aws/` |

Purpose says what a workspace is kept for, not who may read it: every active member of a workspace reads everything in it. To keep somebody out, do not admit them to that workspace.

### How to work with it, without being asked

- Before investigating or planning, call find_context with what the work is about — a repo:, url: or project: tag. A call that finds nothing costs one call; repeating an investigation somebody already recorded costs the investigation, and you find that out afterwards.
- Tag what a record is *about* with topic:, the only namespace that says so — every other one says where it is filed. A topic is worth tagging when "not about it" describes a real set: not about technology is nothing at all.
- Take tags from the vocabulary orient reports rather than minting a second name for something already named.
- Looked inside a file somebody will ask about again: say what it was, with describe_file. Nothing else writes that down, so until you do the next reader has to fetch the bytes to find out what they are.
- Files are answered only when asked for: find_context with kinds: ["file"] and an anchor shows what was put there, and what it is.
- record_finding, record_progress, capture, create_object, update_object, the four task moves and find_context answer with a lately block: what anyone here touched most recently, each with the objectId that reads it, and the tags in use. Read it when it arrives — nothing sends it twice. A true cutShort means short for a reason other than a quiet workspace.

### What belongs where, and why they differ

- "What happened?" is an event: record_progress, kept short and never revised. "What is true now?" is state: record_finding, one living document per subject, a new version when it changes rather than a second document beside it.
- Everything you write goes to the narrowest connected workspace that covers the work, and only there. What you learn that holds more widely goes to one whose readers it holds for, generalised rather than summarised — most work produces none, and that is the ordinary case.
- A personal workspace connected beside a narrower one gets one line at the end of a phase: your own trace of having done the work, not a second copy of it.
- When two connected workspaces both answer to where something belongs, do not pick one: follow the project's AGENTS.md if it says which, otherwise ask the person. A record in the wrong one of two is worse than one not yet written, because nobody knows to look for it.
- Placing one thing, do not write it into the same workspace twice.

### Tasks, and how they are taken

- A task is in one of six states: inbox (captured, undecided), next (actionable now), waiting (on someone's answer), scheduled (not until its date), someday (not now, not forgotten), done.
- Deciding what a task is belongs to the moment it is written: capture takes decided lines — what would finish one, concretely enough that someone else could tell, and forAgent when an agent may take it — and those land in next. clarify_task is that decision made later. Until one of them, claim_task refuses it.
- Finishing one is part of the report: record_progress and record_finding name what is still open under the same anchors, and completes closes what that write finished.
- Where whoever starts that work will certainly read it — the finding on the same subject — write it there. A task is for what has no such place.
- Work nobody has written down: capture it rather than doing it silently or dropping it. Every member reads the whole inbox; what an anchor adds is the route back to the repo or project it came out of.
- Nothing stays in the inbox for ever: a task nothing has written to for thirty days is moved to someday, which list_tasks finds and clarify_task brings back into play.
- A waiting task says what it waits for: block_task takes until for the event — a sentence or a URL — and waitingOn for the person who can answer. An event in waitingOn invents a member and hands them the task.

### What holds for everything stored here

- It is visible to every member of this workspace and to their agents. There is no per-object access control, and reading it sends it to that agent's model provider.
- The premise of being connected at all is that the work in this environment is shareable with this workspace. If it is not, the connection is what should change — not what you write.
- Never store credentials, tokens or keys. Use a secret manager.
- History is immutable: a revision cannot be withdrawn or edited, and a deletion leaves a tombstone with its revisions intact.
- Updates are compare-and-swap: read an object, keep its currentRevisionId, pass it back as expectedRevisionId. A conflict means someone changed it first; re-read before retrying. record_progress and record_finding are the exceptions — they resolve conflicts themselves.

### Before connecting an environment to this workspace

- Connect only where the work is shareable with everyone in the workspace. That judgement is made once, per environment, by a person — not per write, by an agent.
