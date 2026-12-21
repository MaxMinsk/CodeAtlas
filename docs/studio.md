# CodeAtlas as a shared studio service

[Russian version](studio.ru.md)

This is a design proposal. Today's backend runs on loopback for one local user. Desktop account selection is process state and cannot isolate multiple users. Keep the current backend local.

## Developer workflow

1. Open an internal link and sign in with GitHub. Return to the requested repository, PR, revision and line after authorization.
2. Show only accessible repositories. Open the last ready develop snapshot by default and allow readers to finish a diff while its replacement builds.
3. Load Git text and discussions immediately. Show progress when the selected SHA still needs a semantic index.
4. Show the posting account on each draft. Require an explicit action to publish and recheck the line if the head changes.

## Access boundaries

| Component | Responsibility | Lifetime |
| --- | --- | --- |
| Browser | Session cookie, view state and tab drafts | Until sign-out or expiration |
| Web app | Check membership and repository access, act for the signed-in reviewer | Per request |
| Worker | Read authorized Git objects and PR metadata | Per job |
| Index storage | Partition by installation, repository, analysis profile and SHA | Until eviction or revocation |

Use a GitHub App. Workers should use read-only installation access for permitted repositories. Comments require user authorization with pull request write access. Check the actor, repository, head and target before sending. Keep user identity keyed by stable GitHub user ID.

Check permissions before every cache lookup, including search, blame and diagnostics. Limit revisions to permitted refs and PRs. Reevaluate old links and queued jobs on branch deletion or installation removal. Knowing a SHA should never grant access.

Use HTTPS, server-managed sessions, Secure, HttpOnly and SameSite cookies and CSRF protection. Keep credentials on the server and out of URLs and logs. Exclude local account selection, shell-based user login and keychain access from the network deployment. Keep `LocalReviewAccounts` confined to local mode.

## Shared index lifecycle

Start with one ASP.NET Core application, a durable job queue and separate Git mirrors. Keep partial results private until ready.

1. Validate signed push and PR events using the original request body. Deduplicate deliveries and reconcile periodically to catch missed events.
2. Fetch into a dedicated mirror and verify the resulting SHA. Avoid executing repository code, build scripts or third-party analyzers. Use approved reference packs for Unity.
3. Coalesce requests by installation, repository, SHA and profile. Include the base snapshot ID in the key for a delta.
4. Reuse unchanged assemblies on develop. Store each review delta directly against its base. Keep the previous readable base and delta together during replacement.
5. Publish the ready pointer atomically only while its target still matches. A late result may serve an authorized pinned SHA without replacing a newer branch revision.

## Pilot and acceptance tests

1. **Read-only pilot** with one repository and two users with different access. Test direct links, cached search and revocation.
2. **Updates** with duplicate, missing or reordered events, a PR force-push and restart during indexing. Ten readers of the same PR should share one build.
3. **Comments** with two independent accounts. Verify attribution, stale drafts after a push and revoked access before enabling writes more widely.
4. **Scale** by measuring queue age, time to ready for develop and PRs, assembly reuse, storage, memory and request latency. Keep source and personal data out of telemetry.
