# New machine: OpenCode Console on Pi-Bolt (models only)

Replaces the 778 KB vendor extension (~576 ms of every boot) with `agent/extensions/opencode-console-lite.ts`
(~34 ms). Needs Node 22+ for step 1 only.

## 1. Vendor setup once

It signs you in and writes what the ext reads: the model catalog, the provider/org config and the token.

```powershell
npx @opencode/console setup pi
```

## 2. Strip only the extension entry

Never `setup pi --remove` — that also uninstalls the binary and deletes the catalog.

```powershell
node -e "const fs=require('fs'),os=require('os'),p=os.homedir()+'/.pi/agent/settings.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));j.extensions=(j.extensions||[]).filter(e=>!String(e).includes('opencode-console'));fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n');console.log(j.extensions)"
```

Add `j.defaultModel='deepseek-v4.1-flash'` to that one-liner if you don't want setup's `claude-haiku-5-5`.
Custom agent dir (`PI_CODING_AGENT_DIR`)? Point the path there.

## 3. Install the extension

Copy `agent/extensions/opencode-console-lite.ts` into `<agent dir>/extensions/`. The folder is scanned
automatically — no `settings.json` entry, no `pi install`.

## 4. Verify

```powershell
pi-bolt --list-models                  # opencode-go = 31, opencode = 11
pi-bolt --list-models --no-extensions  # opencode-go = 32, opencode = 86
pi-bolt -p "reply with exactly: ok"
```

The counts are the tell: identical numbers before/after means the ext is not loading, and a successful
prompt proves nothing (Pi's built-in `opencode-go` answers with your own subscription).

Paths it reads (edit the constants if they land elsewhere, e.g. macOS `~/Library`):

| | |
|---|---|
| catalog | `~/.cache/opencode-console/pi-models.json` |
| config + org header | `~/.cache/opencode-console/config.json` |
| token | `~/.local/share/opencode-console/credential.json` |
| binary (hourly `sync`) | `~/.local/share/opencode-console/cli/opencode-console[.exe]` |

## Known limits

- **Catalog staleness**: `opencode-console sync` refreshes config and token but not the catalog. Re-run
  step 1 (then step 2) to pick up new workspace models.
- **Token**: read at boot, renewed by one background `opencode-console sync` per hour when config is stale.
- **Not enforced**: tool-call/`!command`/`/skill:` policies, usage reporting, MCP servers, workspace
  skills/instructions, event watches. Server-side model rules and budgets still apply.
- **Binary updates**: `npx @opencode/console update` only; the vendor extension's self-update is gone.

Revert: delete the file, then `npx @opencode/console setup pi`.
