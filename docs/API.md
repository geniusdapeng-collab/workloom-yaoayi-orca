# 姚阿姨系统 · Yao Ayi System — HTTP API

The service listens on `http://127.0.0.1:4328` by default.

AI agents must first read the complete [AI Agent usage guide](AI-AGENT-GUIDE.md)
and root [AGENTS.md](../AGENTS.md). The guide includes production-origin curl
examples, credential handling, administrator versus scoped Agent permissions,
content approval, real browser execution, receipt recovery, GEO and local
video/backup boundaries. A checkout's routes are not proof that the target
running service has deployed the same version.

The product name is `姚阿姨系统` / `Yao Ayi System`. The underlying GitHub
repository URL remains `geniusdapeng-collab/workloom-yaoayi`; changing the
display brand does not redirect or rename external account URLs.

Write endpoints accept JSON except the raw binary media and content-artifact uploads below. Errors are structured:

```json
{
  "error": {
    "code": "CONTENT_APPROVAL_BLOCKED",
    "message": "内容未通过事实或安全闸门。",
    "details": {
      "findings": []
    }
  }
}
```

## Public website and authentication

With `PUBLIC_WEBSITE=1`, `GET /` serves the Chinese public journal with canonical `/zh`.
`/zh` and `/en` provide full bilingual article, visual and video pages; `/about`
redirects to `/zh/about`. `GET /admin` serves the operational dashboard and is
protected when administrator authentication is enabled. The default local-only
development listener keeps the dashboard at `/` as well.

| Method | Path | Access and response |
|---|---|---|
| GET / HEAD | `/healthz` | Public minimal liveness: `ok`, `service`; no operational counts |
| GET | `/api/workbench/manifest` | Public read-only client/protocol matrix; no private data |
| POST | `/api/workbench/plan` | Public read-only intent route and task graph; creates no job and calls no provider |
| GET | `/public-api/profile` | Public bilingual identity and filtered public claims |
| GET | `/login` | Public login page; does not grant access to private state |
| GET | `/api/auth/status` | `enabled`, `authenticated`; an authenticated session also identifies its server-derived actor and expiry |
| POST | `/api/auth/login` | JSON `{ "password": "…" }`; returns authentication status and sets an HttpOnly, SameSite=Strict session cookie |
| POST | `/api/auth/logout` | Revokes the current browser session and expires its cookie |
| POST | `/api/workloom/launch` | Administrator session only; returns a 60-second one-time Ed25519 launch URL for the WorkLoom PM assistant |

`POST /api/workbench/plan` accepts the bounded schema documented in
[AGENT-WORKBENCH-INTEGRATION.md](AGENT-WORKBENCH-INTEGRATION.md). It reuses the
same deterministic `resolveContentIntent` rules as Content Director, then adds
the exact Yao Ayi persona contract, task stages, required inputs, approval gates
and delivery evidence. Its
`planned` or `needs_input` status is not a business completion receipt: it
never creates a Content Director job, spends model budget, renders media,
approves content or publishes. Unknown fields fail closed. Both workbench routes
reject query parameters and accept only their documented methods.

Content Director Jobs freeze `persona.id`, version, canonical-document SHA-256
and prompt SHA-256. Those fields enter the content hash, model prompts,
deterministic voice checks and final delivery result. A client cannot substitute
another persona by changing local instructions.

Public/production configurations require a valid `ADMIN_PASSWORD_HASH`, an HTTPS
`PUBLIC_ORIGIN`, and its matching allowed Host. Startup fails closed if the
configuration is incomplete. Production cookies are Secure and host-only.
Passwords are scrypt hashes in service configuration; plaintext passwords are
not stored. The login endpoint bounds failed attempts and concurrent password
verification. Authentication expiry returns 401 for private APIs; opening the
protected dashboard redirects to `/login`.

The optional `ADMIN_AGENT_TOKEN_HASH` enables a separate bearer credential. Its
plaintext value is sent only in an `Authorization: Bearer …` request header,
never in a URL, operation, receipt, repository or screenshot. Server configuration
contains only its hash. Its exact route scope is:

- GET `/api/bootstrap`, `/api/summary`, `/api/events`, `/api/content`,
  `/api/interactions`, `/api/operations`.
