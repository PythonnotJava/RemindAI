import io

p = 'src/ui/styles.css'
c = io.open(p, encoding='utf-8').read()

css = """
/* ───────────────────── 消息操作行 ───────────────────── */
.msg-actions {
  display: flex;
  gap: 2px;
  margin-top: 6px;
  opacity: 0;
  transition: opacity 0.12s;
}

.msg:hover .msg-actions {
  opacity: 1;
}

.msg-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 22px;
  padding: 0;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 5px;
  color: var(--text-faint);
  cursor: pointer;
}
.msg-action:hover {
  background: var(--bg-elev2, rgba(0, 0, 0, 0.05));
  border-color: var(--border);
  color: var(--text);
}
.msg-action.danger:hover {
  color: var(--danger, #f85149);
  border-color: var(--danger, #f85149);
}

/* 编辑态 */
.msg-edit textarea {
  width: 100%;
  resize: vertical;
  font-family: inherit;
  font-size: inherit;
  line-height: 1.6;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--accent);
  background: var(--bg);
  color: var(--text);
  outline: none;
}

.msg-edit-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 6px;
}

/* 中断标记 */
.interrupted-tag {
  margin-left: 8px;
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--warn) 18%, transparent);
  color: var(--warn);
  text-transform: none;
  letter-spacing: 0;
}

/* ───────────────────── 附件 ───────────────────── */
.msg-attachments,
.composer-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 6px 0;
}

.composer-attachments {
  padding: 8px 10px 0;
}

.attach-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  font-size: 12px;
  background: var(--bg-elev2, rgba(0, 0, 0, 0.05));
  border: 1px solid var(--border);
  border-radius: 12px;
  color: var(--text-dim);
  max-width: 260px;
}

.attach-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attach-size {
  color: var(--text-faint);
  font-size: 11px;
  flex-shrink: 0;
}

.attach-open {
  display: inline-flex;
  align-items: center;
  padding: 0;
  background: none;
  border: none;
  color: var(--text-faint);
  cursor: pointer;
  flex-shrink: 0;
}
.attach-open:hover {
  color: var(--text);
}

/* ───────────────────── 工具卡 ───────────────────── */
.tool-card.failed {
  border-color: color-mix(in srgb, var(--danger, #f85149) 45%, var(--border));
}

.tool-fail-tag {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--danger, #f85149) 15%, transparent);
  color: var(--danger, #f85149);
  flex-shrink: 0;
}

.tool-section-label {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-faint);
  margin: 8px 0 3px;
}
.tool-section-label:first-child {
  margin-top: 0;
}

.tool-card-body pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, 'Cascadia Code', monospace;
  font-size: 11.5px;
  color: var(--text-dim);
  max-height: 230px;
  overflow: auto;
}
"""

if '.msg-actions' not in c:
    c = c.rstrip() + '\n' + css
    io.open(p, 'w', encoding='utf-8', newline='\n').write(c)
    print('message action css added')
else:
    print('already present')
