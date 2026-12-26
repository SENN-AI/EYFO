# EYES (EYFO) — Electron 双平台本地视觉艺术与设计工作台规格说明（M0 + M1）

> 关联规划：[EYES-Electron-v1.2.md](./plan/EYES-Electron-v1.2.md) ｜ 验收台账：[EYES-Electron-v1.2.xlsx](./plan/EYES-Electron-v1.2.xlsx)
> 阶段范围：M0（可行性验证）+ M1（Mac 优先、Windows 同步兼容首版），M0 完成后暂停复估再推进 M1。

## Problem Statement

视觉创作者在使用各类 AI 模型与 CLI 工具作图时，面临四个割裂问题：
1. **工具链与画布割裂**：参考图拆解、写提示词、调工具出图、回看复评与最终排版分散在不同窗口与终端里，既无法保留选区和上下文，又被迫在复杂的节点流或命令行参数中反复切换。
2. **理解与执行绑死**：擅长看图分析与审美拆解的模型往往不是最擅长生图的执行器，而一旦切换底层工具，前面的创作意图、参考图选区、约束条件和提示词修订就会丢失或被静默覆盖。
3. **Agent 越权与不可控开销**：外部 CLI 容易直接改写正式稿、忽视锁定图层、在未确认的情况下上传私有素材或触发重复计费，任务中断后结果与状态难以对账。
4. **审美无法沉淀且难以跨机协作**：从优秀案例中提炼出的结构关系与个人偏好无法结构化复用；在 macOS 与 Windows 两台主力设备之间交接未完成作品时，路径、字体、绝对配置与本机工具路径极易导致断链或意外重画。

## Solution

构建 **EYES**——一款基于 **Electron + React + TypeScript** 的单代码库、双平台（Apple Silicon macOS 优先，Windows 11 x64 同步兼容）本地视觉设计工作台：
- **极简创作入口**：打开即是无限画布与单一输入框，遵循“拖图 → 说需求 → 选稿 → 改字 → 导出”的最短路径，默认生成一稿，仅在按需展开时显示双层组合、提示词、外发范围与候选对比。
- **双层 Agent 解耦与独立版本**：将“理解层（看图、拆解、写提示词、生成后回看）”与“执行层（调用已实测可用的生图或确定性渲染后端）”分离，分别以不可变的意图版本（IntentVersion）和执行版本（ExecutionVersion）记录，支持只换任一层而不丢意图、不自动触发付费调用。
- **人在回路与本地权威服务**：所有正式项目写入、锁定校验、版本登记与请求防重均由 Electron 本地后台服务统一把关；Agent 只能提交候选，正式采纳、改锁、保存模板和记住长期偏好均由人显式确认。
- **可迁移的模板与显式偏好**：从参考图提炼“输入 → 中心 → 输出（+反馈）”等抽象结构为通用模板，在同一母模板下同时支撑“分层可改字产品海报”和“动态重排可编辑 SVG 信息图”；个人偏好支持开关对照、来源追溯与撤销。
- **跨端项目文件夹契约**：项目文件夹仅保存稳定 ID、相对路径、内容指纹、模板快照与受保护版本，剥离本机 CLI 路径、账号凭据与私人库，使 Mac 与 Windows 之间可直接复制项目目录双向接力编辑。

## User Stories

