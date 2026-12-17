# Backend flow

How data moves through the Lease Management backend (`backend/src`), from a user
action to the Google Sheet and back. Diagrams are Mermaid and render on GitHub.

The one idea that explains most of the system:

> **Mongo is what the app reads. Google Sheets is where staff also work.**
> Writes go to Mongo first and are copied to the Sheet afterwards. Edits made
> directly in the Sheet are copied into Mongo every ~5 minutes.

Nothing in a user's request waits on Google. If Google is slow or over quota,
the user still gets an instant answer and the sync catches up later.

---

## 1. System at a glance

```mermaid
flowchart TD
  UI["React app (browser)"]
  EXT["External apps<br/>/api/public/v1 + API key"]
  LINK["Email and sheet links<br/>signed token, no login"]
  subgraph VPS["VPS: Node/Express, systemd unit lease-management, port 5300"]
    API["Express API<br/>routes, controllers, services"]
    BG["Background workers<br/>outbox worker every 7 s<br/>sheets reconcile every 5 min<br/>pending uploads every 45 s<br/>cron jobs and cache warmers"]
  end
  MONGO[("MongoDB Atlas<br/>one collection per sheet<br/>_sync_outbox, _pending_uploads")]
  SHEETS[["Google Sheets<br/>staff also edit here"]]
  DRIVE[["Google Drive<br/>uploaded files"]]
  UI --> API
  EXT --> API
  LINK --> API
  API <-->|"reads, writes, outbox entries"| MONGO
  BG <-->|"claim entries, rebuild mirrors"| MONGO
  BG -->|"outbox: replay write"| SHEETS
  SHEETS -->|"reconcile: read"| BG
  API -->|"upload file"| DRIVE
```

---

## 2. What a request goes through

Middleware order in `app.js`. Anything not covered by a route falls to the 404 and
error handlers at the bottom.

```mermaid
flowchart TD
  A["Incoming request"] --> B["cors"]
  B --> C["express.json, limit 25 MB<br/>(base64 uploads travel in JSON)"]
  C --> D["requestLogger"]
  D --> H{"GET /api/health ?"}
  H -->|yes| HR["health JSON:<br/>startedAt, sheetsQuotaLock,<br/>lastSyncCycle, outbox"]
  H -->|no| E["optionalAuth<br/>resolves req.user if a session token is present"]
  E --> F["responseCache<br/>only watches responses for quota errors"]
  F --> G{"route matches?"}
  G -->|no| NF["notFoundHandler -> 404"]
  G -->|yes| RT["Route group<br/>auth, roles, uploads<br/>verify, approve, expiry, new-lease<br/>offlease, refunds, tasks, dashboard<br/>public/v1 (API key)<br/>signed-link review routes"]
  RT --> Z["errorHandler<br/>quota errors become HTTP 429"]
```

Per-route `requireAuth` and `checkActionPermission` decide who may do what. The
signed-link routes deliberately skip the session; the token authorises them.

---

## 3. Write path - Mongo first, Sheet later

Every form submit follows this shape (the `...Fast` service functions).

```mermaid
sequenceDiagram
  autonumber
  participant U as User
  participant API as Express service
  participant M as MongoDB<br/>mirror + outbox
  participant W as Outbox worker
  participant GS as Google Sheets
  U->>API: submit form
  API->>API: permission check
  API->>M: patch mirror row, add outbox entry (pending)
  API->>API: bust the 60 s read cache
  API-->>U: 200 OK, no Google call was made
  loop every 7 seconds
    W->>M: claim due entries (max 20)
    W->>GS: replay the write on the real sheet
    alt success
      W->>M: status = done
    else failure
      W->>M: failed, retry later (section 4)
    end
  end
```

Why the cache bust matters: reads of a sheet are cached for 60 s. Without
`cacheRemove` the user would not see their own write for up to a minute.

---

## 4. Outbox worker - what happens to each entry

`jobs/outboxWorker.js`. An entry is one write still owed to Google.

```mermaid
flowchart TD
  T["Tick, every 7 s"] --> P{"worker paused?<br/>or quota lock active?"}
  P -->|yes| SKIP["do nothing<br/>no entry touched<br/>no attempt counted"]
  P -->|no| CL["claimBatch: due entries, oldest first, max 20<br/>status -> processing"]
  CL --> LOOP["for each claimed entry"]
  LOOP --> PC{"paused or locked<br/>before this entry?"}
  PC -->|yes| REL["release the rest<br/>back to pending<br/>attempts unchanged"]
  PC -->|no| RUN["run the registered<br/>replay function<br/>(no second permission check)"]
  RUN --> RES{"result"}
  RES -->|"OK"| DONE["done"]
  RES -->|"guard sentinel"| G{"3rd time?"}
  G -->|no| GR["failed, retry with backoff<br/>the write it depends on<br/>may not have landed"]
  G -->|yes| SK["skipped<br/>nothing written<br/>review on Sync Status page"]
  RES -->|"quota error"| Q["failed, attempt NOT counted<br/>worker pauses 2 min<br/>or until the lock ends"]
  RES -->|"other error"| OE{"attempts reached 8?"}
  OE -->|no| BO["failed, retry after<br/>15 s x 2^n, max 15 min"]
  OE -->|yes| DEAD["dead"]
```

