# Padline

**A shared notepad for whatever you're working on together.** Open an address, start typing, and everyone with the link sees your edits live. No account needed.

[**Open Padline**](https://padline.page/) · [User guide](docs/user-guide.md) · [Run your own](docs/self-hosting.md) · [Contribute](CONTRIBUTING.md)

[![Padline showing a shared sprint-notes pad with colored collaborator cursors](public/og.png)](https://padline.page/)

## Try it with someone

1. [Open Padline](https://padline.page/) and pick an address or generate a random one.
2. Type a note, then use **Share** to copy the link or show its QR code.
3. Have someone open the link and type alongside you. You can also open it in a second tab to see how syncing works.

Use it for meeting notes, workshop brainstorms, trip checklists, or a draft you're writing with a friend.

> **Pads are public.** Anyone who knows the address can read and edit the pad. Keep passwords, personal data, and confidential notes elsewhere.

## What you can do

- **Write together in real time.** See who's in the pad and follow their colored cursors.
- **Preview Markdown.** Switch between plain-text editing and a formatted preview. Download your notes as `.md` or `.txt`.
- **Keep typing when the connection drops.** Your device caches pads you've opened, and edits merge when you reconnect.
- **Make it comfortable to read.** Use light, dark, or system theme in English, Português, Español, Français, Deutsch, or Italiano.

Padline was inspired by [Dontpad](https://dontpad.com/). An address is ready to open right away, and an empty pad is saved after you start typing.

## Run locally

Requires Node.js 24 LTS and npm.

```sh
git clone https://github.com/idcesares/padline.git
cd padline
npm ci
npm run dev
```

Open [a local pad](http://127.0.0.1:8788/my-first-pad) in two tabs and type in one. Run `npm test` and `npm run build` to verify changes.

For a Cloudflare deployment, configure your domain and moderation before opening the instance to the public. Follow the [self-hosting guide](docs/self-hosting.md).

## How it works

| Layer | Role |
| --- | --- |
| Browser | CodeMirror 6 edits a Yjs document. IndexedDB caches it locally, and a WebSocket syncs text and presence. |
| Cloudflare Worker | Serves the Vite app and HTTP routes, and sends each WebSocket to the room for that pad. |
| Durable Object | Each pad has one `PadRoom` that handles live connections and persists the document in SQLite. |

Moderation uses a public report form and an operator page protected by Cloudflare Access. Moderation records contain metadata only. See [ADR-0002](docs/adr/0002-lean-moderation.md).

## Contribute

Read the [contribution guide](CONTRIBUTING.md) for setup, tests, and pull requests. Read the [security policy](SECURITY.md) to report a vulnerability.

| Start here | What you'll find |
| --- | --- |
| [Agent instructions](AGENTS.md) | Repository conventions, guardrails, and verification commands |
| [Domain context](CONTEXT.md) · [ADRs](docs/adr/) | The vocabulary and decisions behind Padline |
| [Architecture](docs/architecture.md) | Module paths, sync and storage flows, and tests |
| [HTTP and WebSocket reference](docs/reference/http-api.md) · [Configuration and limits](docs/reference/configuration.md) | Routes, protocol, settings, and limits |
| [Design mockup](docs/design/mockup.html) | The approved interactive design reference |

Padline is built with AI coding agents under human product direction and review. The running app makes no model calls, and pad content stays out of AI models.

[MIT](LICENSE) © [Isaac D'Césares](https://github.com/idcesares).
