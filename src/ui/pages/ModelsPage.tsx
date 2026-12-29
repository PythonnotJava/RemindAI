import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { call } from '@/ui/api';
import { useApp } from '@/state/store';
import { MODEL_CARD_DEFAULTS, type LlmProtocol, type ModelCard } from '@/core/types';
import { open } from '@tauri-apps/plugin-dialog';
import { pickModelIds } from '@/llm/list_models';
import { compressToAvatar, humanSize, AVATAR_MAX_BYTES, avatarSrc } from '@/ui/avatar';
import { Plus, Trash2, Star, X, Loader2, RefreshCw, Download, Info } from 'lucide-react';

import { useT } from '@/ui/i18n';
const uid = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const PROTOCOLS: Array<{ id: LlmProtocol; labelKey: string; hint: string }> = [
  { id: 'openai', labelKey: 'models.protocolOpenai', hint: 'https://api.openai.com/v1' },
  { id: 'anthropic', labelKey: 'models.protocolAnthropic', hint: 'https://api.anthropic.com' },
  {
    id: 'gemini',
    labelKey: 'models.protocolGemini',
    hint: 'https://generativelanguage.googleapis.com/v1beta',
  },
];

export function ModelsPage() {
  const modelCards = useApp((s) => s.modelCards);
  const saveModelCard = useApp((s) => s.saveModelCard);
  const deleteModelCard = useApp((s) => s.deleteModelCard);
  const setDefaultModelCard = useApp((s) => s.setDefaultModelCard);

  const [editing, setEditing] = useState<ModelCard | null>(null);
  const t = useT();

  const addNew = () => {
    setEditing({
      id: uid(),
      name: '',
      protocol: 'openai',
      baseUrl: '',
      apiKey: '',
      modelId: '',
      contextWindow: MODEL_CARD_DEFAULTS.contextWindow,
      maxOutputTokens: MODEL_CARD_DEFAULTS.maxOutputTokens,
    });
  };

  return (
    <div className="page models-page">
      <div className="page-inner">
        <h1>{t('models.title')}</h1>
        <div className="sub">{t('models.sub')}</div>

        <div style={{ marginBottom: 16 }}>
          <button className="primary" onClick={addNew}>
            <Plus size={14} style={{ verticalAlign: -2, marginRight: 4 }} />
            {t('models.add')}
          </button>
        </div>

        {modelCards.length === 0 && (
          <div style={{ color: 'var(--text-faint)', padding: '30px 0' }}>
            {t('models.empty')}
          </div>
        )}

        {/* 卡片区限高 95% 视口并内部滚动：
            这样无论字号多大、卡片里塞多少控件，都只会出现滚动条，不会把页面撑溢。 */}
        <div className="model-card-scroll">
        {modelCards.map((c) => (
          <div className="list-card" key={c.id}>
            <ModelAvatar card={c} />
            <div className="grow">
              {/* 名字 + 徽标：字号放大后要能换行，否则整张卡会撑出屏幕 */}
              <div className="model-card-head">
                <strong title={c.name || t('models.unnamed')}>
                  {c.name || t('models.unnamed')}
                </strong>
                {c.isDefault && (
                  <span className="badge ok">
                    <Star size={10} style={{ verticalAlign: -1, marginRight: 3 }} />
                    {t('models.default')}
                  </span>
                )}
                <span className="badge">{c.provider?.trim() || t('models.providerUnknown')}</span>
                <span className="badge">{c.protocol}</span>
                {c.kind === 'embedding' && <span className="badge ok">{t('models.kindEmbedding')}</span>}
              </div>
              <div className="mono model-card-id" title={`${c.modelId} · ${c.baseUrl}`}>
                {c.modelId} · {c.baseUrl}
              </div>
              <div className="model-card-meta">
                {t('models.metaLine', {
                  ctx: c.contextWindow.toLocaleString(),
                  out: c.maxOutputTokens.toLocaleString(),
                })}
              </div>
            </div>
            {!c.isDefault && (
              <button className="ghost" onClick={() => void setDefaultModelCard(c.id)}>
                {t('models.setDefault')}
              </button>
            )}
            <button className="ghost" onClick={() => setEditing(c)}>
              {t('models.edit')}
            </button>
            <button className="ghost danger" onClick={() => void deleteModelCard(c.id)}>
              <Trash2 size={14} />
            </button>
          </div>
        ))}
        </div>
      </div>

      {editing && (
        <ModelEditor
          card={editing}
          onSave={async (c) => {
            await saveModelCard(c);
            setEditing(null);
          }}
          onClose={() => setEditing(null)}
        />
      )}

    </div>
  );
}

