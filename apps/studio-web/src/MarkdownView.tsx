import type { ComponentChildren } from 'preact';
import { useMemo } from 'preact/hooks';
import type { LinkifierRule } from '@asset-studio/editor-data';
import type { ConceptIndexEntry } from './api.js';
import { LinkifiedText } from './DataEditorView.js';

export interface MarkdownViewProps {
  markdown: string;
  docPath?: string;
  concepts?: ConceptIndexEntry[];
  resolveMediaUrl?: (ref: string) => string;
  linkifiers?: LinkifierRule[];
  onOpenDoc?: (target: string) => void;
  onOpenAsset?: (assetId: string) => void;
  onOpenTask?: (taskId: number) => void;
  onToggleCheckbox?: (lineIndex: number, checked: boolean) => void;
}

/** GitHub-style heading slugger matching internal/docs/parser.go SlugifyHeading. */
export function slugifyHeading(text: string): string {
  const clean = text
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/(\*\*|__|~~|[*_`])/g, '')
    .trim()
    .toLowerCase();
  let out = '';
  let prevDash = false;
  for (const ch of clean) {
    if (/[\p{L}\p{N}]/u.test(ch)) {
      out += ch;
      prevDash = false;
    } else if (ch === '-' || ch === '_' || /\s/.test(ch)) {
      if (!prevDash && out.length > 0) {
        out += '-';
        prevDash = true;
      }
    }
  }
  out = out.replace(/^-+|-+$/g, '');
  return out || 'section';
}

function isSafeHref(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed.startsWith('javascript:') || trimmed.startsWith('vbscript:') || trimmed.startsWith('data:text/html')) {
    return false;
  }
  return true;
}

function resolveDocTarget(currentDocPath: string | undefined, rawTarget: string): string {
  const clean = rawTarget.split('#')[0].trim();
  if (!clean) return '';
  if (clean.startsWith('/')) return clean.replace(/^\/+/, '');
  if (!currentDocPath || clean.startsWith('docs/')) return normalizeRelPath(clean);
  const parts = currentDocPath.replace(/\\/g, '/').split('/');
  parts.pop();
  return normalizeRelPath([...parts, clean].join('/'));
}

function normalizeRelPath(p: string): string {
  const segs = p.replace(/\\/g, '/').split('/');
  const out: string[] = [];
  for (const s of segs) {
    if (!s || s === '.') continue;
    if (s === '..') {
      if (out.length > 0) out.pop();
    } else {
      out.push(s);
    }
  }
  return out.join('/');
}

interface ConceptLookup {
  resolve: (raw: string) => ConceptIndexEntry | undefined;
}

function buildConceptLookup(concepts?: ConceptIndexEntry[]): ConceptLookup | undefined {
  if (!concepts || concepts.length === 0) return undefined;
  const byPath = new Map<string, ConceptIndexEntry>();
  const byID = new Map<string, ConceptIndexEntry>();
  const byTitle = new Map<string, ConceptIndexEntry>();
  const byAlias = new Map<string, ConceptIndexEntry>();
  const byBase = new Map<string, ConceptIndexEntry[]>();

  for (const c of concepts) {
    const lp = c.path.toLowerCase();
    byPath.set(lp, c);
    byPath.set(lp.replace(/\.md$/, ''), c);
    if (c.id) byID.set(c.id.toLowerCase(), c);
    if (c.title) byTitle.set(c.title.trim().toLowerCase(), c);
    for (const a of c.aliases ?? []) {
      const la = a.trim().toLowerCase();
      if (la && !byAlias.has(la)) byAlias.set(la, c);
    }
    const base = lp.split('/').pop()?.replace(/\.md$/, '') ?? '';
    if (base) {
      const list = byBase.get(base) ?? [];
      list.push(c);
      byBase.set(base, list);
    }
  }

  return {
    resolve(raw: string): ConceptIndexEntry | undefined {
      const clean = raw
        .trim()
        .replace(/^(concept|doc):/i, '')
        .split('#')[0]
        .replace(/^\/+/, '')
        .toLowerCase();
      if (!clean) return undefined;
      return (
        byPath.get(clean) ??
        byPath.get(`${clean}.md`) ??
        byID.get(clean) ??
        byTitle.get(clean) ??
        byAlias.get(clean) ??
        (() => {
          const base = clean.split('/').pop()?.replace(/\.md$/, '') ?? '';
          const cands = byBase.get(base);
          return cands && cands.length === 1 ? cands[0] : undefined;
        })()
      );
    },
  };
}

function conceptTooltip(c: ConceptIndexEntry): string {
  const head = `[${c.type}] ${c.title}`;
  return c.summary ? `${head} — ${c.summary}` : `${head} (${c.path})`;
}

interface InlineCtx {
  docPath?: string;
  conceptLookup?: ConceptLookup;
  resolveMediaUrl?: (ref: string) => string;
  linkifiers: LinkifierRule[];
  onOpenDoc?: (target: string) => void;
  onOpenAsset?: (assetId: string) => void;
  onOpenTask?: (taskId: number) => void;
}

const INLINE_TOKEN_RE =
  /(`[^`]+`|!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)|\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)|\[\[([^\]|]+)(?:\|([^\]]+))?\]\]|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\*([^*\n]+)\*|_([^_\n]+)_|\b(doc|asset|concept):([A-Za-z0-9_./-]+)|(?<![A-Za-z0-9_])#(\d+)\b)/g;

