How to work with GitLab from a ticket of a configured project.

You have one GitLab tool for any project command, `gitlab_cli`, and tickets that started on a pipeline failure also have `gitlab_job_trace`, `gitlab_verify` and `gitlab_deliver`. You never hold a GitLab credential: the host picks this ticket's project, host and token for you, so do not look for a token, run `glab` in the shell, or call the GitLab API yourself.

`gitlab_cli` takes glab's own arguments as a list, for example:

- find a failure's cause: ["ci","status"], ["ci","list"], ["ci","trace","<job id>"], ["ci","view","<pipeline id>"]
- find an earlier Issue about it: ["issue","list","--search","Pipeline #88"] (add "--all" to include closed ones)
- open one: ["issue","create","-t","<title>","-d","<body>","-l","ci-failure,compile","--no-editor","-y"]
- add to one: ["issue","note","<iid>","-m","<text>"]
- read a change: ["mr","view","<iid>"], ["mr","diff","<iid>"], ["mr","note","<iid>","-m","<text>"]
- see or add a label: ["label","list"], ["label","create","-n","<name>","-c","#428BCA"]

Every command acts on this ticket's project; naming another repository, group, host or token is refused. Merging, approving, running or deleting anything, and `api`, `auth`, `config`, `repo` and `variable`, are refused too. The result holds glab's exit code and its output: a non-zero exit with "403" means the project's token may not do that, so report blocked and say what you tried; "no token" means ask the operator for a project access token for this project, never work around it.

Write what people read (an Issue title and body, a note) in the language of the team, which is Chinese unless the request is in another, and keep it short: what failed, the evidence, the likely kind of cause, and what a person should do next. Put the pipeline URL and job IDs in an Issue so it can be found again. Search before you create, and add a note to an Issue that already covers the failure instead of opening a second one.

A pipeline's failed jobs and their trace tails come with the request. `ci trace` returns more; a trace can be very long, so read the end first.
