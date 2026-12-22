import assert from "node:assert/strict";
import test from "node:test";
import { loadProbotEnv } from "../credentials.js";

const arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:app";

function fakeClient(response) {
  const sent = [];
  let destroyed = false;
  return {
    sent,
    get destroyed() {
      return destroyed;
    },
    create: () => ({
      async send(command) {
        sent.push(command.input);
        if (response instanceof Error) throw response;
        return response;
      },
      destroy() {
        destroyed = true;
      },
    }),
  };
}

test("fills only missing credentials from the secret", async () => {
  const client = fakeClient({
    SecretString: JSON.stringify({ APP_ID: "1", WEBHOOK_SECRET: "s", PRIVATE_KEY: "k" }),
  });
  const env = { GITHUB_APP_SECRET_ARN: arn, APP_ID: "99" };

  const result = await loadProbotEnv(env, client.create);

  assert.deepEqual(result, { ...env, WEBHOOK_SECRET: "s", PRIVATE_KEY: "k" });
  assert.deepEqual(client.sent, [{ SecretId: arn }]);
  assert.equal(client.destroyed, true);
  assert.equal(env.WEBHOOK_SECRET, undefined);
});

test("skips AWS when credentials are set or no ARN is configured", async () => {
  const client = fakeClient(new Error("unexpected"));
  const full = { GITHUB_APP_SECRET_ARN: arn, APP_ID: "1", WEBHOOK_SECRET: "s", PRIVATE_KEY: "k" };

  assert.equal(await loadProbotEnv(full, client.create), full);
  assert.deepEqual(await loadProbotEnv({}, client.create), {});
  assert.equal(client.sent.length, 0);
});

test("rejects invalid secrets without leaking contents", async () => {
  for (const [SecretString, message] of [
    [undefined, /JSON SecretString/],
    ["not-json PRIVATE", /valid JSON\.$/],
    ["[]", /JSON object/],
    [JSON.stringify({ APP_ID: "1", WEBHOOK_SECRET: " ", PRIVATE_KEY: "k" }), /WEBHOOK_SECRET/],
  ]) {
    const client = fakeClient({ SecretString });
    await assert.rejects(loadProbotEnv({ GITHUB_APP_SECRET_ARN: arn }, client.create), message);
  }
});

test("destroys the client when the lookup fails", async () => {
  const client = fakeClient(new Error("AccessDenied"));
  await assert.rejects(loadProbotEnv({ GITHUB_APP_SECRET_ARN: arn }, client.create), /AccessDenied/);
  assert.equal(client.destroyed, true);
});
