# Local service on the development Mac

Design for the test installation with one coordinator per configured repository. See [PRD](PRD.md) JB-01, JB-03, JB-27 and JB-30. The existing AM32 route supplies HTTPS for this test.

```mermaid
flowchart LR
    GitHub -->|HTTPS| AM32[Existing test route]
    AM32 -->|Reverse SSH forwarding| Mac[Mac loopback]
    Mac --> Receiver[Ubuntu container]
    Receiver -->|Verified issue event| JAM
    Agent[macOS user LaunchAgent] -->|Starts Docker Desktop at login| Docker[Docker Engine]
    Docker -->|Restarts the service process| Receiver
    Agent -->|Supervises the test tunnel| AM32
```

## Container

Keep the interactive Compose service for existing experiment commands. Add a dedicated service using the same Ubuntu 22.04 image, running as the existing jam user with an init process and a Docker restart policy. Run `node dist/src/webhook-service.js` as the foreground application. Publish port 19739 on host IPv4 loopback. Use the existing Claude subscription directory with read/write access for credential renewal. Persist SQLite WAL and checkpoints on a named Docker volume writable by UID 1000. Use Node.js 22.13 or later and keep the service working directory stable. An exclusive kernel lock on the state volume prevents a second service from taking ownership of the configured topics. Managed interactive Claude and the service additionally lock the same credential directory before starting so that refresh and session writes have one writer. Supply the webhook signing secret from a private host file and mount the GitHub App private key read-only at its own path. Set the allowed repositories and installations in local configuration. The service shares the existing subscription directory and container home with the managed interactive command. The process runs with the restricted Claude configuration described in [signed intake](WEBHOOK-LEO.md). A third-party process that opens the same profile directly can bypass the advisory lock; use a separate profile for concurrent sessions. SSH credentials and the Docker socket stay on the host.

`GET /health` reports receiver readiness. `POST /github` accepts signed deliveries for the configured installation. The receiver owns durable intake and the handoff to JAM. A successfully started container alone does not establish successful intake or handoff.

## Login and recovery

A per-user macOS LaunchAgent opens Docker Desktop at login, waits for the engine, starts the installed service, then maintains the outbound SSH connection with keepalives and throttled retry for this test route. Docker recovers the receiver if its process exits. The LaunchAgent reconnects a dropped tunnel; existing SSH host-key and user-agent checks remain enabled. An encrypted key may require the operator to unlock it after login. Key material stays with the user's SSH agent. LaunchAgent state is installed outside the checkout so background startup does not need to read the user's Documents folder. This Mac recipe starts after user login; an unattended Linux boot installation is a separate case.

The install operation prepares the image and validates configuration before switching the endpoint. Use a separate Compose project with a temporary volume and loopback port for staged startup and health only, without signed events. Release its credential lock and remove the temporary volume before live startup. For an upgrade, first build and test the image without the operator profile. After stopping the old writer, verify the real journal and recorded session identity on the persistent volume. Record the old receiver and tunnel identities, stop only this test route during cutover, and refuse to take over an occupied remote socket. Remove a stale private socket only after checking that connection is refused. An occupied socket may remain live while the remote SSH server detects a network partition. The LaunchAgent backs off and waits for the previous forward to disappear; investigate a prolonged conflict on the test host. The dedicated proxy passes the original signed bytes and accepts bodies up to the receiver limit of 2 MiB. If verification fails, restore the previous tested route. Keep the existing GitHub App address and signing key. Keep machine names, signing material and local route recipes outside tracked project files.

## Acceptance

1. Build the image, retain interactive experiment behavior, and verify the service's readiness on loopback.
2. Install and bootstrap the per-user LaunchAgent. Verify the route using public HTTPS with certificate validation, then create or redeliver an issue event in the private test repository.
3. Terminate the container's foreground process, verify that Docker restarts it, and confirm previously acknowledged state survives. Replay the same delivery to check deduplication at the receiver.
4. Interrupt the SSH process, verify the LaunchAgent reconnects, and test the public health endpoint again. Preserve other SSH connections and services on AM32.
5. Verify the installed login configuration and document which restarts were exercised. A login or reboot test requires an actual login or reboot. Stop and uninstall instructions preserve application data and credentials.

