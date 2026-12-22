import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { ProbotOctokit } from "probot";
import { createApp, landedCommits } from "../app.js";

const commit = (sha, parents, message = sha) => ({
  sha,
  parents: parents.map((parent) => ({ sha: parent })),
  commit: { message },
});

function setup({ merge, compared = [], parents = {}, associations = {}, merged = true }) {
  const writes = [];
  const calls = [];
  const compare = () => {};
  const associated = () => {};
  const octokit = {
    rest: {
      repos: {
        compareCommitsWithBasehead: compare,
        listPullRequestsAssociatedWithCommit: associated,
        async getCommit({ ref }) {
          calls.push(ref);
          const result = ref === merge.sha ? merge : parents[ref];
          assert.ok(result, `Unexpected commit ${ref}`);
          return { data: result };
        },
      },
    },
    async paginate(method, params, map) {
      if (method === compare) {
        calls.push(params.basehead);
        return map({ data: { commits: compared } });
      }
      assert.equal(method, associated);
      calls.push(`pulls:${params.commit_sha}`);
      return associations[params.commit_sha] ?? [];
    },
  };
  let handler;
  createApp({
    client: { async send(command) { writes.push(command.input); } },
    tableName: "audit",
  })({ on(event, fn) { assert.equal(event, "pull_request.closed"); handler = fn; } });
  const pull = {
    number: 42, title: "Test PR", merged, merged_at: "2026-01-01T00:00:00Z",
    html_url: "https://github.com/example/repo/pull/42", merge_commit_sha: merge.sha,
    head: { ref: "feature" }, base: { ref: "main" },
  };
  const payload = { pull_request: pull, repository: { id: 123 } };
  return {
    writes, calls, payload,
    run: () => handler({ payload, octokit, repo: () => ({ owner: "example", repo: "repo" }) }),
  };
}

test("ignores pull requests closed without merging", async () => {
  const fixture = setup({ merge: commit("merge", ["base"]), merged: false });
  await fixture.run();
  assert.deepEqual(fixture.calls, []);
  assert.deepEqual(fixture.writes, []);
});

test("records only commits introduced by a merge and the merge commit", async () => {
  const fixture = setup({
    merge: commit("merge", ["base", "head"], "Merge feature"),
    compared: [commit("one", ["base"], "First"), commit("head", ["one"], "Second")],
  });
  await fixture.run();
  assert.deepEqual(fixture.calls, ["merge", "base...head"]);
  assert.deepEqual(fixture.writes.map(({ Item }) => Item.commit_sha), ["one", "head", "merge"]);
  assert.deepEqual(fixture.writes[0], {
    TableName: "audit",
    Item: {
      repository_id: 123, pr_commit_key: "42#one",
      commit_sha: "one", organization_name: "example", repository_name: "repo",
      parent_commits: ["base"], pr_number: 42, pr_title: "Test PR",
      merged_at: "2026-01-01T00:00:00Z",
      pr_html_url: "https://github.com/example/repo/pull/42",
      merge_commit_sha: "merge", commit_message: "First",
      source_branch: "feature", target_branch: "main",
    },
  });
  assert.deepEqual(fixture.writes.map(({ Item }) => Item.parent_commits), [
    ["base"], ["one"], ["base", "head"],
  ]);
});

test("keeps the same SHA distinct across PRs and repositories but stable on redelivery", async () => {
  const fixture = setup({ merge: commit("shared", []) });
  await fixture.run();
  await fixture.run();
  fixture.payload.pull_request.number = 43;
  await fixture.run();
  fixture.payload.pull_request.number = 42;
  fixture.payload.repository.id = 456;
  await fixture.run();
  assert.deepEqual(fixture.writes.map(({ Item }) => [Item.repository_id, Item.pr_commit_key]), [
    [123, "42#shared"], [123, "42#shared"], [123, "43#shared"], [456, "42#shared"],
  ]);
});

