# Agent chat pane

Run Agent Chat in a Herdr terminal pane with Node.js 22 or later and the selected agent CLI on that host. The pane starts a new conversation in the current directory. Use `--cwd` to select another directory.

```sh
node tools/agent-chat/chat.mjs codex
node tools/agent-chat/chat.mjs agy
node tools/agent-chat/chat.mjs --demo
```

For a remote agent host, allocate a terminal and use the path to its Herdr checkout.

```sh
ssh -t agent-host 'node /path/to/herdr/tools/agent-chat/chat.mjs codex'
```

Prismantis Dracula supplies the colour reference. Your prompts sit at the right with a green frame, lavender text and a 24-hour timestamp. Replies sit at the left. Completed `decision` blocks render as separate boxes with their option and risk text. Click an option, or use Tab and Enter, to put its choice into the draft. A second Enter sends it. A later pick for the same decision replaces the earlier one. Closing choices such as Execute fill the draft with that choice.

Use Ctrl+J for a newline, Page Up or Page Down to scroll the transcript, and Ctrl+C to leave the chat. Tool permission boxes take effect when you select a permission choice. The offline demo uses a fixture and sends no provider requests.

The chat shows the conversation from this pane. It starts new provider sessions and does not import a transcript from an existing terminal. Provider-specific interactive CLI screens and slash commands are outside this pane.