Guard sentinels (the replay found the record in a state the queued write did not expect): `ALREADY_PROCESSED`, `INVALID_STATE`, `MISSING_PO_OR_AGR`, `AWAITING_APPROVAL`. They are retried three times before the entry is parked as `skipped`.

| Setting | Value |
|---|---|
| Poll interval | 7 s (`OUTBOX_POLL_MS`) |
| Batch size | 20 |
| Max attempts (non-quota errors) | 8 |
| Backoff | 15 s, doubling, cap 15 min |
| Quota pause | 120 s (`OUTBOX_QUOTA_PAUSE_SECONDS`) or the rest of the lock, whichever is longer |
| Entry stuck in `processing` | reclaimed after 10 min (process crashed mid-write) |
| Delivery target | 30 min (`OUTBOX_SLA_MINUTES`) - reported, not enforced |

A new `kind` must exist in `outboxRegistry.js` **on the server that replays it**,
or the entry dies with "No outbox replay registered". Deploy before enqueueing.

---

## 5. The Google quota lock

Google allows 60 read requests per minute per user, and the reset takes about
60 s. The lock is a shared in-process switch so everything backs off together.

```mermaid
stateDiagram-v2
  [*] --> Open
  Open --> Locked: first real Google 429<br/>(tripGlobalQuotaLock)
  Locked --> Locked: more trips while locked<br/>do nothing - the expiry is NOT extended
  Locked --> Open: 90 s after the FIRST error
  note right of Locked
    Sheets callers fail fast with "already locked out".
    Outbox worker claims nothing.
    Reconcile waits (max 2 min per sheet) instead of giving up.
    Reads served from Mongo are unaffected.
  end note
```

The lock used to renew itself on every blocked request, which kept it up for
hours. It is anchored to the first error now.

---

## 6. Sheets to Mongo - the reconcile job

`jobs/sheetsReconcile.job.js`, cron at minutes 1, 6, 11 ... of every hour.
This is how a direct edit in the Sheet reaches the app.

```mermaid
flowchart TD
  S["Cron tick (every 5 min)"] --> IP{"previous cycle still running?"}
  IP -->|"yes, under 20 min"| SK["skip this tick"]
  IP -->|"yes, over 20 min"| AB["log error, abandon it, start a new cycle"]
  IP -->|no| DUE["pick the sheets due this cycle<br/>hot sheets every cycle,<br/>cold sheets every 3rd or 4th cycle"]
  AB --> DUE
  DUE --> EACH["for each sheet"]
  EACH --> LK{"quota lock active?"}
  LK -->|yes| WT["wait for it to clear (max 2 min)"]
  LK -->|no| OB
  WT --> OB{"does the outbox still owe a write<br/>to THIS sheet?<br/>(pending / processing / failed)"}
  OB -->|yes| HOLD["skip this sheet this cycle<br/>refreshing now would wipe the Mongo-first write"]
  OB -->|no| RD["read the whole sheet from Google<br/>(90 s HTTP timeout)"]
  RD --> TY{"mirror type"}
  TY -->|"fullRefresh"| FR{"0 rows read?"}
  FR -->|"yes and not allowEmpty"| REF["refuse, keep the mirror<br/>treat as a failed read"]
  FR -->|no| TX["transaction: deleteMany + insertMany"]
  TY -->|"keyed (e.g. USER, Team Accounts)"| UP["upsert by natural key"]
  TX --> META["write __meta__ {headers, updatedAt}"]
  UP --> META
  META --> NX["sleep 4 s, next sheet"]
```

Mirror collections are named exactly like the sheet. Two names have a stray
space that is real and must not be "tidied": `Stage 3 ` (trailing) and
` Invoice PO` (leading). Row `N` in the sheet is `row_(N-2)` in Mongo.

---

## 7. Read path

```mermaid
flowchart LR
  REQ["GET request"] --> SVC["service"]
  SVC --> CA{"mongo_raw_v1:sheet<br/>in memory, 60 s"}
  CA -->|hit| OUT["response"]
  CA -->|miss| MG[("Mongo mirror collection")]
  MG --> CA
  CA --> OUT
  SVC -.->|"almost never"| LIVE["live Google read<br/>only where a write must see the real row"]
```

The read side never calls Google. The exceptions are the few places that need
the live row before they write (for example a decision that re-checks the
current state). Reads that quietly hit Google on every page load were the
cause of the December 2026 quota lockouts; keep new reads on the mirror.

---

## 8. File uploads