- POST `/api/interactions` and `/api/operations/:id/start`, `complete`, `fail`.
- Operation writes additionally require an existing administrator approval,
  `executionMode: "browser"`, and a non-L0/non-L3 interaction.

The Agent cannot create or approve operations, update accounts, approve claims
or content, call live publishing/model routes, or bypass the workflow through
`POST /api/publications/manual`. Supplying a bearer credential never falls back
to a more privileged browser cookie. The server derives mutation actors from
the authenticated principal on account/operation/interaction/receipt routes;
operation approval uses that administrator identity. For Agent completion,
`capturedBy` and `verifiedBy` are set to the Agent identity and
`verificationMethod` is forced to `browser_readback`, even if the request tries
to name a human reviewer.

`POST /api/workloom/launch` never accepts an Agent bearer as authority. It signs
`iss=pengmanager`, `aud=workloom-pm`, the configured tenant/workspace/member,
and a random `jti` using the service-only `WORKLOOM_LAUNCH_PRIVATE_KEY`. The
response contains a `launchUrl` whose fragment carries the one-time code; the
code is not written to the data store, logs, operation ledger or public page.
WorkLoom consumes it once and rejects expiry or replay. The target must be
`WORKLOOM_PM_ORIGIN`, configured as an HTTPS origin in production.

`/public-api/profile` does not return aliases, account records, private facts,
content, operations, interaction text, media paths or operational counts. Claims
must be `approved_public`, approved, unexpired and free of sensitive text, have
`source.visibility: "public"`, and not declare a sensitivity other than `low`.
Only a safe source `label`, `url`, and `visibility` are exported; arbitrary
source notes are omitted. Credential-bearing source URLs are excluded.

## Private read

