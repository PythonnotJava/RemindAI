// 技能页。
//
// 两块内容：
//   1. 内置技能 —— 随软件分发，开关在设置里，开了对所有工作区生效、不可删
//   2. 导入技能 —— 用户把 zip 丢进来，解到 <工作区>/.toolshell/skills/
// 外加推荐市场入口和工具链检测。
//
// 「工作区技能列表」这块已经删掉：技能的安装/卸载不该由界面代管，
// 用户自己往目录里放就行，界面只负责导入。

import { useEffect, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Sparkles, FileText, ExternalLink } from 'lucide-react';
import { useApp } from '@/state/store';
import { useT } from '@/ui/i18n';
import { api, type SkillLink } from '@/ui/api';

const MARKETS = [
  { name: 'Skills MP', url: 'https://skillsmp.com', descKey: 'skills.marketDesc1' },
  { name: 'Claude Skills', url: 'https://github.com/anthropics/skills', descKey: 'skills.marketDesc2' },
  { name: 'Skills.sh', url: 'https://skills.sh', descKey: 'skills.marketDesc3' },
];

/**
 * File → base64。
 *
 * 不用 arrayBuffer().then(Array.from)：那会把二进制展开成 number[]，
 * 几 MB 的包就是上百万个数字，序列化一次能卡死界面。
 * FileReader 的 readAsDataURL 由浏览器原生编码，快且不占 JS 堆。
 */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    // 这里是模块级函数，拿不到 t：把文件名带出去，由调用方翻译
    reader.onerror = () => reject(new Error(file.name));
    reader.readAsDataURL(file);
  });
}

