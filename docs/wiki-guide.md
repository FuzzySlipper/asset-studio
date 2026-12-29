---
id: wiki-guide
title: Project Wiki Guide (Agents & Humans)
type: reference
status: active
tags: [wiki, docs, taxonomy, agents]
summary: How to structure, navigate, edit, and lint project-scoped Markdown wikis in Asset Studio using studio doc.
pinned: true
---

# Project Wiki Guide (Agents & Humans)

Asset Studio turns a project's git-tracked Markdown files (`wiki/` and `docs/`, plus root `*.md`) into a structured, hypertextual knowledge base with topic hierarchies, canonical concepts, alias-aware `[[wikilinks]]`, typed relations, unlinked-mention detection, and lint checks.

Everything lives on disk as plain Markdown + an optional `taxonomy.yml`. Direct edits are canonical immediately.

## 1. Progressive Exploration Workflow (Start Here)

Prefer granular pulls over dumping whole files into context:

1. **Map the wiki first** — inspect topics, hierarchy, overview pages, unsorted pages, and drift:
   ```bash
   studio doc taxonomy [--project <hub-id> | --dir <path>] [--json]
   ```
2. **Locate exact passages** — search by literal text or `--regex`, scoped to a topic subtree, folder, or page. Every match returns its line number, context lines, and enclosing heading breadcrumb:
   ```bash
   studio doc grep "<pattern>" --topic <topic> [--regex] [--context 2] [--json]
   studio doc grep "<pattern>" --folder wiki/characters [--json]
   studio doc grep "<pattern>" --path <path-or-id-or-alias> [--json]
   ```
3. **Read only the section you need** — pass the heading text, slug, or grep breadcrumb (`Parent > Child`):
   ```bash
   studio doc get <path-or-id-or-alias> --section "<heading>" [--json]
   ```
   Or pull raw Markdown without relation/mention metadata:
   ```bash
   studio doc get <path-or-id-or-alias> --content-only [--json]
   ```
   Or pull the full graph (headings, outbound relations, grouped inbound backlinks, unlinked mentions):
   ```bash
   studio doc get <path-or-id-or-alias> [--json]
   ```
4. **Rank-search or browse by facet** (filtering by a parent `--topic` automatically includes all child subtopics unless `--exact-topic` is set):
   ```bash
   studio doc search "<query>" [--topic <topic>] [--type <type>] [--tag <tag>] [--json]
   studio doc list [--topic <topic>] [--exact-topic] [--type <type>] [--status <status>] [--folder <dir>] [--pinned] [--json]
   ```

> [!TIP]
> You can target any registered Studio Hub project from any directory with `--project <hub-id>` (run `studio guide projects` to list registered Hub projects and see which ones have `wiki/` or `taxonomy.yml`).

## 2. Setting Up Structure (`taxonomy.yml` & Frontmatter)

To prevent a wiki from turning into a pile of random `.md` files, add a `taxonomy.yml` at the project root (or `wiki/taxonomy.yml`):

```yaml
version: 1
types:
  - name: concept
    description: Canonical mechanic, rule, or technical definition
  - name: character
    description: Character sheet with appearance cues and visual refs
  - name: place
    description: Location, landmark, or biome
tags:
  - name: canon
    description: Authoritative reference page
  - name: lighting
    description: Lighting and atmosphere notes
topics:
  - name: world
    description: Top-level worldbuilding umbrella
  - name: cast
    description: Main characters and factions
    parent: world
    overview: wiki/cast/overview.md
  - name: locations
    description: Regions and landmarks
    parent: world
```

### Canonical Page Frontmatter (`wiki/`)

Give every page under `wiki/` a YAML frontmatter header (one concept, one page):

```yaml
---
id: smoke-ranger
title: Smoke Ranger
type: character
status: active          # active | draft | superseded | archived
topic: cast             # most specific topic from taxonomy.yml
aliases: [VDTM Ranger, Ash Scout]
tags: [canon]
summary: One-line canonical summary shown in hover tooltips and indexes.
related: [vdtm-bake]
contradicts: []
assets: [characters/vdtm_smoke_ranger]
pinned: false
updated: 2026-12-28
---
```

* **`id`** defaults to the filename slug if omitted; explicit IDs make links resilient to file moves.
* **`aliases`** match `[[wikilinks]]`, `studio doc get <alias>`, search, and unlinked-mention detection.
* **`related` / `contradicts`** create typed edges in the relation graph (alongside read-only story refs `pov`, `place`, `present`, `start.at`, `parent`).
* **`assets`** populate the visual reference gallery on the page's Concept Infobox in Studio Hub.
* Arbitrary custom YAML keys and comments are preserved untouched by `studio doc meta` and `studio doc edit`.

