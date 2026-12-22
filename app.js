import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";

const dynamodb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export async function landedCommits(octokit, owner, repo, pull) {
  const params = { owner, repo };
  const { data: merge } = await octokit.rest.repos.getCommit({
    ...params,
    ref: pull.merge_commit_sha,
  });

  if (merge.parents.length > 1) {
    const commits = await octokit.paginate(
      octokit.rest.repos.compareCommitsWithBasehead,
      {
        ...params,
        basehead: `${merge.parents[0].sha}...${merge.parents[1].sha}`,
        per_page: 100,
      },
      (response) => response.data.commits,
    );
    return [...commits, merge];
  }

  const commits = [merge];
  let current = merge;
  while (current.parents.length === 1) {
    const parentSha = current.parents[0].sha;
    const pulls = await octokit.paginate(
      octokit.rest.repos.listPullRequestsAssociatedWithCommit,
      { ...params, commit_sha: parentSha, per_page: 100 },
    );
    if (!pulls.some((associated) => associated.number === pull.number)) break;
    const { data: parent } = await octokit.rest.repos.getCommit({
      ...params,
      ref: parentSha,
    });
    commits.push(parent);
    current = parent;
  }
  return commits;
}

export function createApp({ client = dynamodb, tableName = process.env.TABLE_NAME } = {}) {
  return (app) => {
    app.on("pull_request.closed", async (context) => {
      const pull = context.payload.pull_request;
      if (!pull.merged) return;
      if (!pull.merge_commit_sha || !pull.merged_at || !tableName) {
        throw new Error("Merged pull request or table configuration is incomplete");
      }

      const repositoryId = context.payload.repository?.id;
      if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
        throw new Error("Merged pull request is missing a valid repository ID");
      }

      const { owner, repo } = context.repo();
      const commits = await landedCommits(context.octokit, owner, repo, pull);
      for (const commit of commits) {
        await client.send(new PutCommand({
          TableName: tableName,
          Item: {
            repository_id: repositoryId,
            pr_commit_key: `${pull.number}#${commit.sha}`,
            commit_sha: commit.sha,
            organization_name: owner,
            repository_name: repo,
            parent_commits: commit.parents.map(({ sha }) => sha),
            pr_number: pull.number,
            pr_title: pull.title,
            merged_at: pull.merged_at,
            pr_html_url: pull.html_url,
            merge_commit_sha: pull.merge_commit_sha,
            commit_message: commit.commit.message,
            source_branch: pull.head.ref,
            target_branch: pull.base.ref,
          },
        }));
      }
    });
  };
}

export default createApp();
