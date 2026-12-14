# Configuration

The plugin takes a single options object in `opencode.json` (project or global
`~/.config/opencode/opencode.json`). Everything is optional; unset options use
documented defaults. Options travel in a package-and-options tuple under the
`plugin` key (OpenCode 1.x), shown in the reference below; on 2.x hosts the same
options object is passed through the `plugins` key.

## Reference

```json
{
  "plugin": [
    ["@log0u7/opencode-mesh", { "dataDir": "/srv/mesh-data", "port": 4399, "bind": "lan", "advertise": true }]
  ]
}
```

On OpenCode 2.x hosts the key is `plugins` and each entry is an object with
`package` and `options`:

```json
{
  "plugins": [
    { "package": "@log0u7/opencode-mesh", "options": { "dataDir": "/srv/mesh-data", "bind": "lan" } }
  ]
}
```

| Option | Type | Default | Description |
|---|---|---|---|
| `dataDir` | `string` | `os.homedir()/.local/share/opencode-mesh` | Directory holding `node.json`, `mesh.db` and `workers/`. The directory is created with mode `0700` on first run. Honors `XDG_DATA_HOME`. |
| `port` | `number` | `4399` | Port the mesh HTTP server listens on. Not an integer in `[0, 65535]`: setup fails. When taken (two OpenCode sessions on one machine), the server falls back to an ephemeral port instead of colliding. |
| `bind` | `"loopback" \| "lan"` | `"loopback"` | `"loopback"` binds `127.0.0.1` (the mesh API stays local); `"lan"` binds `0.0.0.0` for a LAN or tailnet pool. Anything else fails setup. |
| `advertise` | `boolean` | `true` | Advertise over mDNS (and browse for peers). `false` disables both: the node then pairs only through exchanged `mesh_pair` offers. |
| `mailbox` | `string` | none | Optional declarative mailbox for this instance (1-64 chars of letters, digits, `. _ -`). Re-bound to the live session at every TUI mount, applied after the dynamic instance-keyed boxes: on a name collision the configuration wins (last act). |
| `mailboxRole` | `string` | none | Informational role stored with the declarative mailbox. |
| `escalateRole` | `string` | `"orchestrator"` | The mailbox role that receives the starvation escalations (the most recent `last_seen` wins). The resolver falls back to the team lead: a `leadRole` mailbox in the starved box's `primary_pool` (any pool if NULL). Empty string disables the whole escalation (no claim, no write, no warn). Set `escalateRole: "orchestrator"` on the orchestrator's node (the PLAYBOOK "orchestrator" role). |
| `leadRole` | `string` | `"lead"` | The mailbox role of the team lead fallback (the PLAYBOOK "lead" role). Only consulted when no `escalateRole` mailbox exists on this node. |
| `escalateTo` | `string` | DEPRECATED | The explicit target NAME override. Removed in the next release: a warn fires at load. The role resolver replaces it. |
| `wake` | `boolean` | `true` | The wake loop polls this session's mailbox every `wakeIntervalMs` and injects a prompt (via `ctx.session.prompt`, delivery `queue`) when unread mail arrives, so an idle agent reacts without a human relaying. `false` disables it. |
| `wakeIntervalMs` | `number` | `5000` | Wake poll interval in ms. Must be a positive integer. |
| `wakePools` | `boolean` | `false` | Token economy: only DIRECT mail wakes the session. Pool broadcasts arrive through the fanout and are read on natural turns or via `mesh_journal`; since 0.17.0 the sender can flag a single broadcast `wake: true` to wake its members (Slack model); `true` restores wake-on-any-unread (0.15 behavior). |
| `providers` | `object` | all enabled | Per-provider toggles for the address providers: `{ "tailscale": true, "netbird": true, "zerotier": true }`. A disabled provider is never invoked; an absent CLI contributes an empty list anyway. |
| `addresses` | `string[]` | `[]` | Static overlay IPs of tunnels without a CLI (WireGuard, IPsec, any SSL VPN this instance manages), advertised in `mesh_status` `tailnet_addresses` alongside provider-discovered IPs. |
| `icons` | `boolean` | `true` | Render the sidebar glyphs (≡ ⌂ ⇄). `false` swaps them for lowercase dim text labels (`pools`, `fleet`, `peers`): the fallback for terminals that draw ambiguous-width glyphs double-cell and glue the next character. |
| `spawnMax` | `number` | `4` | Maximum concurrently running enrolled workers (`mesh_spawn` with a `name`, 0.23.0); `mesh_spawn` refuses past it ("spawn limit N reached, reap one first"). Plain headless workers do not count. |
| `acceptSpawn` | `boolean` | `false` | Distant spawn (0.24.0): accept signed `mesh_spawn(node=…)` requests from paired peers. Deny-by-default — a peer only births enrolled agents here after the operator opted in. |
| `spawnQuotaPeer` | `number` | `2` | Max enrolled workers ONE requesting peer may keep running here (0.24.0); refusals read "spawn refused: spawn quota reached (N)". Local spawns never count against a peer. |
| `spawnWorktreeBase` | `string` | host default | Distant spawn (0.24.7): destination base for the worktree of each child born from a `mesh_spawn(node=…)` request accepted here — where spawned agents are born. Default: opencode's own worktree base. |

