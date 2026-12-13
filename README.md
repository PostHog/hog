<p align="center">
  <img src=".github/assets/hog.png" width="180" alt="A hedgehog in an orange cap, typing on a laptop">
</p>

<h1 align="center">hog</h1>

<p align="center">
  <b>PostHog, from the command line.</b><br>
  Install PostHog in your app with one command, then use PostHog without a browser.<br>
  You, your coding agent and your CI use the same tool.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/hog"><img src="https://img.shields.io/npm/v/hog?color=1d4aff&label=hog" alt="npm version"></a>
  <a href="https://github.com/PostHog/hog/releases"><img src="https://img.shields.io/github/v/release/PostHog/hog?color=f54e00" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/PostHog/hog?color=f9bd2b" alt="MIT license"></a>
</p>

<p align="center">
  <img src=".github/assets/hog-setup.gif" alt="hog setup starts the Wizard for a person at a terminal, and gives a coding agent its next step as JSON">
</p>

```text
HOG(1)                          PostHog Manual                          HOG(1)
```

## NAME

**hog** - PostHog, from the command line

## SYNOPSIS

```text
hog [options] <command> [args...]
```

## INSTALL

```bash
curl -fsSL https://releases.posthog.com/hog/install.sh | sh    # macOS and Linux
irm https://releases.posthog.com/hog/install.ps1 | iex         # Windows PowerShell
brew install posthog/tap/hog                                   # Homebrew
npm install -g hog                                             # or pnpm add -g, bun add -g
npx hog setup                                                  # run it once without installing
```

Or give your coding agent this prompt:

```text
Set up PostHog with https://posthog.com/install.sh
```

`hog upgrade` updates hog however you installed it, and `hog upgrade --channel beta` follows prereleases. hog never updates itself on its own.

### Shell completion

`hog completion <shell>` prints a script that completes commands, options and their values when you press Tab. Homebrew installs it for you. Otherwise, save it once:

```bash
echo 'eval "$(hog completion bash)"' >> ~/.bashrc            # bash
hog completion zsh > "${fpath[1]}/_hog"                     # zsh, or eval it in ~/.zshrc after compinit
hog completion fish > ~/.config/fish/completions/hog.fish   # fish
```

## DESCRIPTION

**hog** does two jobs.

**It installs PostHog in your app.** `hog setup` starts in a folder without PostHog and stops when PostHog receives events from your app. Your agent writes the code. You click one button in a browser.

**Then it lets you use PostHog without the PostHog app.** Run SQL against your data, call any tool in the PostHog MCP catalog, upload source maps from CI, keep endpoints in git, and generate typed SDKs from your events.

hog finds out who runs it and changes its output to match. A person at a terminal gets tables and color. An agent, a pipe or a script gets JSON. The exit code says what happened, so nobody has to read an error message to know the result.

