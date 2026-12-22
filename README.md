# Pull request commit audit

This GitHub App listens for `pull_request.closed` webhooks and writes records
to DynamoDB only when the pull request was merged. It uses Probot's
AWS Lambda adapter and deploys with AWS SAM.

## What is recorded

Each item uses the numeric GitHub `repository_id` as its partition key and
`pr_commit_key` (`<pr_number>#<commit_sha>`) as its string sort key. The same
SHA can be recorded in different PRs or repositories, while redelivery of
the same PR updates its existing commit records.

Each item also stores `commit_sha`, `pr_number` (number), `pr_title`, `merged_at`, `pr_html_url`,
`merge_commit_sha`, `commit_message`, `source_branch`, and `target_branch`.
It includes `organization_name` (the base repository's owner
login, including for personal repositories), `repository_name` (the base
repository's name), and `parent_commits` (an ordered list of the commit's
direct parent SHAs, empty for a root commit).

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
branches.

For reporting, query the `OrganizationRepositoryMergedAt` global secondary
index with `organization_name` as the partition key and `repository_name`,
then `merged_at`, as the multi-attribute sort key. This supports querying an
entire organization or narrowing by repository and merge time without scanning
the table. Records are sorted by repository first, not chronologically across
the entire organization.

## GitHub App setup

Create a GitHub App and install it on the repositories to audit. Enable
webhooks, set a strong webhook secret, and subscribe to **Pull request**
events. Grant repository permissions **Pull requests: Read-only** (webhooks
and commit-to-PR associations) and **Contents: Read-only** (commit and compare
APIs). Generate and download the App private key. Record the numeric App ID,
not the client ID. The webhook URL is the `WebhooksUrl` stack output below;
set it after deploying. No organization or account permissions are required.

## Deploy with AWS SAM

Prerequisites: Node.js 26 or later, npm, AWS CLI and SAM CLI, and AWS
credentials with permissions to create the stack's Lambda, HTTP API, IAM role,
DynamoDB table and CloudWatch logs.

### GitHub App credentials in AWS Secrets Manager

Create and manage a secret separately from this stack, in the same AWS account
and region as the Lambda function. Use the default Secrets Manager encryption
key (`aws/secretsmanager`) and store a plaintext JSON object with these string
fields:

```json
{
  "APP_ID": "123456",
  "WEBHOOK_SECRET": "<your webhook secret>",
  "PRIVATE_KEY": "<your base64-encoded private key>"
}
```

`APP_ID` is the numeric App ID. `PRIVATE_KEY` may be base64-encoded or a PEM
(including escaped newlines). For example, prepare the JSON in a protected
file **outside** this repository and run:

```sh
aws secretsmanager create-secret --name pr-audit/github-app \
  --secret-string file:///path/to/protected-secret.json
```

Do not commit the secret contents. The stack neither creates nor deletes this
externally managed secret. Lambda receives only `GITHUB_APP_SECRET_ARN`, not
the credential values, and its execution role can call
`secretsmanager:GetSecretValue` only for that secret. A secret encrypted with a
customer-managed KMS key also requires `kms:Decrypt` on that key in the
execution role and permission in the key policy; this is not included in the
template.

Credential resolution:

1. Use each non-empty `APP_ID`, `WEBHOOK_SECRET`, and `PRIVATE_KEY` environment
   variable when provided.
2. If any are missing and `GITHUB_APP_SECRET_ARN` is set, fetch the secret once
   and fill only the missing values.

AWS lookup failures, invalid JSON, and missing or empty required fields fail
the invocation rather than falling back silently. Secret values are not
written to `process.env`. Lambda caches the initialized app across warm
invocations; after rotating credentials, recycle the Lambda execution
environments (for example, deploy a new function version) to load the new
values.

When updating an existing deployment, replace the old `GitHubAppId` and
`GitHubSecretArn` parameter overrides in your local `samconfig.toml` with
`githubAppSecretArn`, and migrate the secret to the JSON fields above.

### Deploy

1. From the repository directory:

   ```sh
   npm ci
   sam build
   sam deploy --guided
   ```

   Supply the `githubAppSecretArn` parameter, choose a stack name and region,
   and approve IAM role creation. Do not pass secret values as SAM parameters.

2. Configure the GitHub App webhook URL from the `WebhooksUrl` stack output,
   and install the app. `AuditTableName` gives the table to query. DynamoDB
   point-in-time recovery is enabled, and the table is retained if the stack
   is deleted or replaced.

Updating a stack that used the SHA-only key creates a new, empty table and
points `AuditTableName` and the Lambda to it. The old table is retained but
its records are not migrated.

The Lambda environment uses `GITHUB_APP_SECRET_ARN` and `TABLE_NAME`. AWS
supplies region and execution credentials. The Lambda role is restricted to
`dynamodb:PutItem` on this table and `secretsmanager:GetSecretValue` on the
GitHub App secret.

## Operations and testing

Install the locked dependencies with `npm ci`, then run `npm test` for focused
tests. Use `sam validate` / `sam build` to validate the deployment. Webhook
processing is synchronous and subject to GitHub's
delivery deadline, API Gateway's integration timeout and the Lambda timeout;
large PRs, GitHub rate limits, or DynamoDB failures can cause a failed or
partial delivery. Monitor GitHub App webhook deliveries and Lambda logs and
redeliver failures after resolving the cause; GitHub does not automatically
redeliver failed webhooks. Redelivery can finish partial writes without
duplicating existing records for that PR. The service does not backfill PRs
merged before installation.