1. As a creator, I want to open EYES directly into an infinite canvas with a single prompt bar, so that I can start creating without filling forms or wiring node graphs.
2. As a creator, I want to drag or paste reference images and product assets onto the canvas and work offline on local edits, so that missing or unconfigured CLIs never block basic design work.
3. As a creator, I want to select whole images or local crop regions and tag their role (structure only, lock subject, style reference), so that the understanding layer receives only the exact visual evidence I approved.
4. As a creator, I want selecting or cropping an image on the canvas never to upload pixels automatically, so that I stay in control of privacy before confirming a generation task.
5. As a creator, I want to click the "Understanding × Execution" selector to pick each layer independently in at most two steps, so that I can pair my preferred vision model with my preferred image generator.
6. As a creator, I want EYES to detect locally installed CLIs without invoking models or incurring cost, so that checking availability is fast, truthful, and free.
7. As a creator, I want EYES to verify real vision reading and real image generation capabilities per machine and per tool version, so that text-only or scripted tools never masquerade as real image generators.
8. As a creator, I want M0 to probe authorized local image-generation backends (prioritizing Kling, Gemini Image / Nano Banana, or OpenAI Images) and bind one verified backend as the first real execution target, so that cross-layer real image generation works end-to-end without blocking on a code-only CLI.
9. As a creator, I want to expand the run preview to inspect the original request, selected references, applicable rules, final prompt, target tool, candidate count (1–3), recipient, and known/unknown cost before confirming, so that there are no hidden uploads or surprise charges.
10. As a creator, I want EYES to ask for fresh confirmation whenever the recipient, reference set, cost tier, or candidate count expands, and to trigger zero extra calls if I decline, so that spending and data sharing stay strictly bounded.
11. As a creator, I want to see live stage feedback (understanding, generating, reviewing, or awaiting verification) right on the canvas slot while continuing to edit unrelated items, so that generation never freezes my workflow.
12. As a creator, I want the understanding layer to review the generated output against my intent, and if review fails, still show the candidate marked as "unreviewed" without auto-retrying, so that I never lose a usable output or pay for silent retries.
13. As a creator, I want to switch the execution layer while freezing my confirmed intent version, mapping parameters locally whenever possible and warning me before calling the understanding layer again, so that switching tools does not discard my work.
14. As a creator, I want to switch the understanding layer while keeping the confirmed intent, authorized assets, and prior outputs without leaking private CLI sessions across tools, so that I can get a second opinion safely.
15. As a creator, I want to edit the generated prompt manually and keep a clear diff, with an explicit conflict check if my edit contradicts a locked constraint, so that manual control never silently breaks locks.
16. As a creator, I want EYES to reject incompatible executors (such as missing mask or reference support) before submission and accurately report verified vs. unknown actual model/tier, so that silent downgrades cannot happen.
17. As a creator, I want locked layers and groups to reject unauthorized mutations from both UI and command paths, so that neither bugs nor external agents can corrupt my protected product or copy.
18. As a creator, I want late-arriving results, duplicate callbacks, or edits made mid-run never to silently overwrite my current official version, and instead land as inspectable candidates or unarchived results, so that my manual edits are always safe.
19. As a creator, I want EYES to distinguish between EYES-managed requests (with idempotent request IDs and status lookup on timeout) and externally self-managed CLI runs (with explicit warning before manual rerun), so that network glitches never trigger silent double-billing.
20. As a creator, I want canceling a task to stop only that active task and clean up its managed child processes, while quitting the app cleanly reclaims the local service, port, and managed process tree without harming unrelated processes, so that no orphan processes or locked ports accumulate.
21. As a creator, I want to decompose a reference image into structural relationships (inputs → center → outputs + optional feedback) rather than copying its colors or text verbatim, so that I can reuse the underlying visual logic across new briefs.
22. As a creator, I want to save a reusable template with generic slots, aspect ratio, optional style parameters, and provenance checks that block missing assets or private references, so that templates remain portable and self-contained.
23. As a creator, I want local annotations to default to "this run only" and require an explicit "remember this" action to become a reusable personal preference, so that one-off tweaks never pollute future projects.
24. As a creator, I want to toggle a saved personal preference on and off on a new project, trace its source, and undo it without mutating old works, so that I can verify its exact visual effect.
25. As a creator, I want Chinese project names, short critiques (such as "留白" or "小一点"), and region bindings to stay isolated by stable IDs rather than collapsed by name normalization, so that Chinese feedback never collides or gets dropped.
26. As a creator, I want to generate a layered product poster from a template where only the background is generated, the original product image stays byte-identical as a locked layer, and Chinese headlines/selling points can be double-clicked and edited locally before exporting PNG without re-invoking image generation, so that copy tweaks are instant and free.
27. As a creator, I want to reuse the same parent template in a new project to build an editable SVG infographic supporting 4-slot and 6-slot layouts with optional feedback arrows, measured against loaded font bounds so that overflowing text is blocked from clipped export and SVG remains pure vector without raster wrappers or scripts, so that diagrams stay crisp and editable.
28. As a creator, I want native OS shortcuts (Command on Mac, Ctrl on Windows), IME composition safety (pressing Enter to commit Chinese candidates never submits a generation prompt), drag-and-drop, clipboard paste, and crisp HiDPI coordinate alignment at 100% and 150% scaling, so that both platforms feel natural and accurate.
29. As a creator, I want cold start median ≤ 4 seconds and selection/zoom/drag P95 ≤ 100 ms on a 100-node canvas containing thirty 2K images on both Mac and Windows, so that real design boards stay responsive.
30. As a creator, I want to copy a saved project folder from Mac to Windows (even one with no CLI installed), edit Chinese text, export, and copy it back to Mac—and perform the reverse round-trip for an infographic—with zero broken links, preserved fingerprints/locks/templates, and zero background model calls, so that cross-machine handoff is completely reliable.
31. As a creator, I want filename collisions, Windows reserved names, case-only conflicts, path traversal, symlinks, missing fonts, read-only directories, and Windows file locks to fail safely while keeping the previous official version readable and recoverable, so that OS differences never cause data loss.
32. As a creator, I want every commit to pass automated CI checks on both macOS arm64 and Windows x64, and want M1 cross-platform sign-off to require real-device evidence from both platforms on the same candidate commit, so that cross-platform compatibility is continuously proven rather than assumed.

