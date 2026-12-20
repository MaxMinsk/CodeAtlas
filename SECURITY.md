# Reporting a security concern

Please keep sensitive details out of issues, pull requests and build logs.

Use [GitHub private vulnerability reporting](https://github.com/MaxMinsk/CodeAtlas/security/advisories/new) when available. If the form is unavailable, ask the maintainer [@MaxMinsk](https://github.com/MaxMinsk) for a private channel through your existing project contact. A public request for contact should contain no details of the issue.

Include the CodeAtlas version, operating system, architecture, affected feature and what happened. If possible use Starfall or a small synthetic repository to describe the behavior. Share the minimum information needed to reproduce it privately.

## Diagnostic data

**Save diagnostics ZIP…** writes a local file. Review the archive before sharing. Start with a redacted excerpt of `summary.txt`. Remove names, file paths, remote URLs, repository and account identifiers, branch names, commit IDs and source fragments. Never attach credentials, session identifiers, signing material, unreviewed logs, snapshot caches or private Unity assemblies.

CodeAtlas reads local Git objects and can fetch remote data when configured. Keep its local backend on the loopback interface. Treat cached source like the original repository. For local experiments use `--offline --no-cache` and synthetic input.