Multi-host pools (0.10.0) add no options: `"bind": "lan"` on every node,
`mesh_pair()` on one host and `mesh_pair(code="...", address="host:port")` on
the other (the 6-digit code flow — mDNS does not cross hosts, so the address
is given explicitly), and the mesh port (default 4399) open between them — see
[ORGANIZATION.md](ORGANIZATION.md), Model 5.

Mailbox binding has two coexisting paths:

- **Dynamic (default path, no configuration).** `mesh_register` stamps the box
  with an instance binding key (opencode project id + directory). At every TUI
  mount the `bind` RPC re-binds stamped boxes to the live session: restarts and
  session handoffs need no configuration and no re-registration.
- **Static (optional).** `mailbox` / `mailboxRole` above: the named box is
  re-bound at every mount. Convenient for permanent agents whose name must not
  depend on who registered first.

On a name collision the last act wins: static (applied at mount) overrides the
dynamic stamp; a later `mesh_register` overrides both.
| `worktreeClient` | object | none | **Test/injection only.** A REST-shaped worktree client the tools use instead of the host's worktree domain. Not a supported user option. |
| `spawnFn` | function | `nodeSpawn` | **Test/injection only.** Replaces the child-process spawn for workers. Not a supported user option. |

Invalid options fail fast: the plugin throws during setup with a message naming
the offending field, and the mesh never half-starts (no identity, database or
server is touched before validation).

## Environment

- `XDG_DATA_HOME`: preferred base for the data dir (default `~/.local/share`).
- `HOME`: user home, for the default data dir; falls back to `os.homedir()`,
  then `os.tmpdir()` when unset or blank.
- `OPENCODE_MESH_CHILD=1`: set by `mesh_spawn`; a child process that boots the
  plugin skips the mesh server, mDNS and tool registration.
- `OPENCODE_MESH_CHILD=enrolled`: set by `mesh_spawn` for an enrolled spawn
  (0.23.0): the child skips the server and mDNS (the host's server serves
  every session of the host) but KEEPS the mesh tools and self-enrolls from
  its prompt header at its first turn.
## Local dev loop

- The host config plugin pin = the local path (this repo): OpenCode loads THIS
  `dist/`, never npm. `pnpm dev` = the full local loop in one command (biome,
  both typechecks, vitest, build, smoke-dist) = a usable dist, zero push.
- The reload = the session restart. The hot-reload watcher exists but is not
  relied on (a cooldown can eat a touch).
- The GitHub push = for the PR/merge only. The CI tests = the safety net, not
  the dev path.