## Implementation Decisions

### 1. Upstream Baseline & Modular Boundaries
- Anchor the workbench on `retake-tools/whiteboard` commit `9463a9dd369c5f026ad9963a84349a0a24dea8f0` (fallback `5ce8d980276569c945ebba3cd779565a806a84a9` only if workbench-specific blockers persist beyond 2 person-days while `develop` passes the same scenario).
- Extract only pure, isolated helper logic from `nexu-io/open-design` (`ed27ee546ea8a3a99e8842dbf118c4ecce8073e1`) after independent unit tests pass; explicitly exclude its full daemon, permissive defaults, full agent suite, and Chinese-collapsing brand name normalization.
- Preserve Apache-2.0 licenses, `NOTICE` attributions, and a machine-readable upstream provenance ledger. Never commit personal accounts, outputs, or preferences.
- Organize EYES capabilities into five cleanly separated modules:
  - **Desktop Shell & Platform Layer**: Electron main process, window/app lifecycle, IPC action allowlist with origin validation, native file dialogs, controlled export, OS-specific path/process/CLI resolution isolated behind a single platform interface.
  - **Local Authority Service**: Node service hosted inside Electron `utilityProcess` (decoupled from Vite for production), owning project storage, version pointers, lock enforcement, authorization checks, idempotency ledger, task state machine, and deterministic validation/export.
  - **Dual-Layer Agent Adapter Hub**: Unified capability discovery, verification cache (scoped per machine, tool version, and account), invocation, cancellation, and receipt normalization for Understanding and Execution adapters.
  - **Workbench UI**: React + TypeScript + React Flow infinite canvas, simplified single-input composer, two-step layer picker, selection/crop role tagging, candidate comparison, inline text editing, template & preference controls, and dual progress streams.
  - **Design & Rendering Engine**: Unified `design.json` schema validation, deterministic SVG infographic layout/sanitizer, font readiness & geometry bounds verification, and `sharp`-based poster layer compositing.