The new editorial, account/destination, media and owned-site release interfaces
are specified in [CONTENT-PUBLISHING.md](CONTENT-PUBLISHING.md#新接口的写入合同).
They are administrator-only. Every new write requires `Idempotency-Key`; writes
against existing entities also require their exact `If-Match`. Binary upload is
`POST /api/media/assets` with a raw allowlisted file body, not JSON or multipart.
The new public content list/detail and exact-hash media routes do not expose
any private API namespace. Private previews remain authenticated and noindex.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Process and summary health |
| GET | `/api/bootstrap` | Dashboard bootstrap payload |
| GET | `/api/summary` | Counts and event head |
| GET | `/api/events?limit=100` | Recent events plus hash-chain verification |
| GET | `/api/claims` | Claim ledger |
| GET | `/api/content` | Content objects |
| GET | `/api/interactions` | Classified interactions |
| GET | `/api/operations` | Account-operation drafts, authorization snapshots and receipts |
| GET | `/api/geo/queries` | GEO query set |
| GET | `/api/geo/observations` | AI answer samples |
| GET | `/api/geo/metrics` | Mention, citation, negative and coverage metrics |
| GET | `/api/exports/public-preview` | Only exportable public claims |
| GET | `/api/adapters/health` | DeepSeek, GitHub, personal GEO and media engine readiness |
| GET | `/api/geo/engine/summary` | Personal GEO SQLite metrics, incidents and runs |
| GET | `/api/geo/engine/queries` | Personal query set from the integrated engine |
| GET | `/api/geo/engine/samples` | Evidence samples and citation analysis |
| GET | `/api/geo/engine/incidents` | Negative and risk incidents |
| GET | `/api/geo/engine/articles` | Generated personal article drafts |
| GET | `/api/media/jobs` | Completed media jobs and receipt summaries |
| GET | `/api/video-runtime/status` | Safe owned-runtime state, actual readiness and validated loopback workbench entry |
| GET | `/api/video-runtime/capabilities` | Complete embedded role/skill/tool/capability/installer inventory and actual station status |
| GET | `/api/video-edit/library?kind=all` | Embedded character/product/media library catalog |
| GET | `/api/video-edit/products/resolve?selector=...` | Resolve an exact local product selector |

## Identity payload

`GET /api/bootstrap` includes the canonical bilingual entity profile for the
dashboard and platform account records. The current main account is `姚阿姨`
in Chinese and `Yao Ayi` in English. Its display names and bios are:

```text
姚阿姨｜沂蒙山咖啡小院主理人

一位从杭州带着手冲手艺回到沂蒙山的沂蒙女儿，旗袍外面系围裙，白瓷杯旁边放鏊子，用咖啡、煎饼和山货讲述家乡的日子。
```

```text
Yao Ayi · Yimeng Mountain Coffee Courtyard

A daughter of the Yimeng Mountains who returned home with pour-over skills from Hangzhou, telling the stories of coffee, pancakes, mountain produce and everyday life.
```

| Field | Meaning |
|---|---|
| `system.id` | Stable current service identifier: `yaoayi-system` |
| `system.nameZh` / `system.nameEn` | Product names: 姚阿姨系统 / Yao Ayi System |
| `entity.nameZh` / `entity.nameEn` | Chinese and English main-account names |
| `entity.displayNameZh` / `entity.displayNameEn` | Exact bilingual display names |
| `entity.bioZh` / `entity.bioEn` | Full bilingual bios, including the blank line |
| `entity.profileVersion` | Identity migration version, currently `3` |
| `entity.aliases` | Current and historical recognition names |

Compatibility fields such as `publicName`, `englishName`, `displayName`,
`englishDisplayName`, `bio` and `englishBio` remain available. Each account also
provides bilingual name/display-name/bio fields; its `language` selects the
default `name`, `displayName` and `bio` for that platform. Built-in accounts use
`待核对` until a real owner handle is verified; custom handles and URLs are
preserved by migration.

`GET /api/health` returns `service: "yaoayi-system"` and the same `system`
identity object. Consumers matching the previous service label should update
that comparison; endpoint paths are unchanged.

`GET /api/exports/public-preview` exposes the current public identity alongside
exportable claims. It does not approve a claim or publish an account profile.
Retired persona names are removed from active aliases during migration. Existing
data is upgraded at server startup as described in
[OPERATIONS.md](OPERATIONS.md).

## Write

| Method | Path | Purpose |
|---|---|---|
| PATCH | `/api/accounts/:id` | Update actual handle/profile URL, account status and platform-rule review |
| POST | `/api/operations` | Create one publish or reply operation draft |
| POST | `/api/operations/:id/approve` | Record one administrator authorization for the exact operation |
| POST | `/api/operations/:id/start` | Mark an authorized operation in progress; no external post is sent |
| POST | `/api/operations/:id/complete` | Record actual platform readback and complete; publications also update the content ledger |
| POST | `/api/operations/:id/fail` | Preserve a failure reason and end an incomplete operation |
| POST | `/api/claims/:id/approve` | Approve a claim and choose `private` or `approved_public` |
| POST | `/api/content` | Create a draft |
| POST | `/api/content/:id/transition` | Move through fact check and approval states |
| POST | `/api/publications/manual` | Record a real or imported publication receipt |
| POST | `/api/interactions/classify` | Classify without storing |
| POST | `/api/interactions` | Classify and store |
| POST | `/api/geo/queries` | Add a stable query |
| POST | `/api/geo/observations` | Record an AI answer sample |
| POST | `/api/live/generate-content` | Generate other content with the current model; article and image_text requests create a Content Director Job |
| POST | `/api/live/deepseek/collect` | Run real DeepSeek Search through the unified Chat dispatcher |
| POST | `/api/live/geoevidence/run` | Run the in-process personal GEO engine |
| POST | `/api/live/video-edit/cover` | Get cover knowledge and trace hints |
| POST | `/api/live/media/render` | Build timeline, run post/cover/package, and write output receipts |
| POST | `/api/live/github/publish` | Publish an approved scheduled item as a GitHub Issue |
| POST | `/api/geo/engine/articles/generate` | Create a Content Director article batch from registered GEO topics |
| POST | `/api/video-edit/characters/resolve` | Resolve embedded character selection and current local authorization state |

Every `/api/live/*` request must include `"confirm": true`. This prevents a
dashboard refresh or accidental form submission from spending model tokens or
writing to an external platform.

The two article handoffs require an administrator and an `Idempotency-Key`.
HTTP 202 returns job or batch records that can be inspected and started in
Content Director. Existing GEO research drafts remain readable from
`GET /api/geo/engine/articles`.

`POST /api/live/media/render` also accepts:

- `sources`: non-empty local MP4 path array
- `title`: delivery title
- `coverTitle`: title used in cover/copy artifacts
- `hook`: one-line hook persisted into cover/copy checks
- `platform`: target platform label
- `subtitleText`: subtitle text
- `variants`: one or more of `warm-story`, `clean-tech`, `bold-promo`,
  `natural-clean`

The requested `coverTitle` and `hook` are verified in the generated copy
artifacts, not merely echoed in the API response.

## Request boundary

The video-runtime routes accept only GET and no query parameters. Unknown paths
are rejected; there are no root API start/setup/session endpoints. Status returns
HTTP 200 with `ready:false` for an absent/stopped/starting runtime, so 200 is not
production success. Catalog absence or a runtime read failure returns a safe 503
error. Raw thrown provider errors, bootstrap keys, native tokens, environment
maps and unknown fields are not projected. A clickable workbench entry is only
offered for `ready` and an HTTP loopback root URL with an explicit port and no
credentials, query or fragment.

The complete native workbench has its own owned loopback origin. Its local
session exchange is protected by the browser session cookie, same-origin POST
and a random process-bound CSRF header; the process bootstrap key remains on
the server. Native authorization comes from the real scoped local owner member,
not root JSON body bookkeeping. Paid generation, approvals, cancellation,
recovery and full production APIs remain the embedded native contracts. Merely
reading a catalog or status never submits a supplier request.

Catalog rows keep `declared`, `codePresent`, `dependencyState` and `validated`
separate. Station records separately report `installed`, `ready`, `running`,
`missing`, and `productionVerified`; dependency/process readiness is not media
quality evidence. All catalog arrays are retained, without a first-page-only
server projection.

The default listener accepts only allowlisted loopback Hosts. Public deployment
uses the exact configured HTTPS origin and Host, independently of caller-supplied
forwarded host/protocol headers. Foreign Origins and cross-site API requests are
rejected before route handling. Ordinary cross-site navigation to the public
website/login shell is permitted; it does not authorize access to private APIs.
A CLI client may omit browser Origin headers but must still provide the required
session or scoped Agent authentication.

JSON request bodies must be objects, are limited to 1 MB, and invalid JSON,
arrays or null return a structured client error. Platform cookies, passwords,
access tokens and other login credentials are not operation fields. Sensitive
operation text and nested credential-shaped fields are rejected before writes.


## Content state machine

```text
draft -> fact_check -> approved -> scheduled
  |         |            |            |
  +-> blocked <- +--------+------------+
                               published only via receipt
published -> archived
```

`fixture` and `draft` receipts are rejected. A valid receipt needs:

- `contentId`
- `accountId`
- `receipt.url`
- `receipt.publishedAt`
- `receipt.capturedBy`
- `receipt.dataMode` equal to `real` or `imported`

The administrator-only legacy endpoint retains public HTTP/HTTPS URLs and its
original required fields. New writes reject credentials, local/numeric/example
hosts, and credential-bearing query/fragment values; existing stored receipts
are preserved. Agent execution uses the stricter operation-completion workflow
below.

## Account settings

The current application provides `GET /api/accounts/:id` and versioned
`PATCH /api/accounts/:id`. Read the entity first, then send its quoted ETag as
`If-Match` and retain an `Idempotency-Key` for the same write attempt. The body
accepts profile fields and explicit identity/rules review:

```json
{
  "handle": "actual-platform-handle",
  "profileUrl": "https://github.com/geniusdapeng-collab",
  "status": "active",
  "identityConfirmed": true,
  "policyStatus": "reviewed",
  "policyCheckedAt": "2026-10-25T00:00:00+08:00",
  "reviewNote": "Use an actual identity and platform-policy review, not this example."
}
```

`status` is `draft`, `active`, `paused`, or `archived`; `policyStatus` is `reviewed` or
`manual_review_required`. Reviewed rules require a valid review date and record
the server-derived reviewing actor. `profileUrl` may be empty to clear the URL;
a non-empty value must be a public HTTPS URL without credentials. This updates
the internal account record, not the platform's remote profile or login session.
Activation requires verified identity and reviewed rules. Pausing/archiving also
requires a reason; unresolved executing operations must be reconciled first.
New accounts start unverified. History records explicit changes and a migration
baseline rather than inventing missing old field history.

## Account-operation state machine

```text
draft -> approved -> in_progress -> completed
draft / approved / in_progress -> failed
```

`failed` and `completed` are terminal. A failed operation can be replaced by a
new draft. A second active publish operation for the same content is rejected;
the existing content state machine supports one publication per content object.
Use separately approved content objects for different platform/account posts.

Create a publish draft with `accountId`, `type: "publish"`, `contentId`, and
`executionMode: "browser"` or `"manual"`. The service records an immutable
`contentSnapshot` (`title`, `body`, `version`), `contentHash`, and
`accountSnapshot` (`id`, `platform`, `handle`, `profileUrl`). Creation does not
publish anything. Approval requires content already in `scheduled` and rechecks
account activation, platform rules, target platform and current Claim validity.

Create a reply draft with:

```json
{
  "accountId": "github",
  "type": "reply",
  "executionMode": "browser",
  "targetUrl": "https://github.com/geniusdapeng-collab/workloom-yaoayi/issues/1",
  "replyText": "The exact complete reply authorized for this action.",
  "interactionId": "INT-0001"
}
```

`interactionId` is optional. When present, the original interaction text remains
part of risk classification. L0 is human-only and requires `manual`; L3 cannot
be authorized for a reply. The service hashes the exact reply body.

`POST /api/operations/:id/approve` requires `authorizationNote`; it records
`approvedBy`, `approvedAt`, and the approved `contentHash`. Approval is an
administrator action. `start` marks execution and its actor/time, with no
external-platform request. Content and account identity are rechecked at
approval, start and completion; changing a handle/profile URL returns
`ACCOUNT_IDENTITY_CHANGED`, and changing body text returns
`OPERATION_CONTENT_CHANGED`. Old authorization cannot be reused for the changed
account or text. Historical operation displays retain the original handle.

After actually publishing/replying in the authorized local browser, open the
platform result and compare it with the approved text. Complete the operation
with:

```json
{
  "receipt": {
    "url": "https://github.com/geniusdapeng-collab/workloom-yaoayi/issues/1#issuecomment-123",
    "publishedAt": "2026-10-24T10:00:00.000Z",
    "capturedBy": "Yao Ayi",
    "dataMode": "real",
    "verificationMethod": "browser_readback",
    "verifiedAt": "2026-10-24T10:01:00.000Z",
    "verifiedBy": "Yao Ayi"
  }
}
```

The example is a schema illustration, not evidence that its URL was published.
The actual receipt must identify the real result. `dataMode` is `real` or
`imported`; `verificationMethod` is `browser_readback` or `manual_readback`.
All shown fields are required. `contentHash` is optional in the request, but if
provided must match; the server always records the authorized hash. Dates must
be valid and cannot be more than one minute in the future. Readback cannot
precede publication. Result/target URLs must be public HTTPS and exclude
loopback/numeric/example hosts, userinfo, credential query parameters and
credential-bearing URL fragments, including encoded fragments. Normal platform
comment anchors are retained.

The service records the executor's readback statement; it does not fetch the
platform page or independently prove that a supplied URL was published. For
publishing, completion calls `GeoOsService.recordPublication`, preserving the
content/Claim gates and content hash. For replies, the operation stores the
exact reply, target, readback and receipt hash without fabricating a content
publication record. Both paths append events.

Submitting the same normalized receipt again returns the completed operation
without duplicate ledger/event writes, including concurrent requests sharing
the same store. A different receipt returns `RECEIPT_CONFLICT`. A platform URL
already used by a different operation on that account returns
`DUPLICATE_PLATFORM_RECEIPT`. If publication was persisted but the operation's
second write failed, retry the same receipt to finish recovery; do not republish
or mark the already-recorded publication as failed. Run only one writable
process per JSON data file.

`POST /api/operations/:id/fail` requires `reason`; the authenticated actor and
time are retained. A recorded publication cannot be overwritten by failure.

`POST /api/operations/:id/reconcile` is a separate administrator-only recovery
route with `Idempotency-Key` and `If-Match`. It records an already existing result
against the original authorized snapshots and exact hash, with explicit account
and content confirmation, actual receipt and reason. It never republishes and
does not silently replace the current account/text with old data. The detailed
input and incident behavior is described in [the content workflow](CONTENT-PUBLISHING.md#新接口的写入合同).

## Content operators and private worker

The implemented workflow, file subset, local configuration, budget and restore
steps are documented in [CONTENT-OPS.md](CONTENT-OPS.md). Its private preparation
objects use state schema 3. Administrator sessions/local identity and independent
worker credentials are separate. An old restricted Agent bearer cannot call
administrator preparation, artifact review, materialization or quality review.
Supplying an administrator cookie does not elevate a worker/bearer identity.

All JSON bodies use strict UTF-8 parsing, a 1,000,000-byte bound, duplicate-key
rejection and closed schemas. Every write needs `Idempotency-Key` (8–128
base64url characters). Administrator mutations of existing versioned objects and
source uploads also need the exact quoted ETag as `If-Match`, as listed below.
New author contributions instead bind the exact storyRef; worker requests bind
their own active grant and lease identity. Upload and execution identities are
checked again after file IO.
No endpoint executes commands, arbitrary paths or remote downloads from a plan.

| Method | Administrator path | Purpose / exact binding |
| --- | --- | --- |
| GET | `/api/content-ops/bootstrap`, `/profiles` | Complete private sources, 28 profiles, current jobs, budgets, grants and fixed binding metadata |
| POST | `/api/content-ops/plan-template` | Read-only data plan from storyId, motherEditionIds, targets, goal, budgetAuthorizationId and optional sourceArtifactIds/nativeInputs |
| POST | `/api/content-ops/plan-imports/validate` | Exactly one of plan or rawPlanJson; strict validation and immutable import; no execution |
| GET / POST | `/api/content-ops/jobs` | List / create from validatedImportId, planHash, budgetAuthorizationHash, mode:`prepare`; exact Story If-Match |
| GET | `/api/content-ops/jobs/:id` | Tasks, attempts, outputs, reports, reservations and used/reserved/unknown totals |
| POST | `/api/content-ops/jobs/:id/cancel` | Exact Job If-Match and reason; stops subsequent dispatch, preserves unknown usage |
| POST | `/api/content-ops/jobs/:id/targets/:key/revise` | Exact Job If-Match, candidateId, packageHash, instructions; creates bounded new revision, preserves old package/reports |
| GET / POST | `/api/content-ops/budget-authorizations` | List / authorize explicit flat resource limits, currency, deadlineAt and pricingSnapshot |
| GET | `/api/content-ops/workers` | Worker/grant metadata without credential hashes |
| POST | `/api/content-ops/workers/pair` | One-time challenge and exact cloud scope; plaintext challenge returned once, not stored |
| POST | `/api/content-ops/workers/:id/revoke` | Exact Worker If-Match and reason; stops its authority without clearing reservations |
| POST | `/api/content-ops/author-contributions` | Versioned actual author source, exact Story reference and authorship |
| POST | `/api/content-ops/rule-snapshots` | Actual reviewed destination rules, policy axes, source URLs and finite validity dates |
| GET / POST | `/api/content-ops/source-artifacts` | List / raw binary upload of actual Story-bound source files, initially unreviewed |
| GET | `/api/content-ops/artifacts/:id`, `/:id/preview`, `/:id/bytes` | Authenticated metadata / complete passive preview / exact bytes; bytes also support HEAD and ranges |
| POST | `/api/content-ops/artifacts/:id/review` | Exact ART If-Match, sha256, rightsConfirmed/privacyConfirmed/licenseConfirmed:true and actual note |
| POST | `/api/content-ops/artifacts/:id/import-media` | Exact ART If-Match and sha256; imports identical private bytes, leaves MED rights review separate |
| GET | `/api/content-ops/candidates/:id` | Complete immutable package, reports, review envelope and requiredCoverage.textKeys/artifactHashes for all native outputs/pages/images/files/settings/disclosures |
| POST | `/api/content-ops/candidates/:id/quality-reports` | Exact candidate If-Match; explicit independent administrator review, full text/attachment coverage and evidence |
| POST | `/api/content-ops/candidates/:id/final-acceptance` | Administrator exact-package acceptance, candidate If-Match and idempotency key. Requires an independent AI final report for the exact package, plus full media evidence when the model could only verify file bytes. Creates and approves the exact private version. External publication requires separate authorization. |
| POST | `/api/content-ops/candidates/:id/materialize` | Exact candidate If-Match and packageHash/qualityReportHashes/reviewSnapshotHash; creates a private draft, never approves |
| POST | `/api/content-ops/jobs/:id/usage/:reservationId/reconcile` | Exact Job If-Match; itemized actual usage/billing evidence for original attempt/request; no execution retry |
| POST | `/api/content-ops/style-memory-candidates` | Scoped genuine before/after human revision evidence |
| POST | `/api/content-ops/style-memory-candidates/:id/promote` | Exact candidate If-Match; reviewed same account/destination/locale scope |
| POST | `/api/content-ops/style-versions/:id/rollback` | Exact current scope-head If-Match; appends a version instead of rewriting history |

Source upload body is raw binary, not JSON or multipart. Required headers are
`Content-Type`, `X-Story-Id`, `X-Artifact-Role`, `X-Content-Size`,
`X-Content-Sha256`, `Idempotency-Key` and exact Story `If-Match`;
`X-Artifact-Name` is a percent-encoded file name. The server validates actual
MIME/role, byte size and SHA before committing. Default ART limits are 50 MiB per
file / 500 MiB total, separately from the existing MED store. Source origin is
explicitly `administrator_upload`, with null taskId/attemptId; no fake task is
created to bootstrap source upload.

Only `/api/content-ops/worker/pairing/confirm` uses the one-time pairing
principal. All other worker routes require their own bearer credential; no
administrator cookie or old Agent credential substitutes for it. The transport
is HTTPS to the paired origin; local HTTP is an explicit isolated-test option.

| Method | Worker path under `/api/content-ops/worker` | Purpose |
| --- | --- | --- |
| POST | `/pairing/confirm` | challengeId/challenge/localGrantHash/scopeHash/credentialHash; single-use exact scope |
| POST | `/tasks/claim` | Current workerId, bounded actual adapterReadinessRefs, maxTasks:1; 204 when no task |
| GET | `/tasks/:id` | Current scoped task and frozen lease inputs |
| POST | `/tasks/:id/heartbeat` | Renew exact attemptId/epoch/taskHash/resolvedInputHash while authority and source remain valid |
| POST | `/tasks/:id/dispatch` | Persist per-bottom-request reservation and permit before execution; callKey/requestHash plus exact lease identity |
| POST | `/reservations/:id/settle` | Actual usage and original provider request/response receipt; unverified actual cost remains null |
| POST | `/reservations/:id/unknown` | Preserve worst-case reservation and exact unresolved request |
| POST | `/tasks/:id/artifacts` | Raw output bytes bound to declared outputKey/role/MIME, exact task/attempt/epoch/input, hash and length |
| POST | `/tasks/:id/complete` | Executed non-dryRun result manifest, actual committed artifacts and execution receipts |
| POST | `/tasks/:id/fail` | Explicit known/unknown failure; no general provider retry |
| GET / HEAD | `/artifacts/:id/bytes`, `/media/:id/bytes` | Only exact current resolved-input files allowed by the active grant and lease |

Worker raw uploads carry `X-Attempt-Id`, `X-Task-Epoch`, `X-Task-Hash`,
`X-Resolved-Input-Hash`, `X-Output-Key`, `X-Artifact-Role`, `X-Content-Sha256`,
`X-Content-Size`, MIME/name and idempotency. Artifact IDs are server-derived.
Late results remain private/quarantined and do not activate dependants.
Dispatch readback returns `execute:false`; it is never a second provider permit.

Final native candidates bind a complete PublicationPackage v3, independent
QualityReport hashes, and ReviewEnvelope. Materialized editorial variants use
`snapshotSchema: pengmanager.editorial-variant/v3`. Approval additionally requires
the exact `reviewSnapshotHash`. Existing v1/v2 snapshot/hash contracts remain
unchanged. The v3 operation receipt retains editorialSnapshotHash/assetHashes and
also requires original packageHash/reviewSnapshotHash/all ART artifactHashes.
Private native files never become public merely through review or materialize.

## Example

Create a draft:

```bash
curl -sS http://127.0.0.1:4328/api/content \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "为什么 Agent 必须有回执",
    "body": "先定义任务和证据，再讨论自动化。",
    "contentType": "article",
    "claimIds": ["C002"],
    "platforms": ["GitHub"],
    "owner": "Yao Ayi"
  }'
```

The default seed claims are private and unapproved. Approve a claim before moving related content into `approved`. The curl example targets local development; protected deployment additionally requires a valid administrator session. Use the operational workflow above for browser execution and readback receipts.
