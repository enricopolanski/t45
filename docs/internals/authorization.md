# Authorization

## Whom a call acts for

A person's call acts for that person. A call made with an agent run's token acts for the run's whole chain: each person and agent in it must be allowed what the call does, so the run sees a step only when every one of them sees it, and reads or changes a collection's records only when every one of them may. A project in the chain acts for its own project alone, and a workflow has no access of its own.

An automation that its schedule or webhook runs acts as itself, for no person: it stands first in its run's chain, with its own role and its own place on collections' lists, and its agents' limits apply as in any chain. Admins set both, so it keeps running when the admin who set it up leaves. Under a person, a step or another run an automation adds no access and takes none: that run reaches what those above it do. A check about someone other than the caller, such as whether an agent may work on a step, reads that one's own access.

The caller is the request's `CurrentActor`, which only the RPC middleware sets. A command sent to a ticket applies in the caller's fiber, so its turn sees the caller; a dispatcher's turn has none, and no caller's command waits in a mailbox for one.

Each command a run's token reaches that changes something leaves a command_log entry, committed with the change; an upload leaves none, since its file records the run. When the caller holding the token is the entry's actor, the entry also names the run's agent, its execution, the chain it acts for and, when a person's conversation is at the root of its tree, that conversation. An entry about someone else, such as the assignee of a run that entering a step starts, names only them.

The run's grant scope bounds the project work its calls touch: only the project it names, so none without one; only the ticket it names; and with a step, that step and the steps in it, and the done steps the project's history access lets its workflow step consult, though the ticket's views still show the workflow step it sits in. Anything else is not found and lists leave it out; a run held to a ticket or a step starts no other ticket. The scope bounds targets, not access: a conversation held on a done step still reads it through the project's history access from the step its people are on.

The settings' operations, on the organization's agents, automations, workflows and benchmarks, take a run's call only while every person in its chain is an organization admin, and so is an automation that runs by itself. These belong to the organization rather than a project, so the run's scope doesn't limit which of them it reaches. Being an organization admin shows no ticket's work, though: a ticket's step these operations show, such as an automation's runs on steps in the automations list, which leaves out the runs on steps the caller doesn't reach, or the step a benchmark case is captured from, follows the caller's access and the run's scope like any other.

A run never saves an access token or an API key, whoever its chain holds: a token signs in as whoever it names and a key pays for every run, so one a run saved would act beyond it, for anyone and after it ends.

## Uploads

An upload made with a run's token records the run, and only that run claims it or puts it in a benchmark case: two runs of one agent act for different people and never take each other's files. A person's upload records none, and only that person uses it. A claim takes only an upload nothing holds yet, so a file has one holder, and letting it go never takes it from another.

## Disclosure

A held stream ends when its session is revoked, as deactivating or demoting someone does. It also checks again what it shows when access in its project changes: a step's page reads itself again, a chat's stream checks that the viewer still reads the chat and ends when not, and the chat list is sent again without the conversations its owner no longer reads. The list watches each project holding one of its owner's conversations from the first list that holds it, and each watch starts by sending the list again, so no change before it is missed. An execution's stream checks its viewer again before each update it sends.

A conversation held in a project shows that project's work, so it reads to its owner only while they are a member of one of its steps, and one held on a ticket step only while they work on or consult it: as a member of the workflow step it sits in, or, once that is done, of one the project's history access lets consult it. Unlike a run on a step, it stays readable once the ticket moves on: its owner may still send to it. Whatever its owner does with it and with what it started, through its chat or the runtime's programs alike, from posting, watching or stopping to downloading its files, follows reading it. A deleted conversation reads to no one, so the runs its agent started, kept as trees of their own, no longer reach its owner; an admin still sees them. Their agents' runs in other conversations reach none of it, whatever they read: a run waits on an execution by its id only within its own tree, as two conversations of one person with one agent act for the same chain. An organization admin still sees and controls any execution, as they oversee them all.

## Organization admins

Only people keep an organization administrable: an admin agent acts for the people who run it and can't sign in, so the last active admin person can't step down or leave while only agents would remain.

## Record links

A link to a record, from another record or from a step's field, is checked inside the transaction that saves it (a step's, its ticket's turn), the linked record locked `FOR KEY SHARE` as a foreign key would lock it; deleting a record locks it `FOR UPDATE` before counting what links it. Each statement reads what was committed when it began, so whichever transaction comes second sees the first: a delete refuses a link saved before it, and a save finds a record deleted before it gone.
