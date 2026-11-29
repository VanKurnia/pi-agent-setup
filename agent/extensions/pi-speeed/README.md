# pi-speeed

Shows the streaming token rate in the working row: `Working... ✦ 42.7 tok/s`.

- Counted from `message_update` text/thinking deltas, reconciled with provider
  `usage.output` at `message_end`.
- Smoothed over a sliding window and ramped by an animation timer between
  deltas, then written with `ctx.ui.setWorkingMessage()`.
- `/pi-speeed` opens the settings dialog. Values persist to
  `agent/ext-config/pi-speeed.json`.
