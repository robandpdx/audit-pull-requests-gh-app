import {
  createLambdaFunction,
  createProbot,
} from "@probot/adapter-aws-lambda-serverless";
import app from "./app.js";
import { loadProbotEnv } from "./credentials.js";

let lambdaFunction;

export async function webhooks(event, context) {
  if (!lambdaFunction) {
    lambdaFunction = loadProbotEnv()
      .then((env) => createLambdaFunction(app, { probot: createProbot({ env }) }))
      .catch((error) => {
        lambdaFunction = undefined;
        throw error;
      });
  }

  return (await lambdaFunction)(event, context);
}
