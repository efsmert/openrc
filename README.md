# openRC

A self-hosted remote control for Claude Code. It's a phone web app that shows the threads the Claude desktop app shows on each of your Macs. From it you can continue those threads, start new ones in any folder (including new folders), and answer permission prompts, all over Tailscale.

<p align="center"><img src="docs/threads.png" width="300" alt="Thread list across Macs"> &nbsp; <img src="docs/thread.png" width="300" alt="A thread with an edit shown as a diff"></p>

<p align="center"><sub>Screenshots use sample threads.</sub></p>

## How it works

```
iPhone (Safari / home-screen app)
   │  HTTPS + WebSocket, tailnet only
   ▼
tailscale serve :443  ──►  openRC agent on 127.0.0.1:4777  (one per Mac)
                              ├─ thread list:  desktop app records + ~/.claude/projects
                              ├─ live view:    tails each thread's JSONL transcript
                              └─ runs:         Claude Agent SDK → your installed `claude`
```

- **No Anthropic relay, no open ports.** Each agent listens on localhost only. `tailscale serve` puts it on `https://<mac>.<tailnet>.ts.net` inside your tailnet. Every HTTP and WebSocket request must carry a Tailscale identity header that matches your login (`allowedLogins`, which defaults to the Tailscale user signed in on that Mac). The WebSocket also checks the page's `Origin` against the configured hosts.
- **Your subscription, your binary.** Runs go through `@anthropic-ai/claude-agent-sdk` with `pathToClaudeCodeExecutable` pointed at the `claude` already signed in on that Mac. That means your CLAUDE.md files, settings, MCP servers, skills and permission rules all apply.
- **Threads.**
  - The list reads the desktop app's own records in `~/Library/Application Support/Claude/claude-code-sessions` (titles, folders, archived state). It adds threads started from openRC, plus terminal sessions if you turn that filter on.
  - Status comes from `~/.claude/sessions/<pid>.json`, which shows whether a thread is currently open, or working, in the desktop app.
- **Live transcripts.** The agent tails `~/.claude/projects/<folder>/<session>.jsonl`, so a thread running on the desktop updates live on the phone too.
- **Continuing a desktop thread.** The phone continues the real thread in place, so the desktop app shows everything when you go back to it.
  - The desktop app keeps an idle Claude process for threads you've had open. Two processes writing one conversation would split it, so openRC ends that idle process first (SIGTERM), then resumes the session.
  - After a phone turn, openRC lets go of the thread after `releaseAfterSeconds`. The next time you use the thread in the desktop app, it starts a new process from the same transcript, phone turns included.
  - While the desktop app is actively working on a thread, the phone shows it live but won't send until it finishes. Threads open in a terminal `claude` are never touched.
- **Permissions.** The SDK's `canUseTool` callback turns every permission prompt into a card on the phone: Allow, Always, or Deny with a note.
  - Claude's questions (`AskUserQuestion`) show as tappable options.
  - Plan approvals (`ExitPlanMode`) show the plan with Approve and Revise.
  - Edits show as a red and green diff.

## Install (on each Mac)

```bash
cd ~/openRC && npm install
cp config.example.json config.json   # set "hostName", "hosts" and "allowedLogins" for your Macs
./deploy/install.sh                  # LaunchAgent + tailscale serve on :443
```

Then open `https://<your-mac>.<your-tailnet>.ts.net` (or another host's address) in Safari on the iPhone, and choose Share → Add to Home Screen. You can load the app from either Mac; it connects to every host in `config.json` and merges their threads.

Logs: `~/.openrc/agent.log`. To remove it from a Mac: `./deploy/uninstall.sh`.

## Config (`config.json`)

| key | default | meaning |
| --- | --- | --- |
| `hostName` | the Mac's hostname | label shown in the app |
| `hosts` | this Mac only | every openRC host the app should connect to |
| `allowedLogins` | the Mac's Tailscale user | Tailscale logins allowed to connect |
| `defaultPermissionMode` | `default` | default mode for new threads (`default`, `auto`, `acceptEdits`, `plan`, `bypassPermissions`) |
| `releaseAfterSeconds` | `90` | how long after a phone turn openRC keeps its Claude process before handing the thread back |
| `claudePath` | auto-detected | path to the `claude` binary |
| `port` | `4777` | local port the agent listens on |

## Development

```bash
npm run dev    # http://127.0.0.1:4790, no auth, restarts on server changes
```
