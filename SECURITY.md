# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately through [GitHub Security Advisories](https://github.com/jander99/ai-review-action/security/advisories/new). Do not open a public issue with exploit details, credentials, or workflow logs.

Include the affected action commit SHA, event type, runner type, providers used, minimal reproduction, and potential impact. Remove or replace all real secrets before attaching evidence.

## Trust model

The **workflow author is the trust boundary**. They choose the checked-out code, the action commit, the providers and models, the prompts, the credentials, and the token permissions.

Nothing a model returns is executed, and no model gets a shell, file-edit or network tool. The proposing LLM returns schema-checked JSON, and the decision API returns typed probabilities.

- **`review-mode: one-shot`** (the default): the proposing LLM gets one prompt and no tools.
- **`review-mode: agentic`**: the proposing LLM can also search the repository and read its files, up to 8 lookups per review. Both tools are read-only and read git objects at the reviewed commit, so they cannot reach untracked files, the working tree, symlink targets or anything else on the runner.

## What leaves the runner

The diff, the changed files' text, repository instruction files and any `context-paths` files go to the proposing LLM provider. The decision provider gets the diff with the PR title and body, to triage the change, and then each finding with its evidence, surrounding context and any `context-paths` files. You opt into both by configuring them. See "What gets sent where" in the README.

Agentic mode sends more: search results and file contents from **any tracked file** the model asks for, not only changed ones. Lines it cites also go to the decision provider. Do not enable it on a repository with committed secrets.

## Credential handling

- Keys are passed only through the `llm-api-key` and `decision-api-key` inputs and are masked in logs.
- Adapters never read `process.env`. They pass the key and base URL explicitly to each SDK, so a runner environment variable such as `OPENAI_BASE_URL` or `ANTHROPIC_API_KEY` cannot redirect traffic or substitute a credential.
- No adapter logs a request body, header or key, and adapter errors are redacted against the configured key.
- Use least-privilege, revocable keys. A custom `*-base-url` receives the key, so only point it at endpoints you trust.

## Prompt injection

PR content is untrusted. The diff, file text and PR title/body are delimited data in the prompts, with closing delimiters neutralized. Repository instruction files (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`) and review prompts (`.github/ai-review/*.md`) are read from the **base** commit, so a pull request cannot change the rules it is reviewed under. Proposer output is treated as untrusted when it enters the judge's input. In agentic mode the model also reads other files from the reviewed commit, which are just as untrusted. A model can still be misled into a wrong finding, so treat reviews as advice.

## Known limitations

- **Fork pull requests:** repository secrets are withheld from fork workflows and `GITHUB_TOKEN` may be read-only, so provider calls or posting can fail. Do not use `pull_request_target` to expose secrets to untrusted fork code.
- **No completeness guarantee:** the review covers the filtered diff and fetched context only, plus whatever the model looks up in agentic mode. It does not prove that a complete, correct or non-malicious review occurred.
- **Not bit-repeatable:** no provider offers a seed for the decision API, and the proposer is non-deterministic.
- **Third-party processing:** code goes to two third parties. Review their retention and training terms before enabling the action on private code.

## Permissions

Keep workflow permissions minimal:

- `contents: read` and `pull-requests: write` for PR reviews;
- `contents: read` and `checks: write` for non-PR check runs; or
- `contents: read` with publishing disabled when only outputs are needed.

For the design rationale, see the [design vision](docs/design-vision.md).
