'use strict';
/*
 * Doc-viewer · Markdown renderer (GitHub-flavored, table aware)
 *
 *   window.DocViewerMarkdown.render(text, { baseUri, softBreaks })
 *
 * - GitHub 風格輸出：標題（含錨點）、表格（自動辨識 | a | b | + |---|---|，
 *   含對齊與外框）、任務清單、巢狀清單、引言、圍欄程式碼、參考式連結…
 * - 只輸出白名單標籤/屬性，並過濾 javascript: 之類的危險 URL，
 *   因此可以安全地放進 dangerouslySetInnerHTML。
 *
 * 沒有外部依賴，也不依賴 theme.js。
 */
(function (global) {
    'use strict';

    var MAX_SOURCE_CHARS = 500000;
    var MAX_EMPHASIS_CHARS = 120000;
    var MAX_BLOCK_DEPTH = 12;

    var HARD_BREAK = '\uE004';
    var PUA_OPEN = '\uE000';
    var PUA_CLOSE = '\uE001';

    // ============================================================
    // 文字 / 屬性 轉義
    // ============================================================
    function escapeText(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    function escapeAttrFull(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    // 已經在文字中被轉義過的字串（例如連結 URL）放進屬性時，
    // 只要處理雙引號即可，不能再把 & 轉一次（會變成 &amp;amp;）。
    function attrText(s) {
        return String(s == null ? '' : s).replace(/"/g, '&quot;');
    }

    var NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00A0' };

    function decodeEntities(s) {
        return String(s == null ? '' : s).replace(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, function (m, body) {
            if (body.charAt(0) === '#') {
                var n = (body.charAt(1) === 'x' || body.charAt(1) === 'X')
                    ? parseInt(body.slice(2), 16)
                    : parseInt(body.slice(1), 10);
                if (isFinite(n) && n >= 0 && n <= 0x10FFFF) {
                    try { return String.fromCodePoint(n); } catch (e) { return m; }
                }
                return m;
            }
            var v = NAMED_ENTITIES[body.toLowerCase()];
            return v == null ? m : v;
        });
    }

    // ============================================================
    // URL 安全檢查 / 相對路徑解析
    // ============================================================
    function sanitizeUrl(raw) {
        var s = String(raw == null ? '' : raw).trim();
        if (!s) return null;
        // 去掉控制字元/空白後再判斷 scheme，避免 "java\tscript:" 這類繞過
        var probe = s.replace(/[\u0000-\u0020\u007F]+/g, '');
        if (/^[a-z][a-z0-9+.-]*:/i.test(probe)) {
            if (!/^(?:https?|mailto|ftp|tel):/i.test(probe)) return null;
        }
        return s;
    }

    function resolveUrl(url, base) {
        if (!url) return '';
        if (/^[a-z][a-z0-9+.-]*:/i.test(url) || /^\/\//.test(url) || url.charAt(0) === '#') return url;
        if (!base) return url;
        var origin = 'http://doc-viewer.local';
        try {
            if (global.location && /^https?:/i.test(global.location.origin || '')) origin = global.location.origin;
        } catch (e) {}
        try {
            return new URL(url, new URL(base, origin)).href;
        } catch (e) {
            var q = base.indexOf('#');
            var b = q >= 0 ? base.slice(0, q) : base;
            q = b.indexOf('?');
            if (q >= 0) b = b.slice(0, q);
            var slash = b.lastIndexOf('/');
            return (slash >= 0 ? b.slice(0, slash + 1) : '') + url;
        }
    }

    // ============================================================
    // 單遍 token 掃描（行內原始 HTML / 自動連結 / 程式碼 / 反斜線轉義）
    // ============================================================
    var ALLOWED_TAGS = Object.create(null);
    ['a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'cite', 'code', 'del', 'dfn', 'em',
        'i', 'img', 'ins', 'kbd', 'mark', 'q', 's', 'samp', 'small', 'span',
        'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr', 'details', 'summary', 'hr']
        .forEach(function (t) { ALLOWED_TAGS[t] = true; });

    var ALLOWED_ATTRS = Object.create(null);
    ['href', 'title', 'src', 'alt', 'width', 'height', 'align', 'colspan', 'rowspan']
        .forEach(function (a) { ALLOWED_ATTRS[a] = true; });

    var ATTR_RE = /([A-Za-z_:][-\w:.]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

    function parseAttrs(rest) {
        var out = [];
        var m;
        ATTR_RE.lastIndex = 0;
        while ((m = ATTR_RE.exec(rest))) {
            var val = null;
            if (m[2] != null) val = m[3] != null ? m[3] : (m[4] != null ? m[4] : m[5]);
            out.push([m[1], val]);
            if (m[0] === '') ATTR_RE.lastIndex++;
        }
        return out;
    }

    function sanitizeInlineTag(raw) {
        var m = /^<(\/?)([A-Za-z][\w:-]*)([\s\S]*?)>$/.exec(raw);
        if (!m) return null;
        var closing = !!m[1];
        var name = m[2].toLowerCase();
        var rest = m[3];
        if (!ALLOWED_TAGS[name]) return null;
        if (closing) {
            if (/[^\s/]/.test(rest)) return null;
            return '</' + name + '>';
        }
        var attrs = parseAttrs(rest);
        var out = '<' + name;
        for (var i = 0; i < attrs.length; i++) {
            var key = attrs[i][0].toLowerCase();
            if (!ALLOWED_ATTRS[key]) continue;
            var val = decodeEntities(attrs[i][1] == null ? '' : attrs[i][1]);
            if (key === 'href' || key === 'src') {
                if (!sanitizeUrl(val)) continue;
            }
            out += ' ' + key + '="' + escapeAttrFull(val) + '"';
        }
        if (name === 'a') out += ' target="_blank" rel="noopener noreferrer"';
        if (name === 'img') out += ' loading="lazy"';
        return out + '>';
    }

    // 反斜線轉義 | 程式碼 span | 自動連結 | 行內原始 HTML
    var TOKEN_RE = /\\([!-\/:-@\[-`{-~])|(`+)([\s\S]*?)\2|<((?:https?|ftp|mailto):[^\s<>]+)>|<\/?[A-Za-z][^<>]*>/g;

    function tokenize(raw, ctx) {
        var out = '';
        var last = 0;
        var m;
        TOKEN_RE.lastIndex = 0;
        while ((m = TOKEN_RE.exec(raw))) {
            if (m.index > last) out += escapeText(raw.slice(last, m.index));
            if (m[1] != null) {
                out += stash(ctx, escapeText(m[1]));
            } else if (m[2] != null) {
                var code = m[3].replace(/\n/g, ' ');
                if (code.length > 1 && code.charAt(0) === ' ' && code.charAt(code.length - 1) === ' ' && code.trim()) {
                    code = code.slice(1, -1);
                }
                out += stash(ctx, '<code>' + escapeText(code) + '</code>');
            } else if (m[4] != null) {
                var url = sanitizeUrl(m[4]);
                if (url) {
                    out += stash(ctx, '<a href="' + attrText(resolveUrl(url, ctx.baseUri)) + '" target="_blank" rel="noopener noreferrer">' + escapeText(m[4]) + '</a>');
                } else {
                    out += escapeText(m[0]);
                }
            } else {
                var tag = sanitizeInlineTag(m[0]);
                out += tag == null ? escapeText(m[0]) : stash(ctx, tag);
            }
            last = m.index + m[0].length;
        }
        if (last < raw.length) out += escapeText(raw.slice(last));
        return out;
    }

    // ============================================================
    // 佔位符（避免後續的強調/連結規則破壞已生成的 HTML）
    // ============================================================
    function stash(ctx, html) {
        ctx.store.push(html);
        return PUA_OPEN + (ctx.store.length - 1) + PUA_CLOSE;
    }

    function restore(ctx, html) {
        var out = html;
        var guard = 0;
        while (out.indexOf(PUA_OPEN) >= 0 && guard++ < 20) {
            out = out.replace(/\uE000(\d+)\uE001/g, function (m, n) {
                var v = ctx.store[+n];
                return v == null ? m : v;
            });
        }
        return out;
    }

    function plainText(html) {
        return decodeEntities(String(html == null ? '' : html).replace(/<[^>]*>/g, ''));
    }

    // ============================================================
    // 錨點
    // ============================================================
    function slugify(text) {
        var s = String(text == null ? '' : text).trim().toLowerCase();
        try {
            s = s.replace(/[^\p{L}\p{N}\s\-_]/gu, '');
        } catch (e) {
            s = s.replace(/[^\w\s\u00C0-\uFFFF-]/g, '');
        }
        s = s.replace(/\s+/g, '-');
        return s || 'section';
    }

    function uniqueSlug(ctx, text) {
        var base = slugify(text);
        var slug = base;
        var n = 1;
        while (ctx.slugs[slug]) slug = base + '-' + (n++);
        ctx.slugs[slug] = true;
        return slug;
    }

    // ============================================================
    // 行內規則
    // ============================================================
    function emphasis(s) {
        if (!s) return '';
        if (s.length > MAX_EMPHASIS_CHARS) return s;
        s = s.replace(/\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/g, '<strong><em>$1</em></strong>');
        s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>');
        s = s.replace(/(?<![\w])__(?=\S)([\s\S]*?\S)__(?![\w])/g, '<strong>$1</strong>');
        s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
        s = s.replace(/(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '<em>$1</em>');
        s = s.replace(/(?<![\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/g, '<em>$1</em>');
        return s;
    }

    var IMAGE_INLINE_RE = /!\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\(\s*((?:[^()\s]|\([^()\s]*\))+)(?:\s+"([^"]*)")?\s*\)/g;
    var LINK_INLINE_RE = /\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\(\s*((?:[^()\s]|\([^()\s]*\))+)(?:\s+"([^"]*)")?\s*\)/g;

    function makeImage(ctx, altText, hrefRaw, title) {
        var url = sanitizeUrl(hrefRaw);
        if (!url) return null;
        var alt = plainText(restore(ctx, altText));
        return stash(ctx,
            '<img src="' + attrText(resolveUrl(url, ctx.baseUri)) + '"' +
            ' alt="' + attrText(escapeText(alt)) + '"' +
            (title ? ' title="' + attrText(title) + '"' : '') +
            ' loading="lazy">');
    }

    function makeAnchor(ctx, labelText, hrefRaw, title) {
        var url = sanitizeUrl(hrefRaw);
        if (!url) return null;
        return stash(ctx,
            '<a href="' + attrText(resolveUrl(url, ctx.baseUri)) + '"' +
            ' target="_blank" rel="noopener noreferrer"' +
            (title ? ' title="' + attrText(title) + '"' : '') +
            '>' + emphasis(labelText) + '</a>');
    }

    function refDef(ctx, id) {
        var key = String(id == null ? '' : id).trim().toLowerCase().replace(/\s+/g, ' ');
        return ctx.defs[key] || null;
    }

    var REF_IMAGE_RE = /!\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\[([^\]\n]*)\]/g;
    var REF_LINK_RE = /\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\[([^\]\n]*)\]/g;
    var REF_SHORTCUT_RE = /\[([^\[\]\n]+)\](?!\(|\[)/g;

    function inline(raw, ctx) {
        var s = String(raw == null ? '' : raw);
        if (!s) return '';
        s = s.replace(/ {2,}\n/g, HARD_BREAK).replace(/\\\n/g, HARD_BREAK);
        s = tokenize(s, ctx);

        s = s.replace(IMAGE_INLINE_RE, function (m, alt, href, title) {
            var html = makeImage(ctx, alt, href, title);
            return html == null ? m : html;
        });
        s = s.replace(LINK_INLINE_RE, function (m, label, href, title) {
            var html = makeAnchor(ctx, label, href, title);
            return html == null ? m : html;
        });
        s = s.replace(REF_IMAGE_RE, function (m, alt, id) {
            var def = refDef(ctx, id || alt);
            if (!def) return m;
            var html = makeImage(ctx, alt, def.href, def.title);
            return html == null ? m : html;
        });
        s = s.replace(REF_LINK_RE, function (m, label, id) {
            var def = refDef(ctx, id || label);
            if (!def) return m;
            var html = makeAnchor(ctx, label, def.href, def.title);
            return html == null ? m : html;
        });
        s = s.replace(REF_SHORTCUT_RE, function (m, label) {
            var def = refDef(ctx, label);
            if (!def) return m;
            var html = makeAnchor(ctx, label, def.href, def.title);
            return html == null ? m : html;
        });

        s = emphasis(s);
        s = s.replace(/\uE004/g, '<br>');
        s = s.replace(/\n/g, ctx.softBreaks ? '<br>' : ' ');
        return s;
    }

    // ============================================================
    // 區塊規則
    // ============================================================
    var FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\n]*)$/;
    var ATX_RE = /^ {0,3}(#{1,6})(?:[ \t]+([\s\S]*?))?[ \t]*$/;
    var HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
    var QUOTE_RE = /^ {0,3}>/;
    var SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
    var ITEM_RE = /^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+|$)([\s\S]*)$/;
    var ITEM_START_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;

    function isBlockStart(line) {
        return FENCE_OPEN_RE.test(line) || ATX_RE.test(line) || HR_RE.test(line) ||
            QUOTE_RE.test(line) || ITEM_START_RE.test(line);
    }

    function indentOf(line) {
        var n = 0;
        while (n < line.length && line.charAt(n) === ' ') n++;
        return n;
    }

    function heading(level, text, ctx) {
        var html = inline(String(text == null ? '' : text).trim(), ctx);
        var id = 'dv-md-' + uniqueSlug(ctx, plainText(html));
        return '<h' + level + ' id="' + attrText(id) + '">' + html + '</h' + level + '>';
    }

    function fenceLang(info) {
        var s = String(info == null ? '' : info).trim();
        if (!s) return '';
        s = s.split(/\s+/)[0];
        s = s.replace(/^\{\.?/, '').replace(/\}$/, '');
        return s.replace(/[^A-Za-z0-9_+#.-]/g, '');
    }

    function renderCode(code, lang) {
        var cls = 'dv-md-pre' + (lang ? ' language-' + lang.replace(/[^A-Za-z0-9_+-]/g, '-') : '');
        return '<pre class="' + cls + '"><code>' + escapeText(code) + '</code></pre>';
    }

    function unwrapParagraph(html) {
        var m = /^<p>([\s\S]*?)<\/p>(\n|$)/.exec(html);
        if (!m) return html;
        return m[1] + m[2] + html.slice(m[0].length);
    }

    function splitRow(line) {
        var s = String(line).trim();
        if (s.charAt(0) === '|') s = s.slice(1);
        if (s.charAt(s.length - 1) === '|' && s.charAt(s.length - 2) !== '\\') s = s.slice(0, -1);
        var cells = [];
        var cur = '';
        for (var i = 0; i < s.length; i++) {
            var ch = s.charAt(i);
            if (ch === '\\' && s.charAt(i + 1) === '|') { cur += '\\|'; i++; continue; }
            if (ch === '|') { cells.push(cur.trim()); cur = ''; continue; }
            cur += ch;
        }
        cells.push(cur.trim());
        return cells;
    }

    function alignStyle(align) {
        return align ? ' style="text-align:' + align + '"' : '';
    }

    function tableAt(lines, i, ctx) {
        if (i + 1 >= lines.length) return null;
        var head = lines[i];
        var delim = lines[i + 1];
        if (head.indexOf('|') < 0) return null;
        var headCells = splitRow(head);
        var delimCells = splitRow(delim);
        if (!headCells.length || headCells.length !== delimCells.length) return null;

        var aligns = [];
        for (var c = 0; c < delimCells.length; c++) {
            if (!/^:?-+:?$/.test(delimCells[c])) return null;
            var left = delimCells[c].charAt(0) === ':';
            var right = delimCells[c].charAt(delimCells[c].length - 1) === ':';
            aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : '');
        }

        var rows = [];
        var j = i + 2;
        while (j < lines.length) {
            var l = lines[j];
            if (!l.trim() || l.indexOf('|') < 0) break;
            if (isBlockStart(l)) break;
            rows.push(splitRow(l));
            j++;
        }

        var html = '<div class="dv-md-table-wrap"><table class="dv-md-table"><thead><tr>';
        for (var h = 0; h < headCells.length; h++) {
            html += '<th' + alignStyle(aligns[h]) + '>' + inline(headCells[h], ctx) + '</th>';
        }
        html += '</tr></thead><tbody>';
        for (var r = 0; r < rows.length; r++) {
            html += '<tr>';
            for (var k = 0; k < headCells.length; k++) {
                html += '<td' + alignStyle(aligns[k]) + '>' + inline(rows[r][k] == null ? '' : rows[r][k], ctx) + '</td>';
            }
            html += '</tr>';
        }
        html += '</tbody></table></div>';
        return { html: html, next: j };
    }

    function renderBlockquote(lines, i, ctx, depth, out) {
        var inner = [];
        var j = i;
        while (j < lines.length) {
            var l = lines[j];
            var qm = /^ {0,3}> ?/.exec(l);
            if (qm) { inner.push(l.slice(qm[0].length)); j++; continue; }
            if (!l.trim()) break;
            if (isBlockStart(l)) break;
            inner.push(l); // lazy continuation
            j++;
        }

        var alertType = null;
        for (var k = 0; k < inner.length; k++) {
            if (!inner[k].trim()) continue;
            var am = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/.exec(inner[k].trim());
            if (am) { alertType = am[1].toLowerCase(); inner.splice(k, 1); }
            break;
        }

        var body = renderBlocks(inner, ctx, depth + 1);
        if (alertType) {
            var label = alertType.charAt(0).toUpperCase() + alertType.slice(1);
            out.push('<div class="dv-md-alert dv-md-alert-' + alertType + '">' +
                '<p class="dv-md-alert-title">' + escapeText(label) + '</p>' + body + '</div>');
        } else {
            out.push('<blockquote>' + body + '</blockquote>');
        }
        return j;
    }

    function renderList(lines, i, ctx, depth, out) {
        var first = ITEM_RE.exec(lines[i]);
        if (!first) return i + 1;
        var ordered = /^\d/.test(first[2]);
        var startNum = ordered ? parseInt(first[2], 10) : 1;
        var items = [];
        var loose = false;
        var j = i;

        while (j < lines.length) {
            var line = lines[j];
            if (!line.trim()) {
                var k = j;
                while (k < lines.length && !lines[k].trim()) k++;
                if (k >= lines.length) break;
                var nextItem = ITEM_RE.exec(lines[k]);
                if (nextItem && nextItem[1].length <= 3 && /^\d/.test(nextItem[2]) === ordered) {
                    loose = true;
                    j = k;
                    continue;
                }
                break;
            }
            var m = ITEM_RE.exec(line);
            if (!m || m[1].length > 3) break;
            if (/^\d/.test(m[2]) !== ordered) break;

            var indent = m[1].length;
            var contentIndent = indent + m[2].length + Math.max(1, m[3].length);
            var contentLines = [m[4]];
            j++;

            while (j < lines.length) {
                var l = lines[j];
                if (!l.trim()) {
                    var k2 = j + 1;
                    while (k2 < lines.length && !lines[k2].trim()) k2++;
                    if (k2 < lines.length && indentOf(lines[k2]) >= contentIndent) {
                        contentLines.push('');
                        loose = true;
                        j++;
                        continue;
                    }
                    break;
                }
                if (indentOf(l) >= contentIndent) {
                    contentLines.push(l.slice(contentIndent));
                    j++;
                    continue;
                }
                if (isBlockStart(l) || ITEM_RE.test(l)) break;
                contentLines.push(l.trim()); // lazy continuation
                j++;
            }
            items.push(contentLines);
        }

        var tag = ordered ? 'ol' : 'ul';
        var html = '<' + tag + (ordered && startNum !== 1 ? ' start="' + startNum + '"' : '') + '>';
        for (var n = 0; n < items.length; n++) {
            var itemLines = items[n].slice();
            var task = null;
            var tm = /^\[([ xX])\](?:[ \t]+|$)/.exec(itemLines[0] || '');
            if (tm) {
                task = tm[1].toLowerCase() === 'x';
                itemLines[0] = (itemLines[0] || '').slice(tm[0].length);
            }
            var inner = renderBlocks(itemLines, ctx, depth + 1);
            if (!loose) inner = unwrapParagraph(inner);
            if (task === null) {
                html += '<li>' + inner + '</li>';
            } else {
                html += '<li class="dv-md-task' + (task ? ' is-checked' : '') + '">' +
                    '<input type="checkbox" disabled' + (task ? ' checked' : '') + '> ' + inner + '</li>';
            }
        }
        html += '</' + tag + '>';
        out.push(html);
        return j;
    }

    function renderBlocks(lines, ctx, depth) {
        if (depth > MAX_BLOCK_DEPTH) {
            return '<p>' + inline(lines.join('\n'), ctx) + '</p>';
        }
        var out = [];
        var i = 0;

        while (i < lines.length) {
            var line = lines[i];
            if (!line.trim()) { i++; continue; }

            // ---- 圍欄程式碼 ----
            var fm = FENCE_OPEN_RE.exec(line);
            if (fm) {
                var marker = fm[1];
                var closeRe = new RegExp('^ {0,3}' + (marker.charAt(0) === '`' ? '`' : '~') + '{' + marker.length + ',}[ \\t]*$');
                var body = [];
                var j = i + 1;
                while (j < lines.length && !closeRe.test(lines[j])) {
                    body.push(lines[j]);
                    j++;
                }
                if (j < lines.length) j++; // consume closing fence
                out.push(renderCode(body.join('\n'), fenceLang(fm[2])));
                i = j;
                continue;
            }

            // ---- ATX 標題 ----
            var hm = ATX_RE.exec(line);
            if (hm) {
                var text = (hm[2] || '').replace(/[ \t]+#+[ \t]*$/, '');
                out.push(heading(hm[1].length, text, ctx));
                i++;
                continue;
            }

            // ---- 分隔線 ----
            if (HR_RE.test(line)) {
                out.push('<hr>');
                i++;
                continue;
            }

            // ---- 引言 ----
            if (QUOTE_RE.test(line)) {
                i = renderBlockquote(lines, i, ctx, depth, out);
                continue;
            }

            // ---- 縮排程式碼 ----
            if (/^ {4}/.test(line)) {
                var codeLines = [];
                var j2 = i;
                while (j2 < lines.length) {
                    var cl = lines[j2];
                    if (!cl.trim()) { codeLines.push(''); j2++; continue; }
                    if (!/^ {4}/.test(cl)) break;
                    codeLines.push(cl.slice(4));
                    j2++;
                }
                while (codeLines.length && !codeLines[codeLines.length - 1].trim()) codeLines.pop();
                out.push('<pre class="dv-md-pre"><code>' + escapeText(codeLines.join('\n')) + '</code></pre>');
                i = j2;
                continue;
            }

            // ---- 清單 ----
            var itemStart = ITEM_RE.exec(line);
            if (itemStart && itemStart[1].length <= 3) {
                i = renderList(lines, i, ctx, depth, out);
                continue;
            }

            // ---- 表格 ----
            var tbl = tableAt(lines, i, ctx);
            if (tbl) {
                out.push(tbl.html);
                i = tbl.next;
                continue;
            }

            // ---- 段落 / Setext 標題 ----
            var para = [];
            while (i < lines.length) {
                var pl = lines[i];
                if (!pl.trim()) break;
                if (para.length > 0) {
                    if (SETEXT_RE.test(pl)) break;
                    if (isBlockStart(pl)) break;
                }
                para.push(pl);
                i++;
            }
            if (i < lines.length && SETEXT_RE.test(lines[i]) && para.length > 0) {
                var sLevel = /=/.test(lines[i]) ? 1 : 2;
                var headText = para.map(function (x) { return x.trim(); }).join(' ');
                out.push(heading(sLevel, headText, ctx));
                i++;
                continue;
            }
            if (para.length > 0) out.push('<p>' + inline(para.join('\n'), ctx) + '</p>');
        }

        return out.join('\n');
    }

    // ============================================================
    // 參考式連結定義
    // ============================================================
    function collectDefinitions(text) {
        var lines = text.split('\n');
        var defs = Object.create(null);
        var fenceChar = null;
        var fenceLen = 0;
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            var fm = /^ {0,3}(`{3,}|~{3,})/.exec(line);
            if (fm) {
                var ch = fm[1].charAt(0);
                if (fenceChar === null) { fenceChar = ch; fenceLen = fm[1].length; continue; }
                if (ch === fenceChar && fm[1].length >= fenceLen) { fenceChar = null; fenceLen = 0; continue; }
            }
            if (fenceChar !== null) continue;

            var m = /^ {0,3}\[([^\]^][^\]]*)\]:[ \t]*<?([^\s>]+)>?(?:[ \t]+"([^"]*)")?[ \t]*$/.exec(line);
            if (m) {
                var key = m[1].trim().toLowerCase().replace(/\s+/g, ' ');
                if (!defs[key]) defs[key] = { href: m[2], title: m[3] || null };
                lines[i] = '';
            }
        }
        return { lines: lines, defs: defs };
    }

    // ============================================================
    // 入口
    // ============================================================
    function render(markdown, options) {
        options = options || {};
        var text = String(markdown == null ? '' : markdown);
        if (text.length > MAX_SOURCE_CHARS) {
            return '<p class="dv-md-notice">Markdown is too large to render (' +
                String(text.length) + ' characters). Use the source view instead.</p>';
        }
        text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ');

        var parsed = collectDefinitions(text);
        var ctx = {
            defs: parsed.defs,
            slugs: Object.create(null),
            store: [],
            baseUri: options.baseUri || '',
            softBreaks: !!options.softBreaks,
        };
        return restore(ctx, renderBlocks(parsed.lines, ctx, 0));
    }

    global.DocViewerMarkdown = {
        version: '1.0.0',
        render: render,
        escapeHtml: escapeText,
    };
})(typeof window !== 'undefined' ? window : globalThis);
