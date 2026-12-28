# Provider onboarding

How a user without a usable model provider connects one, on first boot and later. Specification: `specs/provider-onboarding.md`.

## When the sign-in screen opens

**Any usable provider satisfies first boot.** A provider is usable when it has at least one model, whatever its vendor. At startup the sign-in screen opens only when no provider is usable and, in addition, no provider family is selected or no account is signed in. A user with a usable provider never sees it.

## The provider step

The sign-in screen offers browser sign-in, an API key form and **Other providers**. The provider step is **Other providers**: a curated group first, then every provider, with search. It also holds a custom OpenAI-compatible endpoint.

| Sign-in kind       | What the user does                                                                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `api-key`          | Paste the key of a built-in template.                                                                                                         |
| `oauth-code`       | Authorize in the browser; a loopback callback finishes it. A sign-in whose redirect is not `http(s)` asks the user to paste the callback URL. |
| `device-code`      | Open the verification URL, enter the user code and wait; it can be cancelled.                                                                 |
| `cloud-credential` | Fill in several fields (for example AWS, Google Cloud, Azure or Kiro). Optional fields are labelled.                                          |
| `local`            | Endpoint on localhost or a private address, model ID, optional key (a key is accepted for loopback only).                                     |
| `custom`           | Name, base URL, API key, model ID and API format.                                                                                             |

Sign-ins that are not supported yet are listed disabled with a reason.

API keys and token or device sign-ins are checked against the provider before they are saved. Field-entry sign-ins (Amazon Bedrock, Google Vertex, Azure, Kiro) are only checked for completeness, with no request, and a local endpoint is not checked at all. Snowflake fields are followed by an OAuth sign-in against the account, and nothing is saved until Snowflake issues the token. A rejected or incomplete credential blocks saving. When the check cannot run or the network fails, the form offers Retry or Save anyway. Secrets go only to the credential store.

## Skip and resume

**Skip for now** is always available. Skipped or partial setup is resumed from Settings → Models: while no provider is usable, a banner there opens the provider picker. The sign-in screen checks availability, not the record, so it can open again on a later start.

## Environment pins

Some providers send requests only to a destination pinned in the environment, and fail closed without it. The app names the variables in the provider step, in the Settings sign-in form and in the provider's Settings detail. Set them where KanbanOS is launched and restart. In the provider step, a successful save or sign-in of such a provider keeps the notice open until **Done**.

| Provider              | Variables                                                            |
| --------------------- | -------------------------------------------------------------------- |
| Amazon Bedrock        | `KANBANOS_BEDROCK_REGION`, `KANBANOS_BEDROCK_ACCOUNT_ID`             |
| Google Vertex         | `KANBANOS_VERTEX_PROJECT`, `KANBANOS_VERTEX_LOCATION`                |
| Azure                 | `KANBANOS_AZURE_TENANT_HOST`                                         |
| Kiro                  | `KANBANOS_KIRO_REGION`                                               |
| Cloudflare AI Gateway | `KANBANOS_OPENAI_COMPATIBLE_BASE_URL`, `KANBANOS_ANTHROPIC_BASE_URL` |
| Vercel AI Gateway     | `KANBANOS_ANTHROPIC_BASE_URL` (`https://ai-gateway.vercel.sh/v1`)    |

Each `*_BASE_URL` pin is exclusive: every template-bound provider of that API format can then send only to that address.

## Record

The step's state is the optional `providers` field, `{ status, updatedAt }`, of `onboarding-record.json` (file version 2; no migration). It is per device and holds no provider id or credential.

| `status`    | Written when                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------------- |
| `pending`   | Nothing was recorded and no provider is usable.                                                |
| `completed` | A usable provider exists. The first API key form also records it on save.                      |
| `partial`   | A save or sign-in from Other providers or Settings finished without leaving a usable provider. |
| `skipped`   | The user skipped.                                                                              |

Once a usable provider exists, startup reconciliation sets the status to `completed`.