test("rejects merged deliveries without a repository ID before looking up commits", async () => {
  const fixture = setup({ merge: commit("merge", []) });
  delete fixture.payload.repository;
  await assert.rejects(fixture.run(), /valid repository ID/);
  assert.deepEqual(fixture.calls, []);
  assert.deepEqual(fixture.writes, []);
});

test("records an empty parent list for a root commit", async () => {
  const fixture = setup({ merge: commit("root", []) });
  await fixture.run();
  assert.deepEqual(fixture.writes.map(({ Item }) => Item.parent_commits), [[]]);
});

test("records only the squash commit, not source branch commits", async () => {
  const fixture = setup({ merge: commit("squash", ["base"], "Squashed") });
  await fixture.run();
  assert.deepEqual(fixture.calls, ["squash", "pulls:base"]);
  assert.deepEqual(fixture.writes.map(({ Item }) => Item.commit_sha), ["squash"]);
});

test("records rebased commits associated with the PR, stopping at the base", async () => {
  const fixture = setup({
    merge: commit("rebased-two", ["rebased-one"], "Second"),
    parents: { "rebased-one": commit("rebased-one", ["base"], "First") },
    associations: { "rebased-one": [{ number: 42 }], base: [{ number: 11 }] },
  });
  await fixture.run();
  assert.deepEqual(fixture.writes.map(({ Item }) => Item.commit_sha), ["rebased-two", "rebased-one"]);
  assert.deepEqual(fixture.writes.map(({ Item }) => Item.commit_message), ["Second", "First"]);
});

test("paginates GitHub comparison responses with the real Octokit client", async () => {
  const requested = [];
  const octokit = new ProbotOctokit({
    request: {
      fetch: async (request) => {
        const url = new URL(request);
        requested.push(url.toString());
        if (url.pathname.endsWith("/commits/merge")) {
          return Response.json(commit("merge", ["base", "head"]));
        }
        const secondPage = url.searchParams.get("page") === "2";
        const headers = secondPage ? {} : {
          link: `<https://api.github.com/repos/example/repo/compare/base...head?per_page=100&page=2>; rel="next"`,
        };
        const response = Response.json({
          url: url.toString(),
          total_commits: 2,
          commits: [commit(secondPage ? "head" : "one", [])],
        }, { headers });
        Object.defineProperty(response, "url", { value: url.toString() });
        return response;
      },
    },
  });
  const commits = await landedCommits(octokit, "example", "repo", { merge_commit_sha: "merge" });
  assert.deepEqual(commits.map(({ sha }) => sha), ["one", "head", "merge"]);
  assert.equal(requested.length, 3);
});

test("propagates write failures so delivery can be retried", async () => {
  let handler;
  createApp({ client: { async send() { throw new Error("write failed"); } }, tableName: "audit" })({
    on(_event, fn) { handler = fn; },
  });
  const fixture = setup({ merge: commit("squash", []) });
  await assert.rejects(handler({
    payload: fixture.payload,
    repo: () => ({ owner: "example", repo: "repo" }),
    octokit: { rest: { repos: { async getCommit() { return { data: commit("squash", []) }; } } } },
  }), /write failed/);
});

test("Lambda adapter verifies a signed unmerged pull request webhook", async () => {
  process.env.APP_ID = "123";
  process.env.WEBHOOK_SECRET = "test-webhook-secret";
  process.env.PRIVATE_KEY = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
  }).privateKey;
  const { webhooks } = await import("../handler.js");
  const body = JSON.stringify({ action: "closed", pull_request: { merged: false } });
  const signature = `sha256=${createHmac("sha256", process.env.WEBHOOK_SECRET).update(body).digest("hex")}`;
  const result = await webhooks({
    headers: {
      "X-GitHub-Delivery": "test-delivery",
      "X-GitHub-Event": "pull_request",
      "X-Hub-Signature-256": signature,
    },
    body,
  }, {});
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), { ok: true });
  await assert.rejects(webhooks({
    headers: {
      "X-GitHub-Delivery": "test-delivery",
      "X-GitHub-Event": "pull_request",
      "X-Hub-Signature-256": `sha256=${"0".repeat(64)}`,
    },
    body,
  }, {}));
});
