<img src="desktop/icons/128x128.png" width="72" alt="CodeAtlas logo">

# CodeAtlas

Read C# code, follow calls across Unity assemblies and review GitHub pull requests without changing your checkout. **Code** shows a committed Git revision. **Changes** indexes local edits separately for review.

[Windows x64](https://github.com/MaxMinsk/CodeAtlas/releases/latest/download/CodeAtlas-windows-x64.exe) · [macOS Apple Silicon](https://github.com/MaxMinsk/CodeAtlas/releases/latest/download/CodeAtlas-macos-arm64.dmg) · [All releases](https://github.com/MaxMinsk/CodeAtlas/releases) · [Roadmap](roadmap.md)

![CodeAtlas showing the Starfall demo](docs/starfall.png)

## Open a project

1. Install Git and download CodeAtlas above. On macOS drag CodeAtlas into Applications. On Windows run the installer. The desktop app includes .NET. Downloads are public.
2. In **Projects**, choose **Open folder** or **Clone from GitHub**. Use **Open Code on** to follow the current checkout (`HEAD`) or pin a revision such as `origin/develop`.
3. For Unity, select **Unity project**. Start with **Unity references folder** empty. Click **Open project** and start browsing while the backend builds the index.

| Task | Where to start |
| --- | --- |
| Find a file or symbol | Ctrl/⌘ K searches the current revision. Ctrl/⌘ F searches the current file or diff. |
| Follow a method call | Hover for return types. Ctrl/⌘ click jumps to a declaration. Alt/Option click lists usages. |
| Review a PR | Choose **Pull requests**, filter by author and select a PR or one of its commits. Once **Symbols ready** appears, navigate from the head side of the diff. |
| Review local edits | Open **Changes**, check **Impact** and use [Copy for agent](docs/git.md#local-review) to share comments. Choose **Mark reviewed** to [compare the next round](docs/git.md#review-another-round). |
| Update the checkout | In **Code**, select the checked-out branch and use [Pull](docs/git.md#pull-the-current-branch) to confirm a fast-forward. |
| Use a coding agent | Install the [Codex skill](docs/agent.md#install-the-codex-skill) from **Desktop settings → Agent settings** or [run the CLI](docs/agent.md#inspect-work-in-progress). Navigation uses a ready HEAD index. On request, use [`atlas agent check --table`](docs/agent.md#one-final-check) to review changed declarations, callers and candidate tests. |
| Investigate missing references | Open **Backend statistics → Index health** to filter diagnostics. **Agent activity** shows recent graph queries and timings. |
| Discuss code locally | Right-click a line in **Code** → **Add local comment**. Open a gutter marker to reply or revisit a [local discussion](docs/git.md#local-review). |
| Review a GitHub PR | Open the full PR → **Review** → **Approve** or **Request changes**. Verify the account and revision before sending. |
| Comment on a line | Click **+**, check **Posting as**, then **Publish to GitHub**. This sends the comment to GitHub. |
| Compare file versions | Open **History**, then select **From** and **To**. Open **Blame** for individual lines. |
| Explore dependencies | Open **Assemblies**. Search can reveal a hidden assembly. Edit hidden prefixes under **Project settings → Assemblies**. |
| Read docs | Open Markdown in **Preview** for diagrams, images and repository links. |

## Try the demo from source

Install Git and the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0) matching [global.json](global.json). From the repository root run

```sh
dotnet run -c Release --no-launch-profile
```

Open [localhost](http://127.0.0.1:5187/) and explore the bundled [Starfall sample](Sample/Starfall.Core). Open `DamageService.cs` and find usages of `ApplyDamage`. Stop the process with Ctrl+C. Node.js and Rust are only needed for frontend tooling and desktop development.

To read another local clone, replace the path and ref in this command. Omit `--unity` for plain C#.

```sh
dotnet run -c Release --no-launch-profile -- --repo "/path/to/game" --ref HEAD --unity --offline
```

## What gets indexed

- Roslyn builds the semantic graph locally. CodeAtlas reconstructs Unity assemblies from Git, including `.asmdef` and `.asmref`. Opening Unity first is optional. Missing SDKs, generated code, packages, DLLs or compiler defines can leave references unresolved. Check **Backend statistics → Unity** and supply matching local references if available.
- The branch selector changes the snapshot you read. It does not check out a branch. Remote-tracking refs reflect the last fetch. Use `--offline` for local browsing.
- Cache files may contain project source. The default cache is under `%LOCALAPPDATA%\CodeAtlas` on Windows and `~/Library/Caches/CodeAtlas` on macOS. Use `--cache-dir` or `--no-cache` on the command line. The review delta budget is separate from branch snapshots and Git objects.
- GitHub features use your configured access. Choose the review account under **Project settings → Git & GitHub**. The update account is separate under **Desktop settings → Updates**. Close project windows before installing a signed update.

## Help and development

[Build and test](CONTRIBUTING.md) · [Performance](docs/performance.md) · [Report a sensitive issue](SECURITY.md) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [MIT license](LICENSE)

For troubleshooting choose **Save diagnostics ZIP…** in Project or Desktop settings before exiting. The archive is saved locally. Review `summary.txt` before sharing any excerpt.

Explore [desktop settings](docs/desktop.md), [Git and code review](docs/git.md), [Unity and caching](docs/indexing.md), [developer tooling](docs/development.md), [distribution](desktop/DISTRIBUTION.md) and [the team service proposal](docs/studio.md). Each guide links to a Russian edition.
