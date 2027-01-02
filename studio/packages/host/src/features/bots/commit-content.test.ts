import { expect, it } from "vitest";
import { commitNeedsReview } from "./commit-content.js";
import { safeText } from "./group-files.js";

it.each([
  "task-abcdefghijklmnopqrstuv", "const token = randomUUID();", "token: string|undefined",
  "const secret = process.env.API_KEY", "const options={grantToken: token, token: request.token}",
  "password = 'dummy-test-value'", 'const token = "fixture-only";', "token=PRIVATE_TEST_VALUE",
  "--token=private-sample-value", "sk-e2e-placeholder", "api_key=<YOUR_KEY>", "password: ${DB_PASSWORD}",
  "const token = process.env.AUTH_TOKEN", "sk-old", "token: TOKEN", "api_key=YOUR_API_KEY",
  "Authorization: Bearer example-secret-value", "credentials, password, token", "interface Input { token: string }",
])("does not require content approval for ordinary text %#",text=>{
  expect(commitNeedsReview(text)).toBe(false);
});

it("keeps display filtering independent",()=>{
  const sample="token=PRIVATE_TEST_VALUE";
  expect(safeText(sample)).toBe(false);
  expect(commitNeedsReview(sample)).toBe(false);
});

const opaque="V7mxQ9".repeat(6);
it.each([
  "sk-proj-"+opaque, "ghp_"+opaque, "github_pat_"+opaque, "xoxb-"+opaque,
  "AKIA"+"7A2B".repeat(4), "Bearer "+opaque, "Authorization: Basic "+opaque,
  "-----BEGIN "+"OPENSSH PRIVATE KEY-----", `https://user:${opaque}@example.invalid`,
  JSON.stringify({accessToken:opaque}), `client_secret=${opaque}`, `password = '${opaque}'`,
  `api_key: ${opaque}`, `token=example-${opaque}`, ["secret=fixture-only",`password=${opaque}`].join("\n"),
  `password=${opaque}`.split("").join("\0"), `const token = \`${opaque}\``,
])("flags a concrete credential regardless of source location %#",text=>{
  expect(commitNeedsReview(text)).toBe(true);
});
