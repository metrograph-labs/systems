# The rights of the token that opens the pull request of a refresh

The patch `refresh-token-rights.workflow.patch` changes the job `export` of `cells.yml` and of `kind.yml`. A session cannot change a workflow file, thus a person applies it:

```sh
git apply notes/refresh-token-rights.workflow.patch
```

**The reason.** The step that makes the token of the version App names no right. The token then has each right of the App. The script `packages/site/scripts/open-refresh.ts` needs two:

- `contents: write`, for the push of the branch `refresh/<selection>-<run>`.
- `pull-requests: write`, for the draft pull request.

The branch starts at the newest main, thus the push changes no workflow file. The script does not need the right for workflows.

**What the patch does not change.** The step that starts the script is on main already, and its action keeps its pin: `actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc` (v3.4.0). The jobs open a draft pull request without this patch too. After the patch is on main, delete these two files.