function ModelEditor({
  card,
  onSave,
  onClose,
}: {
  card: ModelCard;
  onSave: (c: ModelCard) => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    nameInput.current?.focus({ preventScroll: true });
    return () => {
      if (opener instanceof HTMLElement) opener.focus({ preventScroll: true });
    };
  }, []);

  // 沿用应用的弹层，确保主窗口的退出确认仍可覆盖编辑器。
  // 保存、拉取模型等按钮会动态启用，按 Tab 时再找当前的首尾控件。
  const keepFocus = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || e.defaultPrevented) return;
    const fields = e.currentTarget.querySelectorAll<HTMLElement>(
      'button:enabled, input:enabled, select:enabled, textarea:enabled',
    );
    const first = fields[0];
    const last = fields[fields.length - 1];
    if (first && last && (e.target === e.currentTarget || e.target === (e.shiftKey ? first : last))) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  };

  const [draft, setDraft] = useState<ModelCard>(card);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string>('');

  // ── 模型列表 ──
  const [models, setModels] = useState<string[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelError, setModelError] = useState('');
  const [query, setQuery] = useState('');
  const [picking, setPicking] = useState(false);
  // 头像：从网络地址下载
  const [avatarUrl, setAvatarUrl] = useState('');
  const [downloadingAvatar, setDownloadingAvatar] = useState(false);
  const [avatarError, setAvatarError] = useState('');
  // 图片加载失败（路径失效/格式不支持）时退回首字符，不要显示破图
  const [avatarBroken, setAvatarBroken] = useState(false);

  const set = <K extends keyof ModelCard>(k: K, v: ModelCard[K]) => {
    if (k === 'avatar') setAvatarBroken(false);
    setDraft((d) => ({ ...d, [k]: v }));
  };

  const proto = PROTOCOLS.find((p) => p.id === draft.protocol);

  /** 图标文件名主干：只用安全字符，且在同一张卡上稳定（覆盖旧图标） */
  const iconStem = (c: ModelCard) =>
    (c.id || c.name || 'icon').replace(/[^a-zA-Z0-9_-]/g, '_') || 'icon';

  /** 名称首字符做兜底头像 */
  const initial = (draft.name || '?').trim().charAt(0).toUpperCase();

  /**
   * 选本地图片做头像。
   *
   * 读取时就把上限卡在 5MB（和提示一致），然后压到 100x100 再存，
   * 免得几 MB 的原图直接躺在 model-icons 里。
   */
  const pickAvatar = async () => {
    setAvatarError('');
    // 选文件对话框放在 try 里：权限或环境问题会让它直接抛，
    // 不接住的话就是「点了没反应」。
    let picked: string | string[] | null;
    try {
      picked = await open({
        multiple: false,
        filters: [{ name: 'Image', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }],
      });
    } catch (e) {
      setAvatarError(e instanceof Error ? e.message : String(e));
      return;
    }
    if (typeof picked !== 'string') return;

    try {
      // 先看大小，超了就明确告诉用户，不要等读进来才报错
      const size = await call<number>('file_size', { path: picked }).catch(() => -1);
      if (size > AVATAR_MAX_BYTES) {
        setAvatarError(
          t('models.avatarTooBig', {
            size: humanSize(size),
            max: humanSize(AVATAR_MAX_BYTES),
          }),
        );
        return;
      }
      if (size === 0) {
        setAvatarError(t('models.avatarEmpty'));
        return;
      }

      const dataUri = await call<string>('read_image_base64', {
        path: picked,
        maxBytes: AVATAR_MAX_BYTES,
      });
      const compressed = await compressToAvatar(dataUri);
      const saved = await call<string>('save_avatar', {
        data: compressed,
        name: iconStem(draft),
      });
      set('avatar', saved);
    } catch (e) {
      setAvatarError(e instanceof Error ? e.message : String(e));
    }
  };

  /** 从网络地址取图，压到 100x100 后存本地（存路径不存 URL，URL 会失效） */
  const downloadAvatar = async () => {
    const url = avatarUrl.trim();
    if (!url) return;
    setDownloadingAvatar(true);
    setAvatarError('');
    try {
      const dataUri = await call<string>('download_image_to', { url });
      const compressed = await compressToAvatar(dataUri);
      const saved = await call<string>('save_avatar', {
        data: compressed,
        name: iconStem(draft),
      });
      set('avatar', saved);
      setAvatarUrl('');
    } catch (e) {
      setAvatarError(e instanceof Error ? e.message : String(e));
    } finally {
      setDownloadingAvatar(false);
    }
  };

  /**
   * 拉模型列表。
   *
   * 必须先有 Base URL 和 Key —— 这是用户提的要求，也确实更合理：
   * 手写 modelId 拼错一个字就 404，而列表是端点自己给的，不会错。
   */
  const fetchModels = async () => {
    setLoadingModels(true);
    setModelError('');
    try {
      // 网络请求走 Rust：这个站的 GET /v1/models 不带 CORS 头，
      // 在 webview 里 fetch 会被拦，而对话用的 POST 是带的 —— 所以只有这里坏。
      const raw = await call<string>('fetch_models_raw', {
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey,
        protocol: draft.protocol,
      });

      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        setModelError(t('models.notJson'));
        setModels([]);
        return;
      }

      const ids = Array.from(new Set(pickModelIds(json))).sort();
      if (ids.length === 0) {
        setModelError(t('models.noModelsInResponse'));
        setModels([]);
        return;
      }
      setModels(ids);
      setPicking(true);
      // 只有一个模型时直接选上，省一次点击
      if (ids.length === 1 && ids[0]) set('modelId', ids[0]);
    } catch (e) {
      setModelError(e instanceof Error ? e.message : String(e));
      setModels([]);
    } finally {
      setLoadingModels(false);
    }
  };

  const filtered = models.filter((m) => m.toLowerCase().includes(query.trim().toLowerCase()));

  const canFetch = !!draft.baseUrl.trim() && !!draft.apiKey.trim();

  const test = async () => {
    setTesting(true);
    setTestResult('');
    try {
      // 走 Rust 发请求：webview 的 fetch 在本机连 example.com 都拿不到，
      // 而 Rust 侧一切正常，所以连通性测试必须放在 Rust。
      const msg = await call<string>('test_model_connection', {
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey,
        protocol: draft.protocol,
        model: draft.modelId,
      });
      setTestResult(msg);
    } catch (e) {
      setTestResult(e instanceof Error ? e.message : String(e));
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      className="modal-mask"
      onMouseDown={(e) => {
        // 点遮罩不关闭、不夺走输入焦点，拖选文字到卡片外松手也保留草稿。
        if (e.target === e.currentTarget) e.preventDefault();
      }}
    >
      <div
        className="modal"
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={keepFocus}
        style={{ width: 600 }}
      >
        <h3 id={titleId}>{t('models.cardTitle')}</h3>
        <div className="modal-desc">{t('models.cardDesc')}</div>

        <div style={{ display: 'grid', gap: 10 }}>
          {/* 头像 + 名称 */}
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            <div>
              <div className="field-label-sm">
                {t('models.avatar')}
                <span className="field-hint-icon" title={t('models.avatarLimit')}>
                  <Info size={11} />
                </span>
              </div>
              <button
                className="avatar-picker"
                onClick={() => void pickAvatar()}
                title={t('models.avatarPick')}
              >
                {draft.avatar && !avatarBroken ? (
                  <img
                    src={avatarSrc(draft.avatar)}
                    alt=""
                    onError={() => setAvatarBroken(true)}
                  />
                ) : (
                  <span className="avatar-initial">{initial}</span>
                )}
              </button>
              {draft.avatar && (
                <button
                  className="ghost avatar-clear"
                  onClick={() => set('avatar', '')}
                  title={t('models.avatarClear')}
                >
                  {t('models.avatarClear')}
                </button>
              )}
              {avatarError && <div className="avatar-err">{avatarError}</div>}
              <div className="avatar-url">
                <input
                  value={avatarUrl}
                  onChange={(e) => setAvatarUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void downloadAvatar();
                  }}
                  placeholder={t('models.avatarUrlPlaceholder')}
                  title={t('models.avatarUrlHint')}
                />
                <button
                  className="ghost"
                  onClick={() => void downloadAvatar()}
                  disabled={!avatarUrl.trim() || downloadingAvatar}
                  title={t('models.avatarDownload')}
                >
                  {downloadingAvatar ? (
                    <Loader2 size={12} className="spin" />
                  ) : (
                    <Download size={12} />
                  )}
                </button>
              </div>
            </div>

            <label style={{ flex: 1 }}>
              <div className="field-label-sm">{t('models.name')}</div>
              <input
                ref={nameInput}
                value={draft.name}
                onChange={(e) => set('name', e.target.value)}
                placeholder={t('models.namePlaceholder')}
              />
            </label>
          </div>

          {/* 供应商：选填 */}
          <label>
            <div className="field-label-sm">{t('models.provider')}</div>
            <input
              value={draft.provider ?? ''}
              onChange={(e) => set('provider', e.target.value)}
              placeholder={t('models.providerPlaceholder')}
            />
          </label>

          <label>
            <div className="field-label-sm">{t('models.protocol')}</div>
            <select
              value={draft.protocol}
              onChange={(e) => set('protocol', e.target.value as LlmProtocol)}
            >
              {PROTOCOLS.map((p) => (
                <option key={p.id} value={p.id}>
                  {t(p.labelKey)}
                </option>
              ))}
            </select>
          </label>

          <label>
            <div className="field-label-sm">Base URL</div>
            <input
              value={draft.baseUrl}
              onChange={(e) => set('baseUrl', e.target.value)}
              placeholder={proto?.hint}
            />
          </label>

          <label>
            <div className="field-label-sm">API Key</div>
            <input
              type="password"
              value={draft.apiKey}
              onChange={(e) => set('apiKey', e.target.value)}
            />
          </label>

          {/* 模型：先取列表再选，不再手填 */}
          <div>
            <div
              className="field-label-sm"
              style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
            >
              <span>{t('models.model')}</span>
              <button
                className="ghost"
                onClick={() => void fetchModels()}
                disabled={!canFetch || loadingModels}
                title={canFetch ? t('models.fetchModelsHint') : t('models.needUrlKey')}
              >
                {loadingModels ? (
                  <Loader2 size={12} className="spin" style={{ verticalAlign: -2, marginRight: 4 }} />
                ) : (
                  <RefreshCw size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
                )}
                {t('models.fetchModels')}
              </button>
            </div>

            {modelError && <div className="model-fetch-err">{modelError}</div>}

            {models.length > 0 && (
              <div className="model-pick">
                <input
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setPicking(true);
                  }}
                  onFocus={() => setPicking(true)}
                  placeholder={t('models.searchModel', { n: models.length })}
                />
                {picking && (
                  <div className="model-pick-list">
                    {filtered.length === 0 ? (
                      <div className="model-pick-empty">{t('models.noMatch')}</div>
                    ) : (
                      filtered.slice(0, 200).map((m) => (
                        <button
                          key={m}
                          className={`model-pick-item${draft.modelId === m ? ' active' : ''}`}
                          onClick={() => {
                            set('modelId', m);
                            setPicking(false);
                            setQuery('');
                          }}
                          title={m}
                        >
                          {m}
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>
            )}

            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
              <span className="mono" style={{ flex: 1, fontSize: 12, color: 'var(--text-dim)' }}>
                {draft.modelId || t('models.modelNotPicked')}
              </span>
              {models.length === 0 && !loadingModels && (
                <input
                  value={draft.modelId}
                  onChange={(e) => set('modelId', e.target.value)}
                  placeholder={t('models.modelIdPlaceholder')}
                  style={{ width: 240 }}
                  title={t('models.manualFallback')}
                />
              )}
            </div>
          </div>

          {/* 用途：对话 or 嵌入。嵌入卡就是知识库/记忆的向量化来源，
              以前这套配置在设置页单独填，现在并到模型卡里 */}
          <div>
            <div className="field-label-sm">{t('models.fieldKind')}</div>
            <div className="kind-picker">
              <button
                className={`kind-opt${(draft.kind ?? 'chat') === 'chat' ? ' active' : ''}`}
                onClick={() => set('kind', 'chat')}
                type="button"
              >
                <strong>{t('models.kindChat')}</strong>
                <span>{t('models.kindChatHint')}</span>
              </button>
              <button
                className={`kind-opt${draft.kind === 'embedding' ? ' active' : ''}`}
                onClick={() => set('kind', 'embedding')}
                type="button"
              >
                <strong>{t('models.kindEmbedding')}</strong>
                <span>{t('models.kindEmbeddingHint')}</span>
              </button>
            </div>
          </div>

          {/* 视觉能力：只有这家模型真的支持图片输入才勾 */}
          <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={draft.vision === true}
              onChange={(e) => set('vision', e.target.checked)}
              style={{ marginTop: 3 }}
            />
            <span>
              <strong style={{ fontSize: 13 }}>{t('models.fieldVision')}</strong>
              <div className="section-hint" style={{ marginTop: 2 }}>
                {t('models.fieldVisionHint')}
              </div>
            </span>
          </label>

          <div style={{ display: 'flex', gap: 10 }}>
            <label style={{ flex: 1 }}>
              <div className="field-label-sm">{t('models.fieldContext')}</div>
              <input
                type="number"
                value={draft.contextWindow}
                onChange={(e) => set('contextWindow', Number(e.target.value))}
              />
            </label>
            <label style={{ flex: 1 }}>
              <div className="field-label-sm">{t('models.fieldMaxOutput')}</div>
              <input
                type="number"
                value={draft.maxOutputTokens}
                onChange={(e) => set('maxOutputTokens', Number(e.target.value))}
              />
            </label>
          </div>
          <div className="section-hint" style={{ marginTop: -4 }}>
            {t('models.defaultsHint')}
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button onClick={() => void test()} disabled={testing || !draft.modelId}>
              {testing ? <Loader2 size={13} className="spin" style={{ verticalAlign: -2, marginRight: 4 }} /> : null}
              {testing ? t('models.testing') : t('models.testConn')}
            </button>
            {testResult && (
              <span
                style={{
                  fontSize: 12,
                  color: testResult.startsWith('连接成功') ? 'var(--ok)' : 'var(--err)',
                }}
              >
                {testResult}
              </span>
            )}
          </div>
        </div>

        <div className="modal-actions">
          <button onClick={onClose}>
            <X size={13} style={{ verticalAlign: -2, marginRight: 3 }} />
            {t('common.cancel')}
          </button>
          <button
            className="primary"
            onClick={() => void onSave(draft)}
            disabled={!draft.name || !draft.baseUrl || !draft.modelId}
          >
            {t('common.save')}
          </button>
        </div>
      </div>
    </div>
  );
}


/** 模型卡头像：有图用图，没图用名称首字符 */
function ModelAvatar({ card }: { card: ModelCard }) {
  const initial = (card.name || '?').trim().charAt(0).toUpperCase();
  if (card.avatar) {
    return <img className="model-avatar" src={avatarSrc(card.avatar)} alt="" />;
  }
  // 用名称哈希配色，让不同模型一眼能区分
  const hue = Array.from(card.name || card.id).reduce((a, ch) => a + ch.charCodeAt(0), 0) % 360;
  return (
    <span
      className="model-avatar model-avatar-text"
      style={{
        background: `hsl(${hue} 46% 42%)`,
        color: '#fff',
      }}
    >
      {initial}
    </span>
  );
}
