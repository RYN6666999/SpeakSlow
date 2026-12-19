import { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from '../i18n';

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent || '');

function formatTriggerDisplay(triggerId, fallbackLabel) {
  if (!triggerId || triggerId === 'default') return IS_MAC ? '右 ⌥ Option' : (fallbackLabel || '右 Alt / 右 Ctrl');
  if (triggerId === 'metaRight') return IS_MAC ? '右 ⌘ Command' : '右 Meta';
  if (triggerId === 'altRight') return IS_MAC ? '右 ⌥ Option' : '右 Alt';
  if (triggerId === 'ctrlRight') return IS_MAC ? '右 ⌃ Control' : '右 Ctrl';
  return String(triggerId).toUpperCase();
}

/**
 * 热键管理Hook
 * 動態同步 TypeLess 觸發鍵（如 右 ⌘ Command / 右 ⌥ Option / F8–F10）到主面板顯示
 */
export const useHotkey = () => {
  const { t } = useTranslation();
  const [triggerId, setTriggerId] = useState('default');
  const [hotkey, setHotkey] = useState('右 Alt / 右 Ctrl');
  const [isRegistered, setIsRegistered] = useState(false);
  const registeredHotkeyRef = useRef(null);

  useEffect(() => {
    let mounted = true;
    const loadTrigger = async () => {
      try {
        const saved = await window.electronAPI?.getSetting?.('typeless_trigger', 'default');
        if (mounted && saved) setTriggerId(String(saved));
      } catch (e) { /* ignore */ }
    };
    loadTrigger();

    const unsub = window.electronAPI?.onSettingsUpdate?.((data) => {
      if (!mounted) return;
      if (data && typeof data === 'object' && data.typeless_trigger) {
        setTriggerId(String(data.typeless_trigger));
      } else {
        loadTrigger();
      }
    });
    return () => {
      mounted = false;
      if (typeof unsub === 'function') unsub();
    };
  }, []);

  const registerHotkey = async (newHotkey) => {
    try {
      if (registeredHotkeyRef.current === newHotkey && isRegistered) {
        return true;
      }
      if (window.electronAPI) {
        const result = await window.electronAPI.registerHotkey(newHotkey);
        if (result.success) {
          registeredHotkeyRef.current = newHotkey;
          setHotkey(newHotkey);
          setIsRegistered(true);
          return true;
        }
      }
      return false;
    } catch (error) {
      if (window.electronAPI && window.electronAPI.log) {
        window.electronAPI.log('error', '注册热键失败:', error);
      }
      return false;
    }
  };

  const unregisterHotkey = async (hotkeyToUnregister) => {
    try {
      if (window.electronAPI) {
        const result = await window.electronAPI.unregisterHotkey(hotkeyToUnregister || hotkey);
        if (result.success) {
          setIsRegistered(false);
        }
      }
    } catch (error) {
      if (window.electronAPI && window.electronAPI.log) {
        window.electronAPI.log('error', '注销热键失败:', error);
      }
    }
  };

  const syncRecordingState = useCallback(async (isRecording) => {
    try {
      if (window.electronAPI) {
        await window.electronAPI.setRecordingState(isRecording);
      }
    } catch (error) {
      if (window.electronAPI && window.electronAPI.log) {
        window.electronAPI.log('error', '同步录音状态失败:', error);
      }
    }
  }, []);

  const displayHotkey = formatTriggerDisplay(triggerId, t('panel.hotkeyName'));

  return {
    hotkey: displayHotkey,
    rawHotkey: triggerId,
    isRegistered,
    registerHotkey,
    unregisterHotkey,
    syncRecordingState
  };
};
