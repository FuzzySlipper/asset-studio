---
title: Studio Project Management (Mini-Den)
type: spec
status: active
tags: [project-management, docs, tasks, crew]
summary: Lightweight per-project Markdown docs, SQLite task tracking, handoff notes, and opt-in crew-services nudges for Asset Studio.
pinned: true
---

# Studio Project Management (Mini-Den)

Asset Studio provides an opt-in, lightweight project management layer inspired by `den-services`, tailored for Studio-only projects that do not run a separate Postgres/Den stack.

## Design Principles

1. **Disk-first Markdown docs** — `.md` files remain plain git-tracked files in the repo, progressively enhanced with optional YAML frontmatter (`title`, `type`, `status`, `tags`, `summary`, `pinned`, `assets`).
2. **SQLite-backed tasks** — Tasks, dependencies, milestones, optional review records, and activity events live in the project's pure-Go SQLite store (`internal/store`) so thousands of metadata/pointer updates never create git churn.
3. **Enabled by default (opt-out for external trackers)** — Docs, tasks, milestones, and handoff are enabled out of the box for all Studio projects so external users get full project management with zero config. Den-backed repos can opt out via `projectManagement.tasks.enabled: false` in `asset-studio.json`. Crew-services integration remains opt-in (`projectManagement.crew.enabled: true`).
4. **Optional, unmandated `review` status** — Tasks support `backlog | planned | in_progress | review | blocked | done | cancelled` and optional review records (linked to Studio `ReviewBatch` drops), without blocking direct `in_progress -> done` transitions.
5. **Opt-in crew-services fabric (Phase 4)** — Task actor/assignee/reviewer fields accept plain names or Crew addresses (`<scope>.<seat>` and `s/<hex>`), backed by a single committed `TaskEvent` boundary and an idempotent `crew_deliveries` log so replays never double-nudge.

## Configuration (`asset-studio.json`)

```json
{
  "projectManagement": {
    "meta": {
      "description": "Project summary",
      "status": "active",
      "tags": ["game"]
    },
    "docs": {
      "enabled": true,
      "roots": ["wiki", "docs"],
      "includeRootMarkdown": true,
      "writable": true,
      "templatesDir": "docs/_templates"
    },
    "tasks": {
      "enabled": true,
      "defaultReviewStatus": true
    },
    "crew": {
      "enabled": false,
      "scope": "my-project",
      "sender": "my-project.studio",
      "defaultPolicy": "next_turn"
    }
  }
}
```

## Phased Rollout

- [x] **Phase 1 — Docs, Frontmatter & In-Browser Editor**: `internal/docs` scanner/frontmatter/backlinks/search, `/api/v1/.../docs*` routes, `studio doc` CLI (`--json`), `<MarkdownView>`, `DocsView.tsx` (folders/types/tags, split editor, frontmatter bar, outline, backlinks), and Markdown preview in `TextFileView.tsx`.
- [x] **Phase 2 — Tasks, Milestones, Optional Reviews & Studio Links**: SQLite `tasks`, `task_deps`, `task_links`, `task_reviews`, `task_events`, `crew_deliveries`, `milestones`, REST + SSE `/api/v1/.../tasks*`, `studio task` CLI (including `studio task next`), Kanban/List UI + slide-over Task Detail drawer + Asset Inspector bridge.
- [x] **Phase 3 — Project Home, Handoff Scratchpad & Hub Rollup**: SQLite `project_handoff`, `studio handoff get|set|clear` CLI, `GET .../pm-overview` & `GET /api/v1/hub/overview`, upgraded `Overview` tab with inline editable Handoff card, Active Work / Next Available / Milestone cards, Pinned & Recent Docs, and cross-project Hub Rollup view (`?tab=hub`).
- [x] **Phase 4 — Opt-In Crew-Services Integration**: `internal/crew` (`CLISender` via `crew-agy send` & `crew-agy seat list`), `CrewNotifier` listener on committed `TaskEvent`s, atomic `crew_deliveries` idempotency table, self-nudge suppression, `GET .../crew/status`, `POST .../tasks/{id}/nudge`, `studio task nudge` CLI, live seat autocomplete, and delivery log badges in `TasksView`.
- [x] **Wiki Phase A — Project-Scoped Wiki & Canon Concepts**: Unified `wiki/` + `docs/` scanning with optional `den-wiki` / `novel-crew` compatible `taxonomy.yml` (`types`, `tags`, `topics`), canonical concept `id`, `topic`, `aliases`, `related`, `contradicts`, and read-only story refs (`pov`, `place`, `present`, `start.at`, `parent`). Direct edits are canonical immediately (no approval gating), with alias-aware `[[wikilinks]]` and `concept:<id>` pills, canonical concept infobox + visual asset reference gallery, typed outbound/inbound relationships, 1-click unlinked-mention linking (`POST .../docs/link-mention`), and advisory-only Wiki Health lint (`GET .../docs/lint` / `studio doc lint`).
- [x] **Wiki Phase B — Canon ↔ `studio imggen` Template Hooks & Staleness**: `imggen.ResolveConceptVars` interpolates `{{concept.title}}`, `{{concept.summary}}`, `{{concept.body}}`, `{{concept.aliases}}`, `{{concept.tags}}`, and `{{concept.section.<slug>}}` (both bound via `--concept` and explicit `{{concept.<id>.*}}`) directly from `internal/docs`, embeds concept SHA-256 provenance into `PNGTag.concepts`, `imggen_runs.concept_refs_json`, and `imggen_links.concept_refs_json`, flags stale renders whenever canonical pages change (`GET .../imggen/links?stale=1` / `studio imggen stale`), surfaces reverse-linked Generated Art + stale badges on Wiki Concept Infoboxes, and adds a live **Bind Wiki Concept** picker to the Image Gen Dry-Run Previewer.
- [x] **Wiki Phase C — `novelist` Sidecar, Derived Canon State & Studio-Wide Design Councils**: `internal/plugins/proxy.go` automatically forwards `X-Forwarded-Prefix`, `PluginTabView` supports full-bleed same-origin iframe rendering for server-rendered sidecars (like `novelist serve`), `internal/novelist` adds a sidecar JSON client + `novelist council` background runner (working for both attached novel books and arbitrary Studio project Wiki/Docs), `imggen` render enriches `{{canon.state}}` / `{{canon.<id>.state}}` / `{{canon.<id>.voice}}` when a `novelist` sidecar is attached, and `CouncilsView.tsx` renders council transcripts via `<MarkdownView>` with 1-click Shepherd action-item promotion into Studio PM tasks (`POST .../councils/{id}/promote-task`).
- [x] **Wiki Phase D — Granular Navigation, Topic Hierarchy, Strict Hygiene & `studio_guide` Discovery**: Added passage-level `studio doc grep` (`GET .../docs/grep`) with enclosing heading breadcrumbs, section-level `studio doc get --section <heading>` + `--content-only`, in-place body `studio doc edit` (`POST .../docs/edit`), and `studio doc link-mention`. Enabled `topic.parent` subtree traversal in `list`/`search`/`grep` and nested topic trees in `DocsView.tsx`, upgraded `studio doc taxonomy` (`GET .../docs/taxonomy`) to a full coverage/unsorted/drift rollup, added `missing_frontmatter` / `missing_topic` / `missing_summary` lint checks with `studio doc lint --strict [--fail-on warning|info]`, added `--project <hub-id>` Hub project resolution, and added `studio guide [domain]` plus a lightweight zero-dependency stdio MCP server (`studio mcp`) exposing a single progressive discovery tool (`studio_guide`).