### 2. Security, Process Isolation & Packaging
- **Renderer Hardening**: `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`. Deny arbitrary external navigation, popups, and script injection by default. HTML artifacts are stored as source or shown only in isolated preview contexts.
- **Authenticated Loopback Channel**: The local service binds exclusively to `127.0.0.1` on an ephemeral port. The main process injects short-lived session credentials via `webRequest` strictly for the application window, origin, and allowed routes (covering images, standard API commands, and both streaming progress channels). Credentials must never appear in URLs, query strings, or logs; cross-origin redirects are rejected; every mutating command re-validates project scope and permissions.
- **Native Modules & ASAR Unpacking**: Pin `sharp 0.34.5` and ensure Electron Forge unpacks `sharp` and platform-specific `@img/*` binaries out of ASAR so both `darwin-arm64` `.app` and `win32-x64` packaged directories decode, resize, and composite images using only bundled runtimes (no global Node or source tree required).
- **Process Lifecycle & Cancellation**: Pass CLI arguments as discrete argv arrays or via stdin—never concatenate shell strings. Separate "cancel active task" from "quit app". Track managed process groups on macOS and evaluate/use Windows Job Objects (or equivalent process-tree tracking) so managed child processes terminate within 5 seconds on app exit and the local service/port releases within 3 seconds, without touching unrelated same-name processes.

### 3. Dual-Layer Agent Protocol & M0 Real Generation Binding (Gemini Audit Patch)
- **Strict Separation of Roles**:
  - **Understanding Adapter**: Must prove real image vision reading via an unhinted visual check (A06) before being marked verified. May lack image generation. Cannot mutate official artifacts, trigger spend, or persist long-term preferences.
  - **Execution Adapter**: Must prove real image generation with tool-event + output-file binding (A07) for raster generation. Mask editing, multi-reference input, and transparent background support are probed and cached independently. Text replies or code-drawn graphics never qualify as raster image generation.
- **Local CLI Discovery & Trust Boundary**:
  - Probe only trusted install directories or user-confirmed absolute paths; reject same-name executables inside project folders. Share the exact resolved executable path between version probing and execution.
  - Account for real local executable names: on macOS include `/Users/...` / PATH-verified `agy` (Antigravity CLI) alongside `codex`; on Windows prefer `.exe`, resolve known wrappers only to verified executables, and reject unknown `.cmd`/`.bat` wrappers unless explicitly confirmed by the user.
- **M0 Real Image Generation Resolution**:
  - Because `codex` CLI is natively a coding/terminal agent without a built-in raster generator, M0 T04 must explicitly probe authorized local raster generation backends—prioritizing Kling (`kling-ai-plugin` / CLI), Gemini Image (Nano Banana via `agy` or API adapter), and OpenAI Images API—and bind one verified backend as the M0 Execution adapter for real raster generation. Codex remains supported as a deterministic/orchestration/code execution target and as a raster execution target only when backed by a verified image-generation tool.
- **Two-Version Creation Contract**:
  - `IntentVersion` (immutable): task text, selection & crop coordinates, asset IDs + content hashes, asset roles, hard locks, active preferences, copy slots, aspect ratio, skill & template version, verification checklist.
  - `ExecutionVersion` (immutable): `intentVersionId`, adapter ID, requested vs. verifiable actual model/tier (`unknown` if unverifiable), input parameter mapping, final prompt (with manual diff if edited), output slots, candidate count, known/unknown cost estimate, and authorization scope.

### 4. Task State Machine, Concurrency & Idempotency
- **Task Lifecycle**: `preparing → awaiting_approval → submitted → running → candidate_ready → awaiting_adoption → adopted | retained`, with explicit branches for `failed`, `partial_success`, `canceled`, and `pending_verification`.
- **Dependency-Group Locking & Conflict Protection**:
  - Every run freezes `projectId`, `boardId`, input version hashes, rule versions, target content group, execution config, candidate slots, and request ID.
  - Separate dependency checks for typography/layout vs. base-image/mask vs. pure canvas position moves (moving a node never invalidates content).
  - Before adoption, re-verify locks and linked versions. Conflicts save as a new candidate instead of overwriting. If the source node was deleted mid-run, route outputs to "Unarchived Results" without resurrecting the deleted node.
- **Idempotency & Billing Safety**:
  - **EYES-managed runs**: Persist intent and unique `requestId` before submission; retries reuse `requestId`; timeouts query status first and enter `pending_verification` if unresolved (zero silent resubmission).
  - **Externally self-managed runs**: Mark isolation/billing/dedup limits clearly, authorize per run, submit only selected asset copies, verify protected versions before importing outputs, and require explicit double-billing acknowledgment on a new slot before manual rerun.
