# Production Compose file identity for existing data services

Proposed on 2026-12-31 for [implementation PR #7805](https://github.com/zensgit/metasheet2/pull/7805).
This decision requires independent review before the implementation can merge.
It grants no permission to publish images, change a running service or open a deployment window.

## Problem

The [production workflow](../../.github/workflows/docker-build.yml) checks the Compose
project, working directory, service and file labels before stopping an application.
The previous file check requires all four containers to list only the application
file. Maintenance can leave the two data services with an additional generated
definition. A synthetic reproduction of this layout exits with 70 even when the
application labels and the data service pair agree with their respective inputs.

## Proposed decision

Keep the current project, directory, service and one-off checks. Accept only
the following ordered file lists. The same absolute base path must occur in
every list.

| Service | Original layout | Maintained layout |
| --- | --- | --- |
| Backend and web | Base | Base |
| PostgreSQL and Redis | Base | Base followed by one identical generated production override |

For the maintained layout, check the canonical production maintenance location,
owner and file modes. Both input files must be nonempty, regular and singly linked.
Check the PostgreSQL raw environment override in the generated template.
Compare the Redis command, health test and read-only bind with the running
Redis container.
Treat Compose dollar escaping as a rendering step. Do not read the contents of
either credential input or evaluate the override.

Compare file lists and definition identity again immediately before the deploy
drill exits or the stop phase begins. Refuse with 70 on mismatch. Application
commands continue to use the base file alone. Recovery must verify the base
path against the digest in the private run metadata and check the tracked file
against the approved revision. The digest covers the path string only.

## Alternatives and limits

Recreating the data services solely to rewrite their labels would introduce a
separate interruption and storage risk. Accepting arbitrary additional files
would admit layouts that the window cannot validate.

The check cannot establish which values PostgreSQL loaded, verify the contents
of a bind mount or prevent changes after the final read. Keep maintenance and
deployment separate. If the generator changes, review the new format and add
matching synthetic fixtures before allowing it. Keep host details private.

## Acceptance and rollback

- Exercise both layouts and reject an application override, reordered or unequal
  lists, a different environment, unsafe file metadata and a writable Redis bind.
- Demonstrate that changing a definition during preflight blocks the drill and
  the normal path before any service stop. Removing the final check must make
  the drift regression fail.
- Confirm the real layout using an authorized read-only check before any release.
  Capacity, backup restoration, migration scope, host checks and operator approval
  remain independent release requirements.
- Reverting the implementation restores the previous single-file check. For a
  window already in progress, follow the recorded phase and the
  [production recovery runbook](../deployment/production-deploy-window-runbook.md)
  before changing the version or restarting services.
