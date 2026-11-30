# JGates: project services

Some checks need something running: a database for the integration tests, the application itself for the end-to-end tests (Playwright), the API contract (Schemathesis), the dynamic security scan (ZAP) and the migration checks. JGates starts those **services** from your own Docker Compose files, only for the validation, on an isolated network, and shuts them down at the end. Compose files are for services: they never install a tool (the tools come from the [tools image](getting-started.en.md) or from [your own image](extension.en.md)).

A project without a Compose file still gets the checks that need no running service. An optional runtime check with an unavailable target reports the reason and offers to set up services. A required runtime check with an unavailable target blocks the plan from starting.

## What JGates detects

Discovery reads the compose files (`compose.yaml`, `compose.yml`, `docker-compose.yaml`, `docker-compose.yml` and the `compose.*.yaml` overrides) as plain YAML, without running anything: service names, image or build, ports, healthchecks and profiles. It suggests a role from the evidence: a `postgres`, `mysql`, `mongo` or `redis` image is a dependency, and a service built from the project's own Dockerfile that publishes an HTTP port is the application under test.

It also flags the settings that reach your machine, so the review can show them before anything starts:

- a bind mount of a host folder;
- `privileged: true`;
- `network_mode: host`;
- `pid: host`;
- a device mapping;
- `cap_add`.

## Configure

In the interface, open **Project > Rules and configuration**, then **Services** (`#/config/services`). The screen lists the Compose files in override order, the services and their roles, the application under test, and effects on your machine. **Test start-up** starts the listed services in an isolated project and reports the logs and whether cleanup succeeded. **Preview changes** shows changes to `jgates.yml` and any affected tool settings. Save requires the reviewed files to have the same revisions. The wizard offers service configuration in its Project step.

By hand, the section is optional and lives in `jgates.yml`:

```yaml
services:
  compose: [compose.yaml, compose.test.yaml]   # files, in order
  profiles: [test]                              # compose profiles to activate
  start: [db, api]                              # services to start; default: those the checks need
  target:                                       # the application under test
    service: api
    port: 8000
    path: /
    health: /health
  build: forbid                                 # allow | forbid (default forbid)
  writableBinds: []                             # services allowed to write to the project folder
  allowHostEffects: []                          # effects a governed run accepts
  timeoutSeconds: 120                           # wait for healthchecks and for the health path
```

A runtime check can name its target as `service:<name>:<port>` (with an optional path) instead of a URL: `service:api:8000` or `service:api:8000/v1`. The `target` setting of the ZAP, Schemathesis and Playwright instances accepts it, and JGates resolves it on the run's own network (`http://api:8000`). A mistyped target is reported, never taken for a URL.

Omit `compose` to discover files automatically. A list uses the files in the given order, and `compose: []` selects no files. Omit `start` to let JGates choose from the application and check targets, or from services in the active Compose configuration when there are no named targets. A nonempty list starts the named services and their dependencies. `start: []` starts none.

Changing only other settings in the form keeps the saved selection modes. Editing the files saves their explicit order. Editing the roles saves the selected service roots.

When upgrading an existing `jgates.yml`, remove `compose: []` if it relied on automatic discovery. If `start: []` previously started all eligible services, remove it to use automatic selection. To keep starting the same set even when a check names a target, list the desired services explicitly.

## What happens in a run

1. Before the first step that needs services, JGates starts the selected services with `docker compose` under a project of its own (`jgates-<workspace>-<run>`), with its labels added through an override file that lives in the run folder, never in your project.
2. Compose builds an image only with `build: allow`; the review then says how many images will be built from your Dockerfiles (that runs the project's Dockerfile).
3. The steps that need services join the run's internal network and reach them by name. Ports are not published to your machine, so a run never collides with the stack you are running.
4. JGates waits for the compose healthchecks and for the `health` path of the target. If they do not answer within the time limit, the dependent steps are `incomplete` with the reason `SERVICES_NOT_READY` and the logs of the services are attached.
5. At the end, including on cancellation and failure, JGates attempts to remove the run's Compose project and its volumes. A container engine failure can leave resources behind.

The run network also connects consumers to services that declare named networks. The Compose override retains the declared networks and adds the shared network. Unsupported network topology is reported for the checks that need those services. An unavailable target blocks a required runtime check before execution.

Cancellation stops the startup client before teardown and waits for cleanup. A failed teardown keeps the Compose project registered for retry. The cleanup report names the project and any remaining failure.

## Effects on your machine

- **The review lists every effect** before the first run with services. In local mode JGates asks for your confirmation once, and again only when the compose selection changes.
- **The project stays untouched.** A bind mount of a folder inside the project (the common `.:/app` of development files) is redefined read-only in the override file. A service that fails because it needs to write there is reported with that reason; you can opt in with `writableBinds: [api]`, which is recorded in `jgates.yml` and shown in every later review.
- **Compose reads `.env`** from the project folder as usual (the only read of the host that compose performs); JGates copies it nowhere.
- **Services run with your engine like any compose stack:** JGates adds no privilege.
- **Governed mode** (`jgates ci`) is stricter: it refuses a host bind mount, a privileged service and the other effects unless the policy lists them in `services.allowHostEffects` (the values are `bind-mount`, `privileged`, `network-host`, `pid-host`, `device` and `cap-add`), and it never accepts `writableBinds`. See [CI](ci.en.md).

## Problems

- `SERVICES_REQUIRED`: a selected check needs a service and none is configured. Open the Services screen and choose the compose files and the application under test.
- `SERVICES_NOT_READY`: the services did not become healthy in time. Read the attached logs; raise `timeoutSeconds` if the application is only slow to start.

Both appear, with the others, in the [list of reasons](troubleshooting.en.md#reason-codes).