- **Crash-Safe Storage**: Stage → validate → register → flip version pointer atomically. Reconcile interrupted writes by operation ID. Keep an append-only versioned receipt log first (SQLite deferred until search requires it). Open unknown newer schema versions read-only; back up before schema upgrades.

### 5. Unified `design.json` Schema, Deterministic Typography & Cross-Platform Contract (Gemini Audit Patch)
- **Canonical Project Directory Layout**:
  - Store assets by stable content/asset ID with relative paths, SHA-256 content fingerprints, and original display names.
  - Store board snapshots, immutable artifact versions (preview + independent `design.json` source), referenced template snapshots, and applied layout parameters inside the project directory. Exports are derived artifacts.
  - Store machine-specific CLI paths, auth tokens, private sessions, caches, and unsettled run ledgers exclusively under Electron `userData`—never inside project directories.
- **M1 `design.json` Minimum Unified Contract**:
  - Contains `schemaVersion`, `artifactKind` (`poster` | `infographic`), `canvas` (logical width/height, aspect ratio), `templateRef` (`templateId`, `templateVersion`, slot bindings), `layers` (typed immutable/locked image layers, generated background layers, editable text layers with font family/weight/size/color/bounds, and vector connector/container primitives), `provenance` (`intentVersionId`, `executionVersionId`, asset hashes), and `appliedPreferences` (IDs, versions, toggle state).
- **Deterministic Typography & Cross-Platform Layout Consistency**:
  - Bundle a licensed open-source CJK sans-serif font (e.g., Noto Sans SC / Source Han Sans subset) with the application as the deterministic default font for both macOS and Windows.
  - Perform text-bound and overflow measurements in the renderer only after `document.fonts.ready` resolves using SVG DOM `getBBox()` (capturing measured line breaks and bounding boxes back into `design.json`).
  - The local service validates geometry bounds (blocking clipped/overlapping exports), sanitizes exported SVGs (rejecting `<script>`, external URLs, and raster-in-SVG wrappers), and executes deterministic poster PNG compositing via `sharp` (compositing generated background + byte-identical locked product asset + rendered text layers without re-invoking image models).
  - Missing fonts on another machine allow safe preview viewing, block silent fallback export, and require explicit font substitution plus re-measurement before export.
- **Cross-Platform Filesystem Hardening**:
  - Derive safe filenames from stable IDs; normalize and guard against path traversal, symlinks, drive letters, Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`9`, `LPT1`–`9`), case-only collisions, Unicode normalization (NFC/NFD) conflicts, and Windows file-locking (`EBUSY`/`EPERM`) while keeping prior versions intact.
- **Chinese Taxonomy Isolation**:
  - Identify projects, regions, templates, and preferences by opaque stable IDs rather than normalized display names. Keep exact short critiques ("留白", "小一点") bound to their specific region ID so identical strings across different regions never merge.

## Testing Decisions

### Guiding Principles
- Test **external behavior at the highest practical seam**, never brittle internal implementation details.
- Preserve all upstream test suites and assertions; never skip failing tests or weaken assertions to go green.
- Enforce strict **evidence tiering**:
  - **Build / CI**: Automated cold build, typecheck, unit/contract suites, and packaged self-check on both `macos-15` (arm64) and `windows-2025` (x64) with zero paid model calls or secrets.
  - **Isolated Fault Injection**: Deterministic state-machine interleaving (100-step fixed-seed concurrency), mock billing server faults, filesystem lock/conflict injection, and process-tree cleanup tests.
  - **Real Device**: Native `.app` (macOS arm64) and packaged Windows 11 x64 directory launches outside source/global Node, IME/HiDPI/shortcut checks, and A22 performance benchmarks (100 nodes, thirty 2K images; cold start median ≤ 4 s, interaction P95 ≤ 100 ms per platform independently).
  - **Real Model**: End-to-end unhinted vision reading (A06), cross-layer real raster generation with event/file binding (A07), layered poster generation (A14), and Windows independent real generation (A40).
  - **Cross-Platform Round-Trip**: Dual-direction project handoff (Mac → Win → Mac poster; Win → Mac → Win infographic) and same-commit matrix sign-off (A41–A45).