export function SkillsPage() {
  const t = useT();
  const toast = useApp((s) => s.toast);
  const refreshSkills = useApp((s) => s.refreshSkills);

  const enabledBuiltin = useApp((s) => s.settings.enabledBuiltinSkills) ?? [];
  const updateSettings = useApp((s) => s.updateSettings);

  const [builtins, setBuiltins] = useState<SkillLink[]>([]);
  const [userSkills, setUserSkills] = useState<SkillLink[]>([]);
  const enabledUser = useApp((s) => s.settings.enabledUserSkills) ?? [];
  const [viewing, setViewing] = useState<{ name: string; body: string } | null>(null);


  // 内置技能与工作区无关，进页面取一次
  useEffect(() => {
    void api
      .listBuiltinSkills()
      .then(setBuiltins)
      .catch(() => setBuiltins([]));
  }, []);

  useEffect(() => {
    void api
      .listUserSkills()
      .then(setUserSkills)
      .catch(() => setUserSkills([]));
  }, []);

  const toggleUser = async (name: string) => {
    const next = enabledUser.includes(name)
      ? enabledUser.filter((x) => x !== name)
      : [...enabledUser, name];
    await updateSettings({ enabledUserSkills: next });
    void refreshSkills();
  };

  const viewUser = async (skill: SkillLink) => {
    try {
      const body = await api.readUserSkillBody(skill.name);
      setViewing({ name: skill.name, body });
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  const toggleBuiltin = async (name: string) => {
    const next = enabledBuiltin.includes(name)
      ? enabledBuiltin.filter((x) => x !== name)
      : [...enabledBuiltin, name];
    await updateSettings({ enabledBuiltinSkills: next });
    void refreshSkills();
  };

  const viewBuiltin = async (skill: SkillLink) => {
    try {
      const body = await api.readBuiltinSkillBody(skill.name);
      setViewing({ name: skill.name, body });
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  /** 一次可以选多个 zip，逐个导入，最后汇总成败 */
  const importZip = async () => {
    const picked = await open({
      multiple: true,
      filters: [{ name: 'ZIP', extensions: ['zip'] }],
    });
    if (!picked) return;
    const list = Array.isArray(picked) ? picked : [picked];

    const okNames: string[] = [];
    const failed: string[] = [];
    setBusy(true);
    try {
      const dataRoot = await api.getRootDir();
      for (const path of list) {
        if (typeof path !== 'string') continue;
        try {
          const names = await api.importSkillZipGlobal(dataRoot, path);
          okNames.push(...names);
        } catch (e) {
          const file = path.split(/[\\/]/).pop() ?? path;
          failed.push(`${file}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally {
      setBusy(false);
    }

    void api.listUserSkills().then(setUserSkills).catch(() => undefined);
    void refreshSkills();
    if (okNames.length > 0) {
      toast('success', t('skills.zipImported', { names: okNames.join('、') }));
    }
    if (failed.length > 0) {
      toast('error', failed.join('；'));
    }
  };

  /** 拖进来的 zip 走字节流导入（webview 拿不到真实路径） */
  const importFromFiles = async (files: File[]) => {
    const zips = files.filter((f) => f.name.toLowerCase().endsWith('.zip'));
    if (zips.length === 0) {
      toast('error', t('skills.zipOnly'));
      return;
    }

    const okNames: string[] = [];
    const failed: string[] = [];
    setBusy(true);
    try {
      const dataRoot = await api.getRootDir();
      for (const f of zips) {
        if (f.size > 200 * 1024 * 1024) {
          failed.push(t('skills.tooLarge', { name: f.name }));
          continue;
        }
        try {
          const names = await api.importSkillZipB64(dataRoot, f.name, await fileToBase64(f));
          okNames.push(...names);
        } catch (e) {
          failed.push(`${f.name}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally {
      setBusy(false);
    }

    void api.listUserSkills().then(setUserSkills).catch(() => undefined);
    void refreshSkills();
    if (okNames.length > 0) {
      toast('success', t('skills.zipImported', { names: okNames.join('、') }));
    }
    if (failed.length > 0) {
      toast('error', failed.join('；'));
    }
  };

  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  // 只用作进出计数，不参与渲染
  const [, setDragDepth] = useState(0);




  return (
    <div className="page">
      <div className="page-inner">
        <h1>{t('skills.title')}</h1>
        <div className="sub">{t('skills.sub')}</div>

        {/* ───── 推荐市场 ───── */}
        <section className="section">
          <h3>{t('skills.market')}</h3>
          <div className="market-grid">
            {MARKETS.map((m) => (
              <button
                key={m.name}
                className="market-card"
                onClick={() => void openUrl(m.url).catch(() => undefined)}
              >
                <div className="market-name">
                  {m.name}
                  <ExternalLink size={11} style={{ opacity: 0.5 }} />
                </div>
                <div className="market-desc">{t(m.descKey)}</div>
              </button>
            ))}
          </div>
        </section>

        {/* ───── 内置技能 ───── */}
        <section className="section">
          <h3>
            <Sparkles size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
            {t('skills.headBuiltin')}
            <span className="section-hint">{t('skills.builtinHint')}</span>
          </h3>

          {builtins.length === 0 ? (
            <div className="empty-inline">{t('skills.noBuiltin')}</div>
          ) : (
            <div className="skill-list">
              {builtins.map((b) => {
                const on = enabledBuiltin.includes(b.name);
                return (
                  <div className={`skill-card${on ? '' : ' off'}`} key={b.name}>
                    <Sparkles size={15} style={{ opacity: 0.7, flexShrink: 0 }} />
                    <div className="skill-main">
                      <div className="skill-name">
                        {b.name}
                        <span className="skill-badge">{t('skills.badgeBuiltin')}</span>
                        {!on && <span className="skill-badge muted">{t('skills.badgeOff')}</span>}
                      </div>
                      <div className="skill-desc">{b.description || b.target_path}</div>
                      {b.body_chars > 0 && (
                        <div className="skill-meta">
                          {t('skills.chars', { n: b.body_chars })}
                        </div>
                      )}
                    </div>
                    <button
                      className="icon-btn"
                      onClick={() => void viewBuiltin(b)}
                      title={t('skills.viewMd')}
                    >
                      <FileText size={13} />
                    </button>
                    <button
                      className={`switch${on ? ' on' : ''}`}
                      onClick={() => void toggleBuiltin(b.name)}
                      title={on ? t('settings.skillToggleOff') : t('settings.skillToggleOn')}
                      aria-pressed={on}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* ───── 用户导入技能 ───── */}
        <section className="section">
          <h3>
            {t('skills.headUser')}
            <span className="section-hint">{t('skills.userHint')}</span>
          </h3>

          {userSkills.length === 0 ? (
            <div className="empty-inline">
              {t('skills.noImported')}
            </div>
          ) : (
            <div className="skill-list">
              {userSkills.map((u) => {
                const on = enabledUser.includes(u.name);
                return (
                  <div className={`skill-card${on ? '' : ' off'}`} key={u.name}>
                    <Sparkles size={15} style={{ opacity: 0.7, flexShrink: 0 }} />
                    <div className="skill-main">
                      <div className="skill-name">
                        {u.name}
                        <span className="skill-badge">{t('skills.badgeImported')}</span>
                        {!on && <span className="skill-badge muted">{t('skills.badgeOff')}</span>}
                      </div>
                      <div className="skill-desc">{u.description || u.target_path}</div>
                      {u.body_chars > 0 && (
                        <div className="skill-meta">
                          {t('skills.chars', { n: u.body_chars })}
                        </div>
                      )}
                    </div>
                    <button
                      className="icon-btn"
                      onClick={() => void viewUser(u)}
                      title={t('skills.viewMd')}
                    >
                      <FileText size={13} />
                    </button>
                    <button
                      className={`switch${on ? ' on' : ''}`}
                      onClick={() => void toggleUser(u.name)}
                      title={on ? t('settings.skillToggleOff') : t('settings.skillToggleOn')}
                      aria-pressed={on}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* ───── 导入技能 ───── */}
        <section className="section">
          <h3>{t('skills.importSection')}</h3>
          <div className="section-hint">{t('skills.importHintPlain')}</div>

          <div
            className={`drop-zone${dragOver ? ' over' : ''}${busy ? ' busy' : ''}`}
            onDragEnter={(e) => {
              e.preventDefault();
              setDragDepth((d) => d + 1);
              setDragOver(true);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              // 用计数抵消子元素进出造成的抖动
              setDragDepth((d) => {
                const next = Math.max(0, d - 1);
                if (next === 0) setDragOver(false);
                return next;
              });
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDragDepth(0);
              setDragOver(false);
              if (busy) return;
              void importFromFiles(Array.from(e.dataTransfer.files));
            }}
          >
            {busy ? t('skills.importing') : t('skills.dropHint')}
          </div>

          <div className="row-actions">
            <button className="primary" onClick={() => void importZip()}>
              {t('skills.importZip')}
            </button>
            <span className="section-hint">{t('skills.multiHint')}</span>
          </div>
        </section>

      </div>

      {/* SKILL.md 查看 */}
      {viewing && (
        <div className="modal-mask" onClick={() => setViewing(null)}>
          <div
            className="modal"
            style={{ width: 720, maxHeight: '76vh', display: 'flex', flexDirection: 'column' }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3>{viewing.name} · SKILL.md</h3>
            <pre className="skill-body">{viewing.body}</pre>
            <div className="modal-actions">
              <button onClick={() => setViewing(null)}>{t('common.close')}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