## Install and operate

### GitHub App ownership and visibility

Each self-hosted JAM-Bot operator registers and configures their own GitHub App. Downloading this MIT-licensed repository does not grant access to the maintainers' App, private keys, installations or running service.

For a personal installation, keep the App **private**. It can then be installed only on its owning account. Choose **public** only when intentionally allowing installation on other accounts; repository access still requires the installing person's appropriate GitHub permissions. Public visibility does not by itself authorize an installation in the JAM-Bot service. Keep the service's allowed installations/accounts aligned with the intended operator scope.

Before connecting the first project:

1. Register the operator-owned GitHub App in GitHub Developer settings. Check its visibility under **Advanced**: a **Make public** button means it is currently private. GitHub may request another sign-in confirmation before showing this page. Do not change visibility merely to complete setup.
2. Configure the reachable HTTPS webhook URL ending in `/github`, enable webhook delivery, and use the same signing secret in GitHub and the receiver's protected secret file. Subscribe to **Issues**, **Issue comment**, **Installation**, and **Installation repositories** events as exposed by GitHub; installation lifecycle events are supplied by GitHub rather than necessarily appearing as selectable subscriptions.
3. Configure the App permissions required by the enabled workflow, generate its private key, and provision the App ID and protected key path in the receiver configuration below. Project discovery requires Metadata read and Issues write; development publication needs the additional permissions documented by its selected host recipe.
4. Install the App on the owning account and grant only the intended repositories. Check **Advanced → Recent Deliveries** to verify that GitHub delivered a signed event and the receiver accepted it. A delivery receipt alone does not prove that a task completed.
5. Verify the project through authenticated management discovery. Confirm that its directory and coordinator were registered before starting work. On access removal and restoration, verify that the same project state is reused.

Keep App keys, signing secrets and management owner tokens outside Git. Public HTTPS ingress, signature verification and authenticated management are required independently of App visibility. See the [owner management guide](MANAGEMENT.md) for client connection and project discovery, and the [Linux installation guide](LINUX-SERVICE.md) for an unattended host.

The management runner installer creates the private server identity, owner credential and deployment catalog. Set the allowed public authority in `JAM_MANAGEMENT_HOSTS`. For a fresh installation, omit the three repository/installation binding variables to start management with an empty list. Keep the GitHub App credentials and webhook signing secret configured. See [host deployment recipes](ENVIRONMENT-RUNNER.md).

On the Mac, start Docker Desktop, prepare the writable Claude subscription and container home as described in the README, and provide a private Compose environment file. Use absolute paths outside Documents for files read by the running service. The signing secret file must contain the same secret already configured in the GitHub App. Keep the secret and environment file outside Git.

```dotenv
JAM_REPOSITORY=OWNER/REPO
JAM_REPOSITORY_ID=REPOSITORY_NUMERIC_ID
JAM_INSTALLATION_ID=APP_INSTALLATION_NUMERIC_ID
JAM_WEBHOOK_SECRET_PATH=/absolute/private/path/to/webhook-secret
JAM_GITHUB_APP_ID=APP_NUMERIC_ID
JAM_GITHUB_APP_KEY_PATH=/absolute/private/path/to/app.pem
JAM_ADDITIONAL_TOPICS='[{"repository":"OWNER/SECOND","repoId":12345,"installation":67890}]'
```

Keep the private key outside the repository with mode 0600 and supply its path to Compose. Compose mounts it read-only at `/run/secrets/app-key`. The operator CLI selects a journal with `JAM_REVIEW_REPOSITORY=OWNER/SECOND` in the service container. Without a selector it inspects the primary topic.

The additional topics list is optional. Each entry selects a repository already granted to the App installation. GitHub's repository access settings and the local allowlist must both contain it. Keep the existing primary repository in place when adding a topic so its stored journal and coordinator session remain bound to the same project. Each additional topic gets its own journal and working directory on the existing volume.