function renderInline(text: string, ctx: InlineCtx, keyPrefix: string): ComponentChildren[] {
  const nodes: ComponentChildren[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  const re = new RegExp(INLINE_TOKEN_RE.source, 'g');
  let tokIdx = 0;

  const pushPlain = (segment: string) => {
    if (!segment) return;
    if (ctx.linkifiers.length > 0) {
      nodes.push(<LinkifiedText key={`${keyPrefix}-t-${tokIdx++}`} text={segment} rules={ctx.linkifiers} />);
    } else {
      nodes.push(segment);
    }
  };

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIdx) {
      pushPlain(text.slice(lastIdx, match.index));
    }
    const k = `${keyPrefix}-${tokIdx++}`;
    const full = match[0];

    if (full.startsWith('`')) {
      nodes.push(<code key={k} class="as-md-code-inline">{full.slice(1, -1)}</code>);
    } else if (match[3] !== undefined) {
      // Image ![alt](src "title")
      const alt = match[2] ?? '';
      const rawSrc = match[3];
      const title = match[4];
      const isExternal = /^https?:\/\//i.test(rawSrc) || rawSrc.startsWith('/media/') || rawSrc.startsWith('/api/');
      const src = isExternal ? rawSrc : ctx.resolveMediaUrl ? ctx.resolveMediaUrl(rawSrc) : rawSrc;
      nodes.push(
        <img
          key={k}
          class="as-md-img"
          src={src}
          alt={alt}
          title={title || alt}
          loading="lazy"
        />,
      );
    } else if (match[6] !== undefined) {
      // Link [label](href "title")
      const label = match[5];
      const href = match[6];
      const title = match[7];
      if (!isSafeHref(href)) {
        nodes.push(label);
      } else if (href.startsWith('asset:') && ctx.onOpenAsset) {
        const assetId = href.slice('asset:'.length);
        nodes.push(
          <a
            key={k}
            href={`#asset:${assetId}`}
            class="as-md-ref-pill as-md-ref-asset"
            title={`Open asset ${assetId}`}
            onClick={(e) => {
              e.preventDefault();
              ctx.onOpenAsset?.(assetId);
            }}
          >
            {label}
          </a>,
        );
      } else if ((href.startsWith('doc:') || href.startsWith('concept:')) && ctx.onOpenDoc) {
        const target = href.replace(/^(doc|concept):/, '');
        const resolved = ctx.conceptLookup?.resolve(target);
        const broken = Boolean(ctx.conceptLookup && !resolved);
        nodes.push(
          <a
            key={k}
            href={`#doc:${resolved?.path ?? target}`}
            class={broken ? 'as-md-ref-pill as-md-ref-broken' : 'as-md-link'}
            title={title || (resolved ? conceptTooltip(resolved) : broken ? `Unresolved concept/page: ${target}` : target)}
            onClick={(e) => {
              e.preventDefault();
              ctx.onOpenDoc?.(resolved?.path ?? target);
            }}
          >
            {label}
          </a>,
        );
      } else if (href.startsWith('#')) {
        const anchor = href.slice(1);
        nodes.push(
          <a
            key={k}
            href={href}
            class="as-md-link"
            onClick={(e) => {
              e.preventDefault();
              const el = document.getElementById(`md-h-${anchor}`);
              el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
          >
            {label}
          </a>,
        );
      } else if (!/^https?:\/\//i.test(href) && !href.startsWith('mailto:') && href.split('#')[0].toLowerCase().endsWith('.md') && ctx.onOpenDoc) {
        const resolved = resolveDocTarget(ctx.docPath, href);
        nodes.push(
          <a
            key={k}
            href={`#doc:${resolved}`}
            class="as-md-link"
            title={title || resolved}
            onClick={(e) => {
              e.preventDefault();
              ctx.onOpenDoc?.(resolved);
            }}
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(
          <a key={k} href={href} title={title} class="as-md-link" target="_blank" rel="noreferrer">
            {label}
          </a>,
        );
      }
    } else if (match[8] !== undefined) {
      // Wikilink [[target|label]]
      const target = match[8].trim();
      const resolved = ctx.conceptLookup?.resolve(target);
      const label = (match[9] ?? resolved?.title ?? target).trim();
      const broken = Boolean(ctx.conceptLookup && !resolved);
      if (ctx.onOpenDoc) {
        nodes.push(
          <a
            key={k}
            href={`#doc:${resolved?.path ?? target}`}
            class={`as-md-ref-pill ${broken ? 'as-md-ref-broken' : 'as-md-ref-doc'}`}
            title={resolved ? conceptTooltip(resolved) : broken ? `Unresolved wikilink: ${target}` : `Open doc ${target}`}
            onClick={(e) => {
              e.preventDefault();
              ctx.onOpenDoc?.(resolved?.path ?? target);
            }}
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(<span key={k} class={`as-md-ref-pill ${broken ? 'as-md-ref-broken' : ''}`}>{label}</span>);
      }
    } else if (match[10] !== undefined || match[11] !== undefined) {
      const inner = match[10] ?? match[11];
      nodes.push(<strong key={k}>{renderInline(inner, ctx, `${k}-b`)}</strong>);
    } else if (match[12] !== undefined) {
      nodes.push(<del key={k}>{renderInline(match[12], ctx, `${k}-s`)}</del>);
    } else if (match[13] !== undefined || match[14] !== undefined) {
      const inner = match[13] ?? match[14];
      nodes.push(<em key={k}>{renderInline(inner, ctx, `${k}-i`)}</em>);
    } else if (match[15] !== undefined && match[16] !== undefined) {
      const kind = match[15];
      const target = match[16].replace(/[.,;:!?)]+$/, '');
      const trail = match[16].slice(target.length);
      if (kind === 'asset' && ctx.onOpenAsset) {
        nodes.push(
          <a
            key={k}
            href={`#asset:${target}`}
            class="as-md-ref-pill as-md-ref-asset"
            onClick={(e) => {
              e.preventDefault();
              ctx.onOpenAsset?.(target);
            }}
          >
            asset:{target}
          </a>,
        );
      } else if ((kind === 'doc' || kind === 'concept') && ctx.onOpenDoc) {
        const resolved = ctx.conceptLookup?.resolve(target);
        const broken = Boolean(ctx.conceptLookup && !resolved);
        nodes.push(
          <a
            key={k}
            href={`#doc:${resolved?.path ?? target}`}
            class={`as-md-ref-pill ${broken ? 'as-md-ref-broken' : 'as-md-ref-doc'}`}
            title={resolved ? conceptTooltip(resolved) : broken ? `Unresolved ${kind}: ${target}` : `Open ${kind} ${target}`}
            onClick={(e) => {
              e.preventDefault();
              ctx.onOpenDoc?.(resolved?.path ?? target);
            }}
          >
            {resolved ? resolved.title : `${kind}:${target}`}
          </a>,
        );
      } else {
        nodes.push(<code key={k} class="as-md-code-inline">{kind}:{target}</code>);
      }
      if (trail) nodes.push(trail);
    } else if (match[17] !== undefined) {
      const tid = Number(match[17]);
      if (ctx.onOpenTask && Number.isFinite(tid) && tid > 0) {
        nodes.push(
          <a
            key={k}
            href={`#task:${tid}`}
            class="as-md-ref-pill as-md-ref-task"
            title={`Open task #${tid}`}
            onClick={(e) => {
              e.preventDefault();
              ctx.onOpenTask?.(tid);
            }}
          >
            #{tid}
          </a>,
        );
      } else {
        pushPlain(full);
      }
    }

    lastIdx = re.lastIndex;
  }

  if (lastIdx < text.length) {
    pushPlain(text.slice(lastIdx));
  }
  return nodes;
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  if (!t.includes('|')) return false;
  const cells = t.replace(/^\||\|$/g, '').split('|');
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());
}

function parseTableAlignments(line: string): Array<'left' | 'center' | 'right'> {
  return splitTableRow(line).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

function isHorizontalRule(trimmed: string): boolean {
  return /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed.replace(/\s+/g, ''));
}

export function MarkdownView({
  markdown,
  docPath,
  concepts,
  resolveMediaUrl,
  linkifiers = [],
  onOpenDoc,
  onOpenAsset,
  onOpenTask,
  onToggleCheckbox,
}: MarkdownViewProps) {
  const conceptLookup = useMemo(() => buildConceptLookup(concepts), [concepts]);
  const rendered = useMemo(() => {
    const ctx: InlineCtx = { docPath, conceptLookup, resolveMediaUrl, linkifiers, onOpenDoc, onOpenAsset, onOpenTask };
    const lines = markdown.replace(/\r\n/g, '\n').split('\n');
    const blocks: ComponentChildren[] = [];
    const slugCounts = new Map<string, number>();

    let i = 0;
    let blockKey = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i++;
        continue;
      }

      // Fenced code block
      const fenceMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
      if (fenceMatch) {
        const fence = fenceMatch[1];
        const lang = fenceMatch[2].trim();
        const codeLines: string[] = [];
        i++;
        while (i < lines.length) {
          const ct = lines[i].trim();
          if (ct.startsWith(fence[0].repeat(fence.length)) && ct.slice(fence.length).trim() === '') {
            i++;
            break;
          }
          codeLines.push(lines[i]);
          i++;
        }
        const codeText = codeLines.join('\n');
        blocks.push(
          <div key={`b-${blockKey++}`} class="as-md-code-block">
            {lang && <div class="as-md-code-lang">{lang}</div>}
            <pre>
              <code>{codeText}</code>
            </pre>
          </div>,
        );
        continue;
      }

      // Heading
      const headingMatch = trimmed.match(/^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const hText = headingMatch[2];
        const baseSlug = slugifyHeading(hText);
        const count = slugCounts.get(baseSlug) ?? 0;
        slugCounts.set(baseSlug, count + 1);
        const slug = count > 0 ? `${baseSlug}-${count}` : baseSlug;
        const id = `md-h-${slug}`;
        const children = renderInline(hText, ctx, `h-${blockKey}`);
        const k = `b-${blockKey++}`;
        if (level === 1) blocks.push(<h1 key={k} id={id}>{children}</h1>);
        else if (level === 2) blocks.push(<h2 key={k} id={id}>{children}</h2>);
        else if (level === 3) blocks.push(<h3 key={k} id={id}>{children}</h3>);
        else if (level === 4) blocks.push(<h4 key={k} id={id}>{children}</h4>);
        else if (level === 5) blocks.push(<h5 key={k} id={id}>{children}</h5>);
        else blocks.push(<h6 key={k} id={id}>{children}</h6>);
        i++;
        continue;
      }

      // Horizontal rule
      if (isHorizontalRule(trimmed)) {
        blocks.push(<hr key={`b-${blockKey++}`} class="as-md-hr" />);
        i++;
        continue;
      }

      // Blockquote / GitHub Alert (`> [!NOTE]`)
      if (trimmed.startsWith('>')) {
        const quoteLines: string[] = [];
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
          i++;
        }
        const alertMatch = quoteLines[0]?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
        if (alertMatch) {
          const alertKind = alertMatch[1].toLowerCase();
          const restFirst = alertMatch[2]?.trim();
          const bodyLines = restFirst ? [restFirst, ...quoteLines.slice(1)] : quoteLines.slice(1);
          blocks.push(
            <div key={`b-${blockKey++}`} class={`as-md-alert as-md-alert-${alertKind}`}>
              <div class="as-md-alert-title">{alertMatch[1].toUpperCase()}</div>
              <div class="as-md-alert-body">
                {bodyLines.map((bl, idx) =>
                  bl.trim() ? <p key={idx}>{renderInline(bl, ctx, `al-${blockKey}-${idx}`)}</p> : null,
                )}
              </div>
            </div>,
          );
        } else {
          blocks.push(
            <blockquote key={`b-${blockKey++}`} class="as-md-quote">
              {quoteLines.map((ql, idx) =>
                ql.trim() ? <p key={idx}>{renderInline(ql, ctx, `q-${blockKey}-${idx}`)}</p> : null,
              )}
            </blockquote>,
          );
        }
        continue;
      }

      // GFM Table
      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const headers = splitTableRow(line);
        const aligns = parseTableAlignments(lines[i + 1]);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        const bk = blockKey++;
        blocks.push(
          <div key={`b-${bk}`} class="as-md-table-wrap">
            <table class="as-md-table">
              <thead>
                <tr>
                  {headers.map((h, ci) => (
                    <th key={ci} style={`text-align:${aligns[ci] ?? 'left'}`}>
                      {renderInline(h, ctx, `th-${bk}-${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, ri) => (
                  <tr key={ri}>
                    {headers.map((_, ci) => (
                      <td key={ci} style={`text-align:${aligns[ci] ?? 'left'}`}>
                        {renderInline(row[ci] ?? '', ctx, `td-${bk}-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        continue;
      }

      // Unordered / Ordered list (supports task checkboxes `- [ ]` / `- [x]`)
      const ulMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
      const olMatch = line.match(/^(\s*)\d+[.)]\s+(.*)$/);
      if (ulMatch || olMatch) {
        const ordered = Boolean(olMatch);
        const listItems: Array<{ text: string; lineIndex: number; indent: number; checkbox?: boolean }> = [];
        while (i < lines.length) {
          const cur = lines[i];
          const m = ordered ? cur.match(/^(\s*)\d+[.)]\s+(.*)$/) : cur.match(/^(\s*)[-*+]\s+(.*)$/);
          if (!m) break;
          const indent = Math.min(3, Math.floor(m[1].length / 2));
          let itemText = m[2];
          let checkbox: boolean | undefined;
          const cbMatch = itemText.match(/^\[([ xX])\]\s+(.*)$/);
          if (!ordered && cbMatch) {
            checkbox = cbMatch[1].toLowerCase() === 'x';
            itemText = cbMatch[2];
          }
          listItems.push({ text: itemText, lineIndex: i, indent, checkbox });
          i++;
        }
        const bk = blockKey++;
        const Tag = ordered ? 'ol' : 'ul';
        blocks.push(
          <Tag key={`b-${bk}`} class="as-md-list">
            {listItems.map((it, idx) => (
              <li
                key={idx}
                class={it.checkbox !== undefined ? 'as-md-task-item' : undefined}
                style={it.indent > 0 ? `margin-left:${it.indent * 18}px` : undefined}
              >
                {it.checkbox !== undefined && (
                  <input
                    type="checkbox"
                    checked={it.checkbox}
                    disabled={!onToggleCheckbox}
                    onChange={() => onToggleCheckbox?.(it.lineIndex, !it.checkbox)}
                  />
                )}
                <span>{renderInline(it.text, ctx, `li-${bk}-${idx}`)}</span>
              </li>
            ))}
          </Tag>,
        );
        continue;
      }

      // Paragraph (accumulate consecutive plain lines)
      const paraLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i];
        const ct = cur.trim();
        if (
          !ct ||
          /^#{1,6}\s+/.test(ct) ||
          /^(`{3,}|~{3,})/.test(ct) ||
          ct.startsWith('>') ||
          isHorizontalRule(ct) ||
          /^(\s*)[-*+]\s+/.test(cur) ||
          /^(\s*)\d+[.)]\s+/.test(cur) ||
          (cur.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
        ) {
          break;
        }
        paraLines.push(ct);
        i++;
      }
      const bk = blockKey++;
      blocks.push(
        <p key={`b-${bk}`} class="as-md-p">
          {renderInline(paraLines.join(' '), ctx, `p-${bk}`)}
        </p>,
      );
    }

    return blocks;
  }, [markdown, docPath, conceptLookup, resolveMediaUrl, linkifiers, onOpenDoc, onOpenAsset, onOpenTask, onToggleCheckbox]);

  return <div class="as-md-body">{rendered}</div>;
}