## 3. Hypertext Linking Conventions

All of these resolve cleanly in both the CLI graph and the Studio web UI (`DocsView` / `MarkdownView`):

* `[[target]]` or `[[target|Display Label]]` — resolves by path, slug, canonical `id`, title, alias, or unique basename (preferring `wiki/`).
* `concept:<id>` or `doc:<path>` — explicit concept/doc pills.
* `[label](./relative.md)` — standard relative Markdown links.
* `asset:<asset-id>` — clickable Studio asset pill.
* `#<task-id>` — clickable Studio project task pill.

When other pages mention a concept's title or alias in plain prose without linking, `studio doc get <id>` reports them under `unlinkedMentions`. Convert one in place with:

```bash
studio doc link-mention <source-path> <target-id-or-path> [--term "<matched alias>"]
```

## 4. Creating & Editing Pages via CLI

Search before creating (`studio doc search` / `studio doc taxonomy`) so you don't duplicate an existing concept.

```bash
# Scaffold a new page from a taxonomy type or built-in template
studio doc create wiki/concepts/my-concept.md \
  --title "My Concept" \
  --type concept \
  --topic world \
  --aliases "Short Name, Alt Name" \
  --tags "canon" \
  --summary "One-line canonical definition."

# Replace exact text in the Markdown body (preserves frontmatter untouched)
studio doc edit wiki/concepts/my-concept.md \
  --find "old phrasing" \
  --replace "new phrasing" \
  [--occurrence 1] [--expected-sha256 <sha>]

# Patch frontmatter metadata without touching the body
studio doc meta wiki/concepts/my-concept.md \
  --topic cast --status active --tags "canon,lighting" --related "other-concept"
```

## 5. Keeping the Wiki Healthy (`studio doc lint`)

Run lint after adding or refactoring pages:

```bash
studio doc lint [--dir .]                    # advisory report (exit 0)
studio doc lint --strict                     # fail (exit 1) on warnings
studio doc lint --strict --fail-on info      # fail on warnings AND infos (CI / strict wikis)
```

| Severity | Check | Meaning |
| --- | --- | --- |
| `warning` | `broken_link` | Unresolved `[[wikilink]]`, `concept:`, `doc:`, `related`, or `contradicts` target |
| `warning` | `duplicate_id` | Two pages declare the same explicit frontmatter `id` |
| `warning` | `duplicate_alias` | Two pages claim the same alias |
| `warning` | `missing_frontmatter` | Page under `wiki/` has no YAML frontmatter block |
| `warning` | `taxonomy_topic` | Topic in `taxonomy.yml` declares an unknown or cyclic `parent` |
| `info` | `missing_topic` | Page under `wiki/` has no `topic` while `taxonomy.yml` defines topics |
| `info` | `missing_summary` | Page under `wiki/` has no frontmatter `summary` |
| `info` | `taxonomy_type` / `taxonomy_tag` / `taxonomy_topic` | Frontmatter value is not listed in `taxonomy.yml` |
| `info` | `orphan` | Page under `wiki/` has no inbound links (excluding pinned pages and topic overviews) |

## 6. Image Gen Concept Hooks (Optional)

Prompts in `studio imggen` can interpolate canonical wiki pages directly via `{{concept.title}}`, `{{concept.summary}}`, `{{concept.body}}`, `{{concept.aliases}}`, `{{concept.tags}}`, and `{{concept.section.<heading-slug>}}` (or explicit `{{concept.<id>.*}}`). When a canonical page changes, `studio imggen stale` and the wiki Concept Infobox automatically flag renders generated from older page SHAs.

## 7. Quick Reference: CLI & HTTP Endpoints

* **CLI**: `studio doc list | search | grep | get | create | edit | meta | link-mention | lint | taxonomy` (all support `--project`, `--dir`, and `--json`).
* **Discovery**: `studio guide wiki` or MCP tool `studio_guide(topic="wiki")`.
* **HTTP API**: `GET /api/v1/p/{project}/docs`, `/docs/taxonomy`, `/docs/grep`, `/docs/get`, `/docs/lint`, `POST /docs/create`, `POST /docs/edit`, `PATCH /docs/meta`, `PUT /docs/save`, `POST /docs/link-mention`.
