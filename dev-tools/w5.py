import io

p = 'src/ui/pages/ChatPage.tsx'
s = io.open(p, encoding='utf-8').read()

# ── 1. Loop chip → 弹层三滑杆 ──
old_loop = """                  <select
                    value={settings.loopMaxRounds}
                    onChange={(e) => updateSettings({ loopMaxRounds: Number(e.target.value) })}
                    title={t('chat.loopTitle')}
                    style={{ width: 108, height: 28, padding: '0 8px', fontSize: 12 }}
                  >
                    <option value={0}>{t('chat.loopOff')}</option>
                    <option value={3}>{t('chat.loopRounds', { n: 3 })}</option>
                    <option value={6}>{t('chat.loopRounds', { n: 6 })}</option>
                    <option value={12}>{t('chat.loopRounds', { n: 12 })}</option>
                  </select>"""
new_loop = """                  <ChipButton
                    label={
                      settings.loopMaxRounds === 0
                        ? t('chat.loopOff')
                        : t('chat.loopRounds', { n: settings.loopMaxRounds })
                    }
                    active={settings.loopMaxRounds > 0}
                    open={openChip === 'loop'}
                    onClick={() => setOpenChip(openChip === 'loop' ? null : 'loop')}
                  />"""
assert old_loop in s, 'loop select anchor missing'
s = s.replace(old_loop, new_loop, 1)

# ── 2. Loop 弹层 ──
loop_popup = """
                {openChip === 'loop' && (
                  <div className="chip-popup" style={{ minWidth: 300 }}>
                    <div className="chip-popup-head">{t('chat.loopTitle')}</div>
                    <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                      {/* 自动继续的总开关 + 档位 */}
                      <div>
                        <div className="loop-label">{t('chat.loopAuto')}</div>
                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                          {[0, 3, 6, 12].map((n) => (
                            <button
                              key={n}
                              className={`intent-card${settings.loopMaxRounds === n ? ' active' : ''}`}
                              onClick={() => updateSettings({ loopMaxRounds: n })}
                            >
                              {n === 0 ? t('chat.loopOff') : `${n}`}
                            </button>
                          ))}
                        </div>
                      </div>

                      {[
                        ['loopMaxTurns', 'chat.loopTurns', 3, 60],
                        ['loopMaxToolCalls', 'chat.loopTools', 10, 300],
                      ].map(([key, labelKey, min, max]) => (
                        <div key={key as string}>
                          <div className="loop-label">
                            {t(labelKey as string)}
                            <span className="mono">{settings[key as 'loopMaxTurns']}</span>
                          </div>
                          <input
                            type="range"
                            min={min as number}
                            max={max as number}
                            value={settings[key as 'loopMaxTurns']}
                            onChange={(e) =>
                              updateSettings({ [key as string]: Number(e.target.value) })
                            }
                            style={{ width: '100%' }}
                          />
                        </div>
                      ))}

                      <div>
                        <div className="loop-label">
                          {t('chat.loopTokens')}
                          <span className="mono">{Math.round(settings.loopMaxTokens / 1000)}k</span>
                        </div>
                        <input
                          type="range"
                          min={8}
                          max={512}
                          step={8}
                          value={Math.round(settings.loopMaxTokens / 1000)}
                          onChange={(e) =>
                            updateSettings({ loopMaxTokens: Number(e.target.value) * 1000 })
                          }
                          style={{ width: '100%' }}
                        />
                      </div>
                    </div>
                  </div>
                )}
"""
anchor = "                {openChip === 'workspace' && ("
assert anchor in s, 'workspace popup anchor missing'
s = s.replace(anchor, loop_popup.lstrip('\n') + "\n" + anchor, 1)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('loop popup added')