First provision the [management host and verifier](MANAGEMENT.md#install-on-a-docker-host), then run `scripts/macos/install-service.sh /absolute/path/to/service.env` from the checkout. For this private Mac test, pass the executable local tunnel recipe as a second argument. The installer builds the Ubuntu image and installs the launch files under the user's Library. The Mac-specific hostname and SSH setup live in the Git-ignored local runbook. The service occupies the profile until stopped. Configure a separate subscription directory and home for concurrent interactive experiments.

Use `launchctl print gui/$(id -u)/local.jam-bot.service` for login job status. Receiver logs are available with `docker compose --env-file service.env -f compose.service.yaml logs --tail 50` from `~/Library/Application Support/JAM-Bot`. Launch and tunnel errors are written to `~/Library/Logs/JAM-Bot/service.log`. Inspect health with `curl -fsS http://127.0.0.1:19739/health`. A locked SSH identity or expired Claude login needs the operator's attention.

To stop background work, boot out the login job, then stop the receiver:

```sh
launchctl bootout "gui/$(id -u)/local.jam-bot.service"
cd "$HOME/Library/Application Support/JAM-Bot"
docker compose --env-file service.env -f compose.service.yaml down
```

The named data volume survives this sequence. For an upgrade, rerun the installer from the updated checkout. To resume the existing installation, run `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.jam-bot.service.plist"`. To uninstall after stopping, remove that plist and the installed scripts. Disable the test webhook and retire its remote route when the test is finished. Keep the private environment, signing secret and state volume if needed for recovery.

## Verified locally

On this Mac, the initial cutover passed a staged health check, then the installed Ubuntu receiver answered through the existing public TLS endpoint. Killing the Node process caused Docker to restart the receiver; the persisted coordinator session ID remained intact. Terminating the SSH job caused launchd to restore the tunnel and public health. A second container using the same profile failed to acquire the credential lock. A second tunnel refused the active Unix socket, and a disposable stale socket with a refused connection was safely removed on the gateway. The login job was installed and bootstrapped in the active user session; a physical reboot remains untested.

## Local development publisher

The development profile builds one feature branch and worktree per approved issue in the topic's persistent state. It reads available project values and the approved files, asks the architect for the English specification, and waits for the specification attachment on the original issue. The developer returns file contents over the native teammate mailbox. The supervisor applies only the approved paths. Assignment and consultation cards return their native role's answer without changing Git.

For the Mac test recipe, install the local publisher for the single private development repository. Docker Desktop and the signed-in GitHub CLI must already have access.

```sh
scripts/macos/install-profile-broker.sh OWNER/REPOSITORY jam-bot-local-service:latest
```

Before updating an existing publisher, let any claimed Git or adviser request finish, then unload the scan trigger with `launchctl bootout "gui/$(id -u)/local.jam-bot.profile-broker"`. Reconcile any interrupted publication before running the installer. The installer checks that the label is unloaded before replacing files and loads it on success.

The publisher supplies a Git bundle for the current dev revision, falling back to the repository default branch when dev does not yet exist. Node tests in tracked `tests/**/*.test.{ts,js,mts,mjs,cts,cjs}` run inside a disposable offline Ubuntu container with a read-only checkout, limited CPU, memory and process count. The container receives no host credentials, Docker socket or writable source mount. This recipe requires Node's built-in test runner and permits TypeScript supported by the installed Node runtime. A project requiring another runner needs a corresponding profile.

Set `JAM_DEFAULT_CLASS` for the primary repository or `defaultClass` on an additional topic. The default is `development`. Optional `Class:` and `Files:` lines at the start of a Task describe an override and specific writable paths. An explicitly selected class label also selects a profile. JAM-Bot sets one current status label. A development Task without explicit paths receives a plan and a request for a linked Task with the file scope.

The integration queue keeps feature revisions separate from the candidate. The integrator reviews the combined diff and full test report. Before updating dev the local publisher rechecks the original Task type, issue author, approving actor, locked scope, and the current write access of both people. It verifies approved file paths in every new commit, the exact remote base, and complete tests on the candidate SHA. It writes with an explicit Git lease through the host's existing login. The tested repository is selected in the publisher's private configuration. The App permissions remain unchanged. Successful publication closes the included work cards and removes clean task worktrees and local feature refs. An ambiguous publication or changed branch requires reconciliation against the recorded candidate and current dev.

The service and publisher share a private file exchange under `~/.jam-bot/profile-exchange`. Each command uses a fresh UUID directory; results and repository bundles are removed after the receiver has read the reply. Interrupted exchanges remain available for inspection. The launch job is `local.jam-bot.profile-broker` and the host log is `~/Library/Logs/JAM-Bot/profile-broker.log`. To retire the publisher, boot out its LaunchAgent and remove its plist from the user's Library.

If the integrator rejected a candidate because its test evidence was incomplete, correct the verifier or runner first. To retry an unchanged failed batch, run `node dist/src/webhook-service.js review retry-integration BATCH_ID 'REASON' OPERATOR` in the service container with the appropriate `JAM_REVIEW_REPOSITORY`. The retry is recorded; the queue checks that no other batch is active and no member has a replacement revision. All candidate tests, authorization checks and the integrator decision run again.

### Calculator candidate browser check

For the calculator's `typescript-build` recipe, build `docker build -t jam-calculator-smoke:local scripts/calculator-smoke` and set its private publisher catalog entry's `calculatorBrowserImage` to the local image ID from `docker image inspect --format '{{.Id}}' jam-calculator-smoke:local`. The publisher includes the Chromium result and candidate SHA in the ordinary validation log. A failed preview prevents publication. Each invocation uses a fresh offline container and profile. The trusted driver receives the committed HTML and arithmetic module through standard input, transpiles the module and serves both in memory. It exercises keyboard calculation, invalid input, responsive dragon regions, horizontal overflow and control hit testing at three widths. Only opt this recipe in for the dragon calculator. After deployment, check the actual server and its released SHA separately.

For a calculator card with specific acceptance requirements, map the approved issue number in the same private project entry, for example `"calculatorSpecCards":{"dragons":21,"reset":22}`. The publisher selects these checks after verifying the work card and its approved scope. The dragon check exercises eleven layout widths, high-DPI animated poses, lighting and geometry, reduced motion and rendering failures. The reset check exercises keyboard reset after valid and invalid input, the initial value and result, and focus restoration.

### Publisher request recovery

A checkout seed, candidate test, integration publication or consultant request carries a persistent identity derived from its approved inputs and operation scope. The receiver prepares files privately and exposes a whole request directory atomically. Following a process restart, it reattaches to the original request, including adviser progress, and saves the confirmed response before removing the exchange files. A fresh integration seed reads current remote state. A repository can retry checkout after its publisher is registered.

Following a publisher restart, a complete staged response can be recovered directly. A claimed publication can also be confirmed against the remote branch at its exact revision. An unresolved claim retains its identifier and evidence for reconciliation. Healthy development deployment receipts bind the actual revision, image, endpoint and verification time to the original integration's issue numbers. The receiver announces deployment through its normal issue timeline after matching the integrated revision for each issue.

### Starting a Task from a trusted owner conversation

The single-owner management endpoint can create a native GitHub Task on behalf of its linked human. A machine operator binds the management credential to that person's authenticated GitHub CLI account using a private mode-0600 file at `~/.jam-bot/management/task-owner.json`. Supply the verified numeric GitHub `userId`, exact `login` and an array of permitted numeric `repoIds`. Configure this delegation only for a credential used exclusively by that owner. The GitHub CLI session stays on the host. Workers have no access to the management bearer or that session.

Use `task_authority` on the selected server and repository to check the linked GitHub account and current write permission. After an explicit human request approving the described work, call `task_create` with the same server ID, repository ID, a fresh request UUID, English title and body. A `Class: consultation` header selects advice. The host posts under the verified human identity. The resulting native Task goes through normal webhook admission, authorization and locking. Repeating the same call with the same ID returns the original card. Reusing the ID for different work fails. If GitHub's response was lost, a retry checks for the exact human-authored Task and receipt marker. An unresolved attempt remains pending for reconciliation.
