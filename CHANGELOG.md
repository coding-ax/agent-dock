# Changelog

All notable changes to AgentDock (`@agent-dock/cli` & Desktop) are documented in this file.

## [0.4.63] - 2027-01-02

### Fixed
- **Antigravity Executor Init Failure Recovery & Session Config Preservation**: Detected degraded `agy acp` turns that terminate with `⚠ failed to construct executor: ...` when remote model catalog loading times out, prevented `model_fallback` and `reasoningEffort` validation from wiping valid persisted session configs on incomplete catalogs, evicted degraded processes and reconnected once while preserving the underlying session, and automatically rebuilt the native session with context bridging when a healthy catalog reports an obsolete `unknown model key ...: model not found`.

## [0.4.62] - 2026-12-31

### Added
- **Lark Proactive Reactions, Native Inline Emotions & Guarded Sticker Library (#219)**: Added agent-initiated message reactions (`group react` / `lark message react`), native Lark inline emotion encoding in post replies, a guarded local sticker library with search, send, and upload caching (`group stickers` / `group sticker` / `--sticker`), inbound sticker boundary handling, and expressive cooldown/rate guardrails while preserving the single `OnIt` default acknowledgement reaction.
- **Viewer-Aware Plugin Dynamic Data, Chat Member Stats & Read-Only Card Slots (#221)**: Added SQLite-backed per-chat member interaction statistics and deterministic affinity metrics (`group member-stats` / `lark member-stats`), server-authoritative `viewerData` injection for declarative output plugins, and a dual-channel (`Web` + `Lark`) read-only `CARD_SLOT_REGISTRY` with per-plugin context access policies and dark-mode theme token alignment.
- **Live Self-Update Progress, Elapsed Timer & Sanitized Logs (#224)**: Added live phase indicators (`resolving` / `installing` / `verifying` / `restarting`), elapsed timer, collapsible sanitized update logs (`/api/system/update/log`), and fixed false >5m timeout errors during slower npm upgrades.
- **Actionable Elder Handover Entry, Unread Dot Semantics & Mobile Entry (#226)**: Made the elder lifecycle badge directly actionable, surfaced an inline main-session handover entry banner, added elder-crossing unread dot semantics with deduplication, and exposed handover entry on mobile session lists.
- **Resizable Sidebar Pinned Sessions Section (#227)**: Added drag and keyboard resizing with persisted height preferences for the pinned sessions area in the sidebar.
- **Lark Watch Quiet Recipient Delivery & Reply Placement Controls (#228)**: Added quiet summary delivery to a configurable `quietRecipientId` (`ou_` / `oc_` / email) with zero group card spam and clear failure degradation, plus `direct` / `quote` / `thread` reply placement modes across normal watch replies and in-group quiet summaries.

### Fixed
- **Lark Avatar Supervision Routing, Account Checks & Exit Safety (PR #220)**: Routed Lark Avatar supervision turns back to their originating avatar sessions with persisted `avatarDelivery`, account/ownership guards, crash/exit race protection (`avatarOwned`), and blocked `group send` / `group react` / `group sticker` / `notify` from leaking avatar turns to bot-bound groups.
- **Long Conversation Upward Scroll Jumps & Flicker (#222)**: Stabilized timeline prepend scroll anchoring and layout sizing to eliminate upward scroll jumps and white flicker in long conversations.
- **Update & Restart Confirmation Copy Accuracy (#223)**: Aligned Web, Desktop, and quick-update confirmation dialog copy with the actual automatic task recovery mode.
- **Main-Route Interactive Card Echo & Multi-Chat Isolation (#229)**: Fixed `sessionRoute=main` `AskUserQuestion` / `ConfirmAction` cards echoing reliably to the originating group, DM, or thread, added turn-scoped `replyContext` tracking with supervision dispatch barriers and persisted restart recovery, isolated cross-chat queued supervision batches, and enforced owner-only callback/reaction guardrails on shared main sessions without allowlists.
- **ACP Default `clientInfo` Passthrough & JSON-RPC `error.data.details` Persistence (#230)**: Stopped forcing `clientInfo.name = "acpx"` for non-Devin ACP adapters (updating `patches/acpx@0.27.4.patch`, external session drivers, and SSH session host) while keeping Devin compatibility allowlists, and preserved structured JSON-RPC `error.data.details` across runtime persistence and UI error display.
- **Watch Matched Wakeup Signal Throttle Bypass (#232)**: Bypassed the generic 2-minute `needs_you` signal throttle for matched watch wakeups without polluting `recentSignals`, added per-fire fingerprints to prevent merge-window/batch suppression, isolated failure alert throttling per watch, and guarded against stale watch state races.
- **Handoff Dispatch Non-Zero Exit Detection & Card Deduplication**: Detected non-zero shell exit codes on dispatch commands and deduplicated handoff dispatch cards across retry/activity stacks (`HandoffDispatchStack`).

## [0.4.61] - 2026-12-29

### Fixed
- **Lark WebSocket Heartbeat Liveness & Connection Reliability (#218)**: Prevented subsequent pings from indefinitely postponing the heartbeat liveness timer, capped server-pushed `PingInterval`, guarded bare/malformed `pong` control frames, enforced socket ownership checks and in-flight handshake cancellation, eliminated `LarkLongConnectionListener` / pool lifecycle generation races, and bundled the SDK's `protobufjs` into `dist/vendor/lark-sdk.cjs` to isolate `protobufjs.util.Long` mutations from the server.
- **Desktop Voice Read-Aloud & Timestamp Hover Reachability (#217)**: Eliminated the `8px` assistant turn footer and `4px` user bubble timestamp CSS hover dead-zones on desktop fine-pointer viewports so the speaker read-aloud button remains smoothly reachable without fading out, backed by static hover-reachability regression tests.
- **Handoff Card Trigger Matching & Compact Micro-Card Redesign**: Fixed multi-line bound-CLI dispatch command detection (including heredoc `--help` false-positive filtering) so v5 handoff cards trigger reliably, moved manual approve/reject actions out of the primary card into secondary drawer controls, and slimmed handoff/supervision notices into compact two-line micro-cards.

## [0.4.60] - 2026-12-29

### Improved
- **Per-Command Lark Avatar Ack Emoji Reactions**: Moved acknowledgement emoji reaction settings (`emojiReactions` and `ackReactionEmoji`, defaulting to `OnIt`) from the global Lark Avatar panel into each wake command tab so every trigger rule independently configures and executes its own read-receipt reaction.
- **Seamless Config Schema Migration (`wakeCommandsVersion = 3`)**: Automatically migrates legacy v0/v1/v2 Lark Avatar configs into per-wake-command reaction fields without data loss, with synchronized CLI summary output, API validation, and settings presets.

## [0.4.59] - 2026-12-29

### Added
- **Agent Handoff & Relay Animation**: Introduced `HandoffRelayCard` and handoff timeline modeling for agent dispatches, featuring a slip-and-beam handoff animation, 1px CSS `@property` streaming border glow with graceful fallback, and a 4-bar live equalizer telemetry indicator.
- **Agent-to-Agent Handoff in Regular Sessions**: Extended structured handoff relay rendering and lifecycle notices to regular sessions when agents delegate or transfer work between each other.

### Improved
- **Polymorphic Supervision & Parallel Dispatch UI**: Redesigned parallel supervision notices and lifecycle states with a single-line emerald collapsed verification summary and a compact 28px silent inspection badge.
- **Theme & Mobile Responsiveness**: Aligned all handoff and supervision surfaces across all three themes and tuned layout spacing and typography for 390px mobile viewports.

## [0.4.58] - 2026-12-29

### Added
- **Multi-Node Federated Boards (#214)**: Allow `/api/boards` in the node proxy allowlist and support cross-node board viewing, aggregation, and node switching between Hub and remote nodes.
- **Hands-Free Voice Conversation & On-Demand Local STT/TTS Models (#215)**:
  - Rebuilt continuous hands-free voice conversation (automatic listening resume, configurable silence commit threshold, reliable TTS barge-in interruption, thinking/tool progress reassurance, and explicit send controls).
  - Added on-demand local STT/TTS model download, IPv4 segmented downloader, progress/cancel/retry controls, and local cache management without bundling weights into the package.
  - Simplified voice setup onboarding with local models and cloud providers (OpenAI-compatible & optional Volcengine).
- **Lark Avatar Wake Command Match Modes (#216)**: Support per-command configurable `matchMode` (`prefix`, `suffix`, `contains`) with word-boundary validation, prompt cleanup, and false-trigger hints in settings.
- **Cross-Platform Keep Awake & Display On**: Added Keep Awake and Display On support across Windows, Linux, and the Desktop app.
- **Mobile File Explorer & Git Diff Parity**: Brought desktop-parity file browsing, multi-format previews, and immediate Git status / Diff toggle loading for direct-linked files on mobile viewports (390px).
- **Resizable Model Cascade Picker & Official Model Icons**: Widened the composer model cascade picker with drag-to-resize columns, replaced hand-drawn vendor icons with official `@lobehub/icons-static-svg` logos, and redesigned the Thinking `Extra` tier with a translucent iridescent shimmer.

### Fixed & Improved
- **Reasoning Depth Visibility**: Automatically hide empty reasoning depth columns, dividers, and stale reasoning depth badges when the selected model does not support configurable reasoning depth.
- **Shortcut Keycaps & Cross-OS Adaptation**: Polished separate shortcut keycap spacing and unified macOS / Windows / Linux modifier display and handling.
- **Composer Topbar Chips**: Unified composer topbar chip visual cohesion and added in-place one-click local voice model download entry.

## [0.4.57] - 2026-12-28

### Highlights
- Multiplexed WebSocket-first realtime stream with automatic `ws`/`wss` detection and seamless SSE fallback (#211).
- Selection translation for thinking traces and messages (#213).
- Optional `--markdown` flag for Lark Avatar send API and CLI (#212).
- Attachment upload cancellation and send guard (#210), idle warning / turn spacing fixes (#209), session rename reopen fix (#208), and ACP model probe error reporting (#207).
