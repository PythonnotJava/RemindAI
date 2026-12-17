// 宠物设置页
//
// V2 变更：删除商店与成就系统，只保留「设置」部分。
// 宠物不再是经济玩法的载体，而是一个纯陪伴 + 快捷问答的悬浮组件。

import { useApp } from '@/state/store';
import type { PetSettings } from '@/core/types';
import { notify } from '@/core/system';
import { speakWithEngine } from '@/core/tts';
import { useEffect, useState } from 'react';
import { Cat, Volume2, Plus, Pencil, Trash2 } from 'lucide-react';

import { useT } from '@/ui/i18n';
import { api } from '@/ui/api';
import { BUILTIN_PET_INSTRUCTIONS } from '@/core/pet_instructions';
import { Live2dCanvas } from '@/ui/components/Live2dCanvas';
import { live2dBridge } from '@/ui/components/live2dBridge';
import { EMOTIONS, applyEmotion } from '@/core/live2d_emotions';

export function PetPage() {
  const settings = useApp((s) => s.settings);
  const update = useApp((s) => s.updateSettings);
  const modelCards = useApp((s) => s.modelCards);
  const toast = useApp((s) => s.toast);
  const pet = settings.pet;
  // 火山引擎要三个字段齐全才算就绪
  const ttsReady =
    pet.ttsEngine === 'system' ||
    (pet.ttsEngine === 'volcano' &&
      Boolean(pet.volcanoApiKey.trim() && pet.volcanoVoiceType.trim()));
  const t = useT();

  // 可用的 Live2D 模型：内置的 + 用户自己放进数据目录的
  const [models, setModels] = useState<{ dir: string; manifest: string; name: string }[]>([]);
  const [scanning, setScanning] = useState(false);

  const scanModels = () => {
    setScanning(true);
    void api
      .listLive2dModels()
      .then(setModels)
      .catch(() => setModels([]))
      .finally(() => setScanning(false));
  };

  useEffect(() => {
    scanModels();
  }, []);

  // 看板：模型加载后从控制桥读动作组
  const [groups, setGroups] = useState<string[]>([]);
  const [lastMotion, setLastMotion] = useState('');
  const [lastEmotion, setLastEmotion] = useState('');

  useEffect(() => {
    setGroups([]);
    const timer = window.setInterval(() => {
      const gs = live2dBridge.current?.motionGroups();
      if (gs && gs.length > 0) {
        setGroups(gs);
        window.clearInterval(timer);
      }
    }, 400);
    return () => window.clearInterval(timer);
  }, [settings.petLive2dModel]);

  const playGroup = (name: string) => {
    void live2dBridge.current?.playMotion(name);
    setLastMotion(name);
  };

  // 自定义指令的编辑弹窗：null 表示关闭
  const [editingInstr, setEditingInstr] = useState<{ id?: string; name: string; prompt: string } | null>(
    null,
  );

  const saveInstruction = () => {
    if (!editingInstr) return;
    const name = editingInstr.name.trim();
    const prompt = editingInstr.prompt.trim();
    if (!name || !prompt) return;

    const list = pet.customInstructions.slice();
    if (editingInstr.id) {
      const idx = list.findIndex((x) => x.id === editingInstr.id);
      if (idx >= 0) list[idx] = { id: editingInstr.id, name, prompt };
    } else {
      list.push({ id: `ins_${Date.now().toString(36)}`, name, prompt });
    }
    setPet({ customInstructions: list });
    setEditingInstr(null);
  };

  const removeInstruction = (id: string) => {
    setPet({ customInstructions: pet.customInstructions.filter((x) => x.id !== id) });
  };

  const setPet = (patch: Partial<PetSettings>) =>
    void update({ pet: { ...pet, ...patch } });


  return (
    <div className="page">
      <div className="page-inner">
        <h1>{t('pet.title')}</h1>
        <div className="sub">
          {t('pet.sub')}
        </div>

        {/* 状态栏：一眼看清宠物当前是什么状态 */}
        <div className="pet-statusbar">
          <span className={`pet-pill ${pet.visible ? 'on' : ''}`}>
            <span className="pet-dot" />
            {pet.visible ? t('pet.stateOn') : t('pet.stateOff')}
          </span>
          <span className="pet-pill">
            {pet.modelCardId
              ? modelCards.find((c) => c.id === pet.modelCardId)?.name ?? t('pet.notEnabled')
              : t('pet.followDefault')}
          </span>
          <span className={`pet-pill${ttsReady ? ' on' : ''}`}>
            <span className="pet-dot" />
            {pet.ttsEngine === 'none'
              ? t('pet.ttsNone')
              : pet.ttsEngine === 'system'
                ? t('pet.ttsSystemReady')
                : ttsReady
                  ? t('pet.volcanoReady')
                  : t('pet.volcanoIncomplete')}
          </span>
        </div>

        <section className="section">
          <h3>{t('pet.appearance')}</h3>
          <div className="field">
            <div>
              <div className="label">{t('pet.show')}</div>
              <div className="desc">{t('pet.showHint')}</div>
            </div>
            <div className="control">
              <button
                className={`switch ${pet.visible ? 'on' : ''}`}
                onClick={() => setPet({ visible: !pet.visible })}
              />
            </div>
          </div>
        </section>
        <section className="section">
          <h3>{t('pet.live2dSection')}</h3>
          <div className="field">
            <div>
              <div className="label">{t('pet.currentAvatar')}</div>
              <div className="desc">{t('pet.avatarHint')}</div>
            </div>
            <div className="control" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <select
                value={settings.petLive2dModel}
                onChange={(e) => void update({ petLive2dModel: e.target.value })}
                disabled={models.length === 0}
              >
                <option value="">{t('pet.notSelected')}</option>
                {models.map((m) => (
                  <option key={m.dir} value={m.dir}>
                    {m.name}
                  </option>
                ))}
              </select>
              <button className="ghost" onClick={scanModels} disabled={scanning}>
                {scanning ? t('pet.scanning') : t('common.refresh')}
              </button>
            </div>
          </div>


          {/* 看板：直接预览并逐个试动作 */}
          {settings.petLive2dModel && (
            <div className="pet-stage">
              <div className="pet-stage-canvas">
                <Live2dCanvas
                  dir={settings.petLive2dModel}
                  manifest={`${settings.petLive2dModel}.model3.json`}
                  width={220}
                  height={320}
                />
              </div>
              <div className="pet-stage-side">
                <div className="pet-stage-title">{t('pet.stageTitle')}</div>
                {groups.length === 0 ? (
                  <div className="pet-stage-hint">{t('pet.stageLoading')}</div>
                ) : (
                  <div className="pet-stage-actions">
                    {groups.map((name) => (
                      <button
                        key={name}
                        className={`ghost${lastMotion === name ? ' active' : ''}`}
                        onClick={() => playGroup(name)}
                        title={t('pet.playMotion', { name })}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                )}
                <div className="pet-stage-title" style={{ marginTop: 4 }}>
                  {t('pet.emotions')}
                </div>
                <div className="pet-stage-actions">
                  {EMOTIONS.map((e) => (
                    <button
                      key={e.name}
                      className={`ghost${lastEmotion === e.name ? ' active' : ''}`}
                      onClick={() => {
                        applyEmotion(live2dBridge.current, e.name);
                        setLastEmotion(e.name);
                      }}
                    >
                      {e.label}
                    </button>
                  ))}
                </div>
                {lastMotion && (
                  <div className="pet-stage-hint">{t('pet.lastMotion', { name: lastMotion })}</div>
                )}
              </div>
            </div>
          )}

          {models.length === 0 && (
            <div className="empty-inline">
              {t('pet.noModels')}
            </div>
          )}
        </section>


        <section className="section">
          <h3>{t('pet.model')}</h3>
          <div className="field">
            <div>
              <div className="label">{t('pet.model')}</div>
              <div className="desc">{t('pet.modelHint')}</div>
            </div>
            <div className="control">
              <select
                value={pet.modelCardId}
                onChange={(e) => setPet({ modelCardId: e.target.value })}
              >
                <option value="">{t('pet.followDefault')}</option>
                {modelCards.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </section>

        <section className="section">
          <h3>{t('pet.personality')}</h3>
          <div className="sub" style={{ marginTop: -6, marginBottom: 12 }}>
            {t('pet.personalityHint')}
          </div>
          <div className="field" style={{ alignItems: 'flex-start' }}>
            <div className="label">{t('pet.personality')}</div>
            <div className="control" style={{ flex: 1 }}>
              <textarea
                rows={4}
                value={pet.personality}
                placeholder={t('pet.personalityPlaceholder')}
                onChange={(e) => setPet({ personality: e.target.value })}
                style={{ width: '100%', resize: 'vertical' }}
              />
              <div className="section-hint" style={{ marginTop: 6 }}>
                {pet.personality.trim() ? t('pet.personalityInjected') : t('pet.personalityDefault')}
              </div>
            </div>
          </div>
        </section>

        <section className="section">
          <h3>{t('pet.voice')}</h3>
          <div className="field">
            <div>
              <div className="label">{t('pet.ttsEngine')}</div>
              <div className="desc">
                {t('pet.ttsHint')}
              </div>
            </div>
            <div className="control">
              <select
                value={pet.ttsEngine}
                onChange={(e) =>
                  setPet({ ttsEngine: e.target.value as PetSettings['ttsEngine'] })
                }
              >
                <option value="none">{t('pet.ttsNone')}</option>
                <option value="system">{t('pet.ttsSystem')}</option>
                <option value="volcano">{t('pet.ttsVolcano')}</option>
              </select>
            </div>
          </div>

          {pet.ttsEngine === 'volcano' && (
            <>
              <div className="field">
                <div>
                  <div className="label">API Key</div>
                  <div className="desc">
                    {t('pet.volcanoKeyHint')}
                  </div>
                </div>
                <div className="control">
                  <input
                    type="password"
                    value={pet.volcanoApiKey}
                    onChange={(e) => setPet({ volcanoApiKey: e.target.value })}
                    placeholder={t('pet.apiKeyPlaceholder')}
                  />
                </div>
              </div>
              <div className="field">
                <div>
                  <div className="label">{t('pet.speakerLabel')}</div>
                  <div className="desc">
                    {t('pet.speakerHint')}
                  </div>
                </div>
                <div className="control">
                  <input
                    value={pet.volcanoVoiceType}
                    onChange={(e) => setPet({ volcanoVoiceType: e.target.value })}
                    placeholder={t('pet.voiceTypePlaceholder')}
                  />
                </div>
              </div>
            </>
          )}

          <div className="field">
            <div className="label">{t('pet.rate')}</div>
            <div className="control" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <input
                type="range"
                min={-50}
                max={100}
                value={pet.speechRate}
                onChange={(e) => setPet({ speechRate: Number(e.target.value) })}
                style={{ flex: 1 }}
              />
              <span style={{ width: 36, textAlign: 'right', fontSize: 12 }}>{pet.speechRate}</span>
            </div>
          </div>

          <div className="field">
            <div className="label">{t('pet.volume')}</div>
            <div className="control" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <input
                type="range"
                min={-50}
                max={100}
                value={pet.loudness}
                onChange={(e) => setPet({ loudness: Number(e.target.value) })}
                style={{ flex: 1 }}
              />
              <span style={{ width: 36, textAlign: 'right', fontSize: 12 }}>{pet.loudness}</span>
            </div>
          </div>
        </section>

        <section className="section">
          <h3>{t('pet.behavior')}</h3>
          <PetDebugPanel />

          <div className="field">
            <div>
              <div className="label">{t('pet.autoWalk')}</div>
              <div className="desc">{t('pet.autoWalkHint')}</div>
            </div>
            <div className="control">
              <button
                className={`switch ${pet.autoWalk ? 'on' : ''}`}
                onClick={() => setPet({ autoWalk: !pet.autoWalk })}
              />
            </div>
          </div>

          {pet.autoWalk && (
            <div className="field">
              <div className="label">{t('pet.walkSpeed')}</div>
              <div className="control" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <input
                  type="range"
                  min={6}
                  max={80}
                  value={pet.walkSpeed}
                  onChange={(e) => setPet({ walkSpeed: Number(e.target.value) })}
                  style={{ width: 200 }}
                />
                <span style={{ fontSize: 12, color: 'var(--text-faint)', width: 60 }}>
                  {pet.walkSpeed} px/s
                </span>
              </div>
            </div>
          )}

          <div className="field">
            <div>
              <div className="label">{t('pet.bubbleAutoClose')}</div>
              <div className="desc">{t('pet.bubbleAutoCloseHint')}</div>
            </div>
            <div className="control" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <input
                type="range"
                min={0}
                max={30}
                value={pet.bubbleAutoCloseSec}
                onChange={(e) => setPet({ bubbleAutoCloseSec: Number(e.target.value) })}
                style={{ flex: 1 }}
              />
              <span style={{ width: 36, textAlign: 'right', fontSize: 12 }}>
                {pet.bubbleAutoCloseSec}s
              </span>
            </div>
          </div>
          <div className="field">
            <div>
              <div className="label">{t('pet.ttsMaxLength')}</div>
              <div className="desc">{t('pet.ttsMaxLengthHint')}</div>
            </div>
            <div className="control" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <input
                type="range"
                min={20}
                max={300}
                step={10}
                value={pet.ttsMaxLength}
                onChange={(e) => setPet({ ttsMaxLength: Number(e.target.value) })}
                style={{ flex: 1 }}
              />
              <span style={{ width: 36, textAlign: 'right', fontSize: 12 }}>
                {pet.ttsMaxLength}
              </span>
            </div>
          </div>

          <div className="field">
            <div>
              <div className="label">{t('pet.testVoice')}</div>
              <div className="desc">
                {pet.ttsEngine === 'none'
                  ? t('pet.voiceOffHint')
                  : t('pet.voiceOnHint')}
              </div>
            </div>
            <div className="control">
              <button
                onClick={() => {
                  void (async () => {
                    const r = await speakWithEngine(t('pet.testPhrase'));
                    if (r.ok) return;
                    // 语音出错不能静默：提示 + 通知，把服务原因写清楚
                    const detail = r.error ?? t('pet.unknownError');
                    toast('error', `${t('pet.ttsFail')}：${detail}`);
                    void notify({
                      title: t('pet.ttsFailTitle'),
                      body: `${pet.ttsEngine === 'volcano' ? t('pet.ttsVolcano') : t('pet.ttsSystem')} — ${detail}`,
                      force: true,
                    });
                  })();
                }}
              >
                {t('pet.listen')}
              </button>
            </div>
          </div>
        </section>

        <section className="section">
          <h3>{t('pet.instructions')}</h3>

          <div className="field">
            <div>
              <div className="label">{t('pet.builtinCommands')}</div>
              <div className="desc">
                {BUILTIN_PET_INSTRUCTIONS.map((x) => x.name).join(' / ')}
                {t('pet.builtinCommandsHint')}
              </div>
            </div>
          </div>
          <div className="sub" style={{ marginTop: -6, marginBottom: 12 }}>
            {t('pet.instructionsHint')}
          </div>

          <div className="row-actions">
            <button className="primary" onClick={() => setEditingInstr({ name: '', prompt: '' })}>
              <Plus size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
              {t('pet.addInstruction')}
            </button>
          </div>

          {pet.customInstructions.length === 0 ? (
            <div className="empty-inline">{t('pet.noInstructions')}</div>
          ) : (
            <div className="instr-list">
              {pet.customInstructions.map((ins) => (
                <div className="instr-card" key={ins.id}>
                  <div className="instr-main">
                    <div className="instr-name">{ins.name}</div>
                    <div className="instr-prompt">{ins.prompt}</div>
                  </div>
                  <button
                    className="icon-btn"
                    onClick={() => setEditingInstr(ins)}
                    title={t('common.edit')}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    className="icon-btn danger"
                    onClick={() => removeInstruction(ins.id)}
                    title={t('common.delete')}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="section">
          <h3>{t('pet.status')}</h3>
          <div className="list-card">
            <Cat size={16} style={{ opacity: 0.6 }} />
            <div className="grow">
              <div>{t('pet.overlay')}</div>
              <div className="mono">
                {pet.visible ? t('pet.stateOn') : t('pet.stateOff')}
              </div>
            </div>
          </div>
          <div className="list-card">
            <Volume2 size={16} style={{ opacity: 0.6 }} />
            <div className="grow">
              <div>{t('pet.voice')}</div>
              <div className="mono">
                {pet.ttsEngine === 'none'
                  ? t('pet.notEnabled')
                  : pet.ttsEngine === 'system'
                    ? t('pet.ttsSystem')
                    : t('pet.ttsVolcano')}
              </div>
            </div>
          </div>
        </section>
      </div>
      {editingInstr && (
        <div className="modal-mask" onClick={() => setEditingInstr(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{editingInstr.id ? t('pet.editInstruction') : t('pet.addInstruction')}</h3>
            <div className="field">
              <div className="label">{t('pet.instrName')}</div>
              <div className="control">
                <input
                  value={editingInstr.name}
                  onChange={(e) => setEditingInstr({ ...editingInstr, name: e.target.value })}
                  placeholder={t('pet.instrNamePlaceholder')}
                  autoFocus
                />
              </div>
            </div>
            <div className="field" style={{ alignItems: 'flex-start' }}>
              <div className="label">{t('pet.instrPrompt')}</div>
              <div className="control" style={{ flex: 1 }}>
                <textarea
                  value={editingInstr.prompt}
                  onChange={(e) => setEditingInstr({ ...editingInstr, prompt: e.target.value })}
                  placeholder={t('pet.instrPromptPlaceholder')}
                  rows={4}
                  style={{ width: '100%' }}
                />
              </div>
            </div>
            <div className="modal-actions">
              <button onClick={() => setEditingInstr(null)}>{t('common.cancel')}</button>
              <button
                className="primary"
                onClick={saveInstruction}
                disabled={!editingInstr.name.trim() || !editingInstr.prompt.trim()}
              >
                {t('common.save')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


/** 调试面板：手动给浮动宠物派事件，省得每次都去点它 */
function PetDebugPanel() {
  const t = useT();
  const [fired, setFired] = useState<string | null>(null);

  const fire = (kind: string) => {
    window.dispatchEvent(new CustomEvent('pet:debug', { detail: kind }));
    setFired(kind);
    window.setTimeout(() => setFired(null), 900);
  };

  const items: Array<[string, string]> = [
    ['tap', 'pet.debugTap'],
    ['double', 'pet.debugDouble'],
    ['drag', 'pet.debugDrag'],
    ['wake', 'pet.debugWake'],
    ['random', 'pet.debugRandom'],
    ['happy', 'pet.debugHappy'],
    ['mad', 'pet.debugMad'],
  ];

  return (
    <div className="field" style={{ alignItems: 'flex-start' }}>
      <div>
        <div className="label">{t('pet.debug')}</div>
        <div className="desc">
          {t('pet.debugHint')}
          {fired ? ` · ${fired}` : ''}
        </div>
      </div>
      <div className="control" style={{ flex: 1 }}>
        <div className="debug-grid">
          {items.map(([kind, key]) => (
            <button
              key={kind}
              className={`ghost${fired === kind ? ' active' : ''}`}
              onClick={() => fire(kind)}
            >
              {t(key)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
