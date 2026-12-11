import type { LinkifierRule } from './types.js';

export interface LinkToken {
  kind: 'text' | 'link';
  text: string;
  href?: string;
  title?: string;
}

interface CompiledRule {
  re: RegExp;
  urlTemplate: string;
  label?: string;
}

function isSafeHref(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('den://') ||
    trimmed.startsWith('wiki://')
  );
}

/**
 * Splits prose into safe text + link tokens using project-configured `linkifiers`
 * (e.g. `#10567` -> Den task, `DEC-01` -> den-wiki) without ever constructing raw HTML.
 */
export function tokenizeWithLinkifiers(text: string, rules: LinkifierRule[] = []): LinkToken[] {
  if (!text) return [];
  const compiled: CompiledRule[] = [];
  for (const r of rules) {
    if (!r.pattern || !r.url) continue;
    try {
      compiled.push({
        re: new RegExp(r.pattern, 'g'),
        urlTemplate: r.url,
        label: r.label || r.name,
      });
    } catch {
      // ignore invalid user regex
    }
  }
  if (compiled.length === 0) {
    return [{ kind: 'text', text }];
  }

  let tokens: LinkToken[] = [{ kind: 'text', text }];
  for (const rule of compiled) {
    const next: LinkToken[] = [];
    for (const tok of tokens) {
      if (tok.kind !== 'text') {
        next.push(tok);
        continue;
      }
      rule.re.lastIndex = 0;
      let cursor = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.re.exec(tok.text)) !== null) {
        if (m[0].length === 0) {
          rule.re.lastIndex++;
          continue;
        }
        if (m.index > cursor) {
          next.push({ kind: 'text', text: tok.text.slice(cursor, m.index) });
        }
        const href = rule.urlTemplate.replace(/\$(\d+)/g, (_, idxStr) => {
          const idx = Number(idxStr);
          return m?.[idx] ?? '';
        });
        if (isSafeHref(href)) {
          next.push({
            kind: 'link',
            text: m[0],
            href,
            title: rule.label ? `${rule.label}: ${m[0]}` : href,
          });
        } else {
          next.push({ kind: 'text', text: m[0] });
        }
        cursor = m.index + m[0].length;
      }
      if (cursor < tok.text.length) {
        next.push({ kind: 'text', text: tok.text.slice(cursor) });
      }
    }
    tokens = next;
  }
  return tokens;
}
