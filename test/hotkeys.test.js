const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const {
  DEFAULT_KEYS,
  parseAccel,
  matchInput,
  validateKey,
  mergeSavedKeys
} = require('../src/shared/hotkeys')

describe('hotkeys', () => {
  it('parses default accelerators', () => {
    assert.deepEqual(parseAccel('F12'), {
      key: 'f12',
      mods: { ctrl: false, alt: false, shift: false, meta: false }
    })
    assert.deepEqual(parseAccel('Alt+X'), {
      key: 'x',
      mods: { ctrl: false, alt: true, shift: false, meta: false }
    })
  })

  it('matches Electron before-input-event payloads', () => {
    assert.equal(matchInput('Alt+Z', { key: 'z', modifiers: ['alt'] }), true)
    assert.equal(matchInput('Alt+Z', { key: 'z', modifiers: [] }), false)
    assert.equal(matchInput('F12', { key: 'F12', modifiers: [] }), true)
  })

  it('rejects empty, reserved, and bare letter keys', () => {
    assert.equal(validateKey(''), '键位为空')
    assert.equal(validateKey('Alt+F4'), '该组合被系统占用')
    assert.equal(validateKey('A'), '请带上 Ctrl / Alt / Shift，或改用 F1~F12 等功能键')
    assert.equal(validateKey('F12'), null)
    assert.equal(validateKey('Alt+B'), null)
  })

  it('fills missing saved keys from defaults', () => {
    const merged = mergeSavedKeys({ transparent: { key: 'F2', mode: 'global' } })
    assert.equal(merged.transparent.key, 'F2')
    assert.equal(merged.transparent.mode, 'global')
    assert.deepEqual(merged.boss, DEFAULT_KEYS.boss)
  })
})