### Three Primary Test Seams
1. **Local Authority Service Contract Seam** (HTTP/IPC commands + filesystem state): Tests session auth & origin enforcement (A03), lock & concurrency protection (A08, A18), external out-of-bounds modification recovery (A19), mock-billing idempotency & pending verification (A20), crash/interruption & read-only future-version handling (A21), Chinese ID/region isolation (A17), and cross-platform path/privacy/file-lock sanitization (A42, A44).
2. **Dual-Layer Agent Adapter & Process Seam** (capability probe + isolated fixture + live authorized provider): Tests zero-cost discovery & versioned caching (A05), unhinted vision + crop fidelity (A06), real raster generation binding (A07, A40), layer switching & refusal of invalid downgrades/unapproved spend (A10–A13), Windows trusted executable resolution (A37), and process-tree cancellation/exit cleanup (A38).
3. **Packaged Desktop & Workbench UI Seam** (packaged Electron app + `ego-browser` for web/UI harness): Tests upstream reproducible CI matrix (A01, A35), Finder / Explorer packaged startup & bundled `sharp` decoding (A02, A36), native Mac & Win IME/shortcut/HiDPI interaction (A04, A39), minimal creation path (A09), poster & 4/6-slot SVG infographic rendering & preference toggles (A14–A16), cross-platform font & round-trip fidelity (A41, A43), performance budget (A22), and single-/dual-platform sign-off (A23, A45).

### Prior Art
- Reuse and extend upstream Retake Whiteboard test scripts (`host-kit:test`, `workspace-shell-v0:test`, `execution-output-selection-v0:test`, `codex-app-server:test`, `artifact-v0:test`, `generation-task-workbench-v0:test`, `board-mutation-serialization:test`, `snapshot-safety:test`, `mcp:test`, `plugin:package:test`), migrating Unix inline environment prefixes to cross-platform Node launchers so identical assertions run on both macOS and Windows.

## Out of Scope

- **M2 Delivery & Extensions**: `.dmg` / Squirrel.Windows installer creation, Apple notarization, Windows code signing, upgrade/rollback installer verification (A26, A46–A48), second real adapter swapping (A24), restricted external CLI/MCP exposure (A25), and web case clipping (A27).
- **M3 Aesthetic Learning**: Brand/project scoped retrieval & index rebuild (A28), automated preference suggestion workflow (A29), and 20-case blind A/B evaluation (A30).
- **M4 Multi-Media Expansion**: Commercial/data layout packs, Blender 3D integration, video/animation adapters, and reusable multi-step workflow orchestration UI (A31–A34).
- **Explicit Non-Goals for M0/M1**: Cloud sync, multi-user real-time collaboration, cross-machine login/session migration, cross-machine live job takeover, general-purpose node programming UI, permanent console/workflow panels, Intel Mac, Windows ARM, and Linux support.

## Further Notes

- **Milestone Gate**: All M0 and M1 tickets are published upfront for full dependency visibility, but autonomous execution stops after M0 completion and evidence review so the user can re-estimate M1 effort and verify real-device prerequisites (including Windows 11 x64 hardware access).
- **Double-Platform Sign-Off Rule**: Mac may ship an internal M1 beta after passing Mac A23 independently, provided no shared data-corruption or permission bug exists. Full M1 cross-platform sign-off (A45) requires identical candidate commit SHA, both platforms' real-device evidence (Mac outputs never substitute for Windows generation), bidirectional project round-trip, and independent A22 performance compliance.
- **Model Execution Policy for Development Agents**: Coordinator runs on `gemini-4-neon` (`high`); workers run on `codex` (`gpt-6.3-astra`, `high` for implementation, `xhigh` for independent review and tough debugging, with standard service tier—never fast mode).
