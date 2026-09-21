# Security

Permission envelopes constrain tools, canonical read/write roots, network hosts, named environment grants, and approval authority. A child may only narrow its parent. Code agents use isolated git worktrees when possible.

Built-in `shell.exec` uses a sanitized environment and a macOS Seatbelt profile by default: no network, no reads from other user data, and writes only to permitted roots and a private temporary directory. `tools.shell.sandbox: disabled` is an explicit unsafe compatibility mode. Web tools resolve DNS and reject private, loopback, link-local, multicast, and unresolved targets on every redirect.

Approval policy is risk based. `contained` automatically permits writes in an active isolated worktree; external, destructive, secret-bearing, authority-expanding, command, plan, workflow, and merge decisions remain explicit. `strict` prompts for mutations. `unrestricted` removes ordinary tool prompts but does not bypass mandatory gates.

Tool entries declare mutability, idempotency, external side effects, destructiveness, and risk. Interrupted non-idempotent effects fail closed. Event payloads and extensions redact credential-shaped keys and bearer tokens before persistence. Never place secret values in config, prompts, events, or artifacts; grant environment variable names only.
