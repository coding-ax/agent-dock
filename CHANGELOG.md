# Changelog

All notable changes to AgentDock (`@agent-dock/cli` & Desktop) are documented in this file.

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