hog replaces `posthog-cli`. The [migration guide](https://posthog.com/docs/cli/migrating) moves a repository over.

## SETUP

```bash
hog setup           # do the next step
hog setup status    # show where the setup stands, and change nothing
```

`hog setup` does the current step, keeps going through every step that needs nobody, and stops at the first one that needs a person or an agent. After each step, the agent runs `hog setup` again.

| Step        | Who   | What happens                                                           |
| ----------- | ----- | ---------------------------------------------------------------------- |
| `purpose`   | agent | Works out what the project uses PostHog for, and picks the products    |
| `login`     | you   | Approve the login in the browser. New users can sign up there          |
| `project`   | hog   | Names the project in `posthog.json` and turns on the products picked   |
| `agents-md` | hog   | Leaves a note in `AGENTS.md`, so a later session continues the setup   |
| `install`   | agent | Installs the PostHog SDK, following the PostHog skills hog serves      |
| `review`    | agent | Checks its changes against the rules                                   |
| `verify`    | hog   | Waits for the first events to arrive                                   |
| `sources`   | hog   | Finds tools whose data PostHog can import, such as Stripe or Supabase  |
| `products`  | agent | Offers the other PostHog products, and the skills that help with them  |
| `mcp`       | hog   | Checks whether your agent has PostHog's MCP server                     |
| `connected` | you   | You get a summary, with a link for each data source to connect         |

A person at a terminal gets the Wizard, PostHog's setup agent, instead. `hog wizard`, `hog install` and `hog init` are other names for `hog setup`.

## COMMANDS

| Command                                     | What it does                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------------ |
| **Set up**                                  |                                                                                      |
| `hog setup`                                 | Installs PostHog in this folder, from nothing to events arriving                     |
| `hog auth login`, `status`, `add`, `logout` | Log in through the browser, see whose key hog uses, add scopes, log out              |
| `hog ci setup`                              | Lets this repository's CI jobs use their OIDC token, with no stored key              |
| **Ask your data**                           |                                                                                      |
| `hog query run <query>`                     | Runs a HogQL query. Agents get the columns, the rows and `hasMore` as JSON           |
| `hog query check <query>`                   | Checks a query without running it                                                    |
| `hog api search`, `info`, `call <tool>`     | Find any PostHog MCP tool, see the input it takes, and call it                       |
| **Ship**                                    |                                                                                      |
| `hog error-tracking process [paths...]`     | Uploads source maps and debug symbols for readable stack traces. `hog et` for short  |
| `hog endpoints pull`, `diff`, `push`        | Keep endpoints as YAML files in git                                                  |
| `hog schema pull`                           | Generates a typed SDK (TypeScript, Go or Python) from your events                    |
| **Teach your agent**                        |                                                                                      |
| `hog skills list`, `read`, `add`            | Read the PostHog agent skills, or add them to this repository                        |
| `hog mcp add`                               | Connects PostHog's MCP server to your agent, with OAuth and no key in the file       |
| `hog commands`                              | Lists every command, its arguments, options, scopes and exit codes                   |
| **Manage hog**                              |                                                                                      |
| `hog upgrade`                               | Updates hog                                                                          |
| `hog config check`                          | Checks `posthog.json` against its schema                                             |
| `hog feedback [message]`                    | Sends feedback to the PostHog team                                                   |

`hog help` lists every command and option.

## AGENTS

hog finds out when a coding agent runs it, from the environment variables agents set: `CLAUDECODE`, `CODEX_SANDBOX`, `CURSOR_AGENT`, `GEMINI_CLI`, the generic `AI_AGENT` and others.

- **JSON by default.** Agents, pipes and scripts get JSON. People get tables. `-o text` or `-o json` sets the format yourself.
- **Errors with a next step.** An error is one JSON object on stderr, `{"error":{"code","message","hint","feedback"}}`. The `hint` names the command to run next.
- **No keys in the chat.** `hog auth login` gives the agent a link and a code for you, and exits. You approve in the browser, and `hog auth login --wait` finishes the login. The model never sees your password.
- **Skills on demand.** The agent runs `hog skills search` and reads the skill it needs, with nothing to install first.
- **Your call.** `HOG_AGENT=1` forces agent mode, and `HOG_AGENT=0` turns detection off.

## EXIT STATUS

| Code  | Meaning                                                                                      |
| ----- | -------------------------------------------------------------------------------------------- |
| `0`   | The command worked                                                                           |
| `1`   | The command failed, or a check found problems, such as drift from `hog endpoints diff`       |
| `2`   | A usage error, such as an unknown command or an invalid option                               |
| `3`   | A person has to act first: log in, approve in the browser, or answer a question              |
| `4`   | The work started and is still running. The output names the `--wait` command that resumes it |
| `130` | Cancelled with Ctrl-C                                                                        |

`--no-fail` turns `1`, `3` and `4` into `0`, so a build never breaks on hog.

## ENVIRONMENT

| Variable                           | What it does                                         |
| ---------------------------------- | ---------------------------------------------------- |
| `HOG_PERSONAL_API_KEY`             | A personal API key, instead of a stored login        |
| `HOG_PROJECT_ID`, `HOG_HOST`       | The project and the PostHog host to use              |
| `HOG_AGENT`                        | `1` forces agent mode, `0` turns agent detection off |
| `HOG_OUTPUT`                       | `text` or `json`                                     |
| `HOG_NO_TELEMETRY`, `DO_NOT_TRACK` | Send no usage data                                   |
| `HOG_NO_UPDATE_CHECK`              | Never ask whether a newer hog is out                 |
| `NO_COLOR`                         | Turns color off                                      |

Every global option has a variable. [CONTRIBUTING.md](CONTRIBUTING.md#global-options) lists them all.

## FILES

| File                | What it holds                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `posthog.json`      | The project's settings, such as `host` and `projectId`. It never holds a key, so commit it            |
| `AGENTS.md`         | The note `hog setup` leaves between `<!-- posthog:setup:start -->` and `<!-- posthog:setup:end -->`   |
| The system keychain | Your logins, one per host and project                                                                 |
| `~/.posthog/`       | The setup progress, the Wizard, and the skills hog downloaded                                         |

## TELEMETRY

hog sends usage events to PostHog: the command, its exit code and duration, and the names of the options passed. They never carry argument values or keys.
Turn it off with `--no-telemetry`, `HOG_NO_TELEMETRY=1`, `DO_NOT_TRACK=1`, or `"cli": { "telemetry": false }` in `posthog.json`. [CONTRIBUTING.md](CONTRIBUTING.md#telemetry) lists every event and what it carries.

## SEE ALSO

- [posthog.com/hog](https://posthog.com/hog), the hog page
- [The CLI docs](https://posthog.com/docs/cli), and the [posthog-cli migration guide](https://posthog.com/docs/cli/migrating)
- [PostHog/setup-hog](https://github.com/PostHog/setup-hog), to install hog in GitHub Actions
- [The Wizard](https://github.com/PostHog/wizard), PostHog's setup agent
- [CONTRIBUTING.md](CONTRIBUTING.md), to build and release hog, and to read how each part of it works

## BUGS

Run `hog feedback "what happened"`, or [open an issue](https://github.com/PostHog/hog/issues). Every error hog prints ends with the `hog feedback` command to report it.

## LICENSE

[MIT](LICENSE)
