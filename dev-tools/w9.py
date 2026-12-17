import io

p = 'src/ui/pages/ChatPage.tsx'
s = io.open(p, encoding='utf-8').read()

# ── 1. 附件 chip：图片显示缩略图，点击看大图 ──
old = """                    {attachments.map((a) => (
                      <span className="attach-chip" key={a.id} title={a.path}>
                        <Paperclip size={11} />
                        <span className="attach-name">{a.name}</span>
                        <button
                          className="attach-open"
                          onClick={() => setAttachments((list) => list.filter((x) => x.id !== a.id))}
                          title={t('chat.removeAttachment')}
                        >
                          <X size={11} />
                        </button>
                      </span>
                    ))}"""
new = """                    {attachments.map((a) => {
                      const isImg = /\\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(a.name);
                      return (
                        <span className={`attach-chip${isImg ? ' with-thumb' : ''}`} key={a.id} title={a.path}>
                          {isImg ? (
                            <img
                              className="attach-thumb"
                              src={convertFileSrc(a.path)}
                              alt={a.name}
                              onClick={() => setImagePreview(convertFileSrc(a.path))}
                            />
                          ) : (
                            <Paperclip size={11} />
                          )}
                          <span className="attach-name">{a.name}</span>
                          <button
                            className="attach-open"
                            onClick={() =>
                              setAttachments((list) => list.filter((x) => x.id !== a.id))
                            }
                            title={t('chat.removeAttachment')}
                          >
                            <X size={11} />
                          </button>
                        </span>
                      );
                    })}"""
assert old in s, 'attach chip anchor missing'
s = s.replace(old, new, 1)

# ── 2. 预览状态 + 弹层 ──
s = s.replace(
    "  const [openChip, setOpenChip] = useState<string | null>(null);",
    "  const [openChip, setOpenChip] = useState<string | null>(null);\n"
    "  /** 附件图片全屏预览 */\n"
    "  const [imagePreview, setImagePreview] = useState<string | null>(null);",
    1,
)

preview = """
      {imagePreview && (
        <div className="img-preview-mask" onClick={() => setImagePreview(null)}>
          <img src={imagePreview} alt="" />
        </div>
      )}
    </div>
  );
}
"""
tail = s.rstrip()
idx = tail.rfind('    </div>\n  );\n}')
assert idx > 0, 'chatpage tail not found'
s = tail[:idx] + preview + '\n' + """
export { api };
""" + s[tail.find('export { api };') + len('export { api };'):]

# convertFileSrc
if 'convertFileSrc' not in s.split('export function ChatPage')[0].split('const ChatPage')[0]:
    s = s.replace(
        "import { invoke } from '@tauri-apps/api/core';",
        "import { invoke, convertFileSrc } from '@tauri-apps/api/core';",
        1,
    )

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('attachment thumb added')
