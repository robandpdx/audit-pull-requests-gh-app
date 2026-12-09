# Pull request commit audit

This GitHub App listens for `pull_request.closed` webhooks and writes records
to DynamoDB only when the pull request was merged. It uses Probot's
AWS Lambda adapter and deploys with AWS SAM.

## What is recorded

Each item has the string partition key `commit_sha` and the attributes
`pr_number` (number), `pr_title`, `merged_at`, `pr_html_url`,
`merge_commit_sha`, `commit_message`, `source_branch`, and `target_branch`.
For a merge commit, the app records the merge commit and the commits introduced
by its second parent relative to its first parent. For a squash merge, it
records the squash commit, not the original source commits. For a rebase merge,
it walks the new first-parent history while GitHub associates each commit with
the merged PR. `merge_commit_sha` is GitHub's post-merge SHA: for a rebase it
is the last rebased commit, not a separate merge commit.

GitHub's commit-to-PR associations determine where a linear merge stops; if
GitHub does not return an association for a rebased commit, earlier commits
cannot be discovered by this method. Verify associations and webhook delivery
results for your repositories, especially when using non-default target
branches. A single SHA can occur in more than one PR or repository: because the
table is keyed only by SHA, the most recent write replaces the previous record.
Repeated deliveries of the same PR are otherwise idempotent.

## GitHub App setup

Create a GitHub App and install it on the repositories to audit. Enable
webhooks, set a strong webhook secret, and subscribe to **Pull request**
events. Grant repository permissions **Pull requests: Read-only** (webhooks
and commit-to-PR associations) and **Contents: Read-only** (commit and compare
APIs). Generate and download the App private key. Record the numeric App ID,
not the client ID. The webhook URL is the `WebhooksUrl` stack output below;
set it after deploying. No organization or account permissions are required.

## Deploy with AWS SAM

Prerequisites: Node.js 22 or later, npm, AWS CLI and SAM CLI, AWS credentials
with permissions to create the stack's Lambda, HTTP API, IAM role, DynamoDB
table and CloudWatch logs, and permission to read the Secrets Manager secret
when deploying.

1. In AWS Secrets Manager, create a secret in the deployment account and
   region containing a JSON object with string fields `private_key` (the
   complete PEM, including newlines) and `webhook_secret` (the same value
   configured in GitHub). For example, prepare the JSON in a protected file
   **outside** this repository and run:

   ```sh
   aws secretsmanager create-secret --name pr-audit/github-app \
     --secret-string file:///path/to/protected-secret.json
   ```

   Record the secret ARN. Do not commit the key, secret, or secret file.

2. From the repository directory:

   ```sh
   npm ci
   sam build
   sam deploy --guided
   ```

   Supply the `GitHubAppId` and `GitHubSecretArn` parameters, choose a stack
   name and region, and approve IAM role creation. The ARN is a reference;
   do not pass secret values as SAM parameters. CloudFormation resolves the
   secret into the Lambda environment at deployment time. Restrict access to
   the function configuration and secret. After rotating a secret, update the
   Lambda resource through a stack deployment so CloudFormation resolves the
   new value.

3. Configure the GitHub App webhook URL from the `WebhooksUrl` stack output,
   and install the app. `AuditTableName` gives the table to query. DynamoDB
   point-in-time recovery is enabled, and the table is retained if the stack
   is deleted or replaced.

The Lambda environment uses `APP_ID`, `PRIVATE_KEY`, `WEBHOOK_SECRET`, and
`TABLE_NAME`; the SAM template sets them from the parameters, secret and
table. AWS supplies region and execution credentials. The Lambda role is
restricted to `dynamodb:PutItem` on this table.

## Operations and testing

Run `npm test` for focused tests and `sam validate` / `sam build` to validate
the deployment. Webhook processing is synchronous and subject to GitHub's
delivery deadline, API Gateway's integration timeout and the Lambda timeout;
large PRs, GitHub rate limits, or DynamoDB failures can cause a failed or
partial delivery. Monitor GitHub App webhook deliveries and Lambda logs and
redeliver failures after resolving the cause; GitHub does not automatically
redeliver failed webhooks. Writes overwrite by SHA, so redelivery can finish
partial writes. The service does not backfill PRs merged before installation.