```mermaid
flowchart TD
  U["upload request to /api/uploads<br/>file as base64 + optional attach target"] --> D["uploadToDrive"]
  D --> OK{"Drive returned a URL?"}
  OK -->|yes| AT{"attach target given?"}
  AT -->|no| R1["return the URL"]
  AT -->|yes| RS["resolve target cells<br/>(by row, or by container number)"]
  RS --> PM["patch the Mongo cell now"]
  PM --> EQ["enqueue upload.attachFileToCell"]
  EQ --> R2["return URL, attached = true"]
  OK -->|"no - Drive quota"| PQ["save the file in _pending_uploads"]
  PQ --> R3["return deferred = true"]
  PQ -.->|"every 45 s"| PW["pending-upload worker retries Drive,<br/>then patches Mongo and writes the cell<br/>to Sheets directly (not via the outbox)"]
```

A form that uploads a file without an attach target leaves the file orphaned.
Every upload that belongs in a cell should name its target.

---

## 9. Background jobs

| Job | Schedule | Reads | Notes |
|---|---|---|---|
| Outbox worker | every 7 s | Mongo | replays writes to Sheets |
| Sheets reconcile | min 1,6,11... | Google | Sheet to Mongo, section 6 |
| Stage 3 gate-in refresh | min 3,8,13... | Mongo | builds the gate-in cache from the mirror |
| FMS cache warm | min 4,9,14... | Mongo | STAGE-8/9/10 |
| SLA escalation | min 2,7,12... | Mongo | no-op unless its feature flag is on |
| Client-to-Client pending check | min 5,10,15... | Mongo | |
| Stage 4A review-link healer | min 6,21,36,51 | Mongo | rewrites broken links only |
| Stage 3 pending tab publisher | min 7,22,37,52 | Mongo | writes the "Stage 3 Pending (Live)" tab |
| Pending-upload worker | every 45 s | Mongo | retries deferred Drive uploads |
| Auto-approval, approved-data copy | hourly | | |
| Lease-expiry digest | daily 09:00 server time | | one email per sales executive |
| Off-lease stage digest | daily 10:00 and 17:00 server time | | one email per stage owner |
| Daily WhatsApp report | per its own scheduler | | off unless `ENABLE_WHATSAPP_REPORT=true` |

Switches: `ENABLE_CRON`, `ENABLE_SHEETS_SYNC`, `ENABLE_WHATSAPP_REPORT`. The two
Mongo-only cache warmers run regardless of them. **Run only one instance with
the reconcile and cron flags on** (the VPS). A second instance against the same
Sheet and Mongo doubles every Google read and enqueues every cron job twice.

---

## 10. Deploy flow (VPS)

The server pulls; GitHub does not push. Details in `.github/DEPLOYMENT.md`.

```mermaid
flowchart TD
  M["merge to main"] --> C["VPS cron, every 2 min<br/>vps-auto-deploy.sh"]
  C --> CH{"origin/main changed?"}
  CH -->|no| X["exit silently"]
  CH -->|yes| B["build in a separate checkout ~/deploy/repo"]
  B --> V{"build, localhost-bundle guard,<br/>backend smoke test all pass?"}
  V -->|no| KEEP["live app keeps serving<br/>retry next tick, back off after 3 failures"]
  V -->|yes| BK["backup to ~/backups (keeps 10)"]
  BK --> SY["sync backend/src and frontend/dist into ~/app<br/>install production dependencies"]
  SY --> RS["SIGTERM the main PID<br/>systemd Restart=always brings it back"]
  RS --> HC{"new PID and /api/health = 200?"}
  HC -->|no| FAIL["deploy marked failed"]
  HC -->|yes| OKD["write ~/deploy/deployed.sha"]
```

`.env` files live on the server and are never deployed. Change one by editing
it there and running `restart-backend.sh`. `startedAt` in `/api/health` is the
reliable proof that a deploy took effect.

---

## 11. Reading `/api/health`

| Field | Healthy | If not |
|---|---|---|
| `startedAt` | newer than your last deploy | the restart did not happen |
| `sheetsQuotaLock.active` | usually false; briefly true is normal | true for many minutes: something is hammering Google |
| `lastSyncCycle.sheetsRead` vs `sheetsDue` | equal, or close | 0 of N means Sheet to Mongo is not running |
| `lastSyncCycle.failures` | empty | the text names the sheet and the reason |
| `outbox.owed` | small | growing: writes are piling up for Sheets |
| `outbox.oldestMinutes` / `overSla` | under 30 / 0 | a user's write is late reaching the Sheet |

## 12. Symptom to cause

| Symptom | Look at |
|---|---|
| Saved in the app, not in the Sheet | `outbox.owed`, `Sync Status` page, outbox entry `lastError` |
| Edited in the Sheet, not in the app | `lastSyncCycle`, mirror `__meta__.updatedAt`, is the outbox holding that sheet |
| A new form silently loses data | is its `kind` in `outboxRegistry.js` on the replaying server |
| Quota errors every few minutes | journal: `[SHEETS] Quota hit on <label>` - the label names the caller |
| Uploaded file missing from a cell | did the upload send an attach target; `_pending_uploads` |
