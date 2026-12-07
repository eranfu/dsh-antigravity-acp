/* Generated from src/client/index.tsx via scripts/build-client.mjs */
window.__ModuleLoader__.load({
  id: 'dsh-bundle-antigravity-acp',
  factory: (require) => {
    const exports = {};
    const module = { exports };
    const __optionalRequire = (id) => { try { return require(id); } catch { return undefined; } };
//#region \0rolldown/runtime.js
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
	if (from && typeof from === "object" || typeof from === "function") for (var keys = __getOwnPropNames(from), i = 0, n = keys.length, key; i < n; i++) {
		key = keys[i];
		if (!__hasOwnProp.call(to, key) && key !== except) __defProp(to, key, {
			get: ((k) => from[k]).bind(null, key),
			enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
		});
	}
	return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(isNodeMode || !mod || !mod.__esModule || !__hasOwnProp.call(mod, "default") ? __defProp(target, "default", {
	value: mod,
	enumerable: true
}) : target, mod));
//#endregion
let react = require("react");
react = __toESM(react, 1);
const STYLE_ATTR = "data-dpui-style";
const REF_ATTR = "data-dpui-refs";
const REV_ATTR = "data-dpui-rev";
const PROVIDER_UI_STYLES = `
[data-dpui="v1"] {
  display: grid;
  gap: 14px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary, inherit);
}
.dpui-shell {
  max-width: 760px;
  box-sizing: border-box;
}
.dpui-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dpui-header-text {
  display: grid;
  gap: 3px;
  min-width: 0;
}
.dpui-title {
  margin: 0;
  font-size: 15px;
  line-height: 1.35;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}
.dpui-subtitle,
.dpui-muted {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dpui-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, .22));
  padding-bottom: 8px;
}
.dpui-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}
.dpui-tab:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, .12));
  color: var(--dsw-alias-label-primary, inherit);
}
.dpui-tab[aria-selected="true"] {
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, .16));
  border-color: var(--dsw-alias-border-l2, rgba(128, 128, 128, .28));
  color: var(--dsw-alias-label-primary, inherit);
}
.dpui-tab:disabled {
  opacity: .45;
  cursor: not-allowed;
}
.dpui-tabpanel {
  display: grid;
  gap: 12px;
}
.dpui-tabpanel[hidden] {
  display: none;
}
.dpui-segmented {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, .22));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, .08));
  box-sizing: border-box;
}
.dpui-seg-btn {
  border: 1px solid transparent;
  border-radius: 6px;
  padding: 4px 10px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.dpui-seg-btn:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary, inherit);
}
.dpui-seg-btn[aria-selected="true"],
.dpui-seg-btn[aria-checked="true"] {
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, .18));
  border-color: var(--dsw-alias-border-l1, rgba(128, 128, 128, .22));
  color: var(--dsw-alias-label-primary, inherit);
  font-weight: 600;
}
.dpui-seg-btn:disabled {
  opacity: .45;
  cursor: not-allowed;
}
.dpui-card {
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, .22));
  border-radius: 10px;
  padding: 12px 14px;
  display: grid;
  gap: 10px;
  background: var(--dsw-alias-bg-layer-1, transparent);
}
.dpui-card[data-active="true"] {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #1677ff) 55%, transparent);
}
.dpui-section {
  display: grid;
  gap: 10px;
}
.dpui-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dpui-section-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}
.dpui-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dpui-row-between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.dpui-kv {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  line-height: 1.5;
}
.dpui-kv-label {
  flex: none;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dpui-kv-value {
  min-width: 0;
  overflow-wrap: anywhere;
  text-align: right;
  color: var(--dsw-alias-label-primary, inherit);
  font-variant-numeric: tabular-nums;
  font-weight: 500;
}
.dpui-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 5px 12px;
  min-height: 28px;
  box-sizing: border-box;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .3));
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
.dpui-btn[data-size="sm"] {
  padding: 3px 8px;
  min-height: 24px;
  font-size: 11px;
}
.dpui-btn:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, .12));
}
.dpui-btn:disabled {
  cursor: not-allowed;
  opacity: .5;
}
.dpui-btn[data-variant="primary"] {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #1677ff) 55%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #1677ff) 14%, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-weight: 600;
}
.dpui-btn[data-variant="primary"]:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #1677ff) 22%, transparent);
}
.dpui-btn[data-variant="danger"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 55%, transparent);
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.dpui-btn[data-variant="danger"]:hover:not(:disabled),
.dpui-btn[data-variant="danger"][data-confirm="true"] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 15%, transparent);
}
.dpui-btn[data-variant="danger"][data-confirm="true"] {
  font-weight: 600;
}
.dpui-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  min-height: 26px;
  box-sizing: border-box;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .28));
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}
.dpui-chip:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, .12));
  color: var(--dsw-alias-label-primary, inherit);
}
.dpui-chip[aria-pressed="true"] {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #1677ff) 55%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #1677ff) 12%, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-weight: 600;
}
.dpui-chip:disabled {
  opacity: .5;
  cursor: not-allowed;
}
.dpui-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.5;
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, .14));
  color: var(--dsw-alias-label-secondary, inherit);
  white-space: nowrap;
}
.dpui-tag[data-tone="brand"] {
  color: var(--dsw-alias-brand-primary, #1677ff);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #1677ff) 14%, transparent);
}
.dpui-tag[data-tone="ok"] {
  color: var(--dsw-alias-state-success-primary, #25b879);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #25b879) 14%, transparent);
}
.dpui-tag[data-tone="warn"] {
  color: var(--dsw-alias-state-warn-primary, #d99b28);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d99b28) 14%, transparent);
}
.dpui-tag[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, #e5534b);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 14%, transparent);
}
.dpui-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--dsw-alias-state-idle-primary, #8b909a);
}
.dpui-dot[data-tone="ok"] { background: var(--dsw-alias-state-success-primary, #25b879); }
.dpui-dot[data-tone="warn"] { background: var(--dsw-alias-state-warn-primary, #d99b28); }
.dpui-dot[data-tone="error"] { background: var(--dsw-alias-state-error-primary, #e5534b); }
.dpui-dot[data-tone="brand"] { background: var(--dsw-alias-brand-primary, #1677ff); }
@keyframes dpui-busy-pulse {
  0%, 100% {
    border-left-color: var(--dsw-alias-brand-primary, #1677ff);
  }
  50% {
    border-left-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #1677ff) 32%, transparent);
  }
}
.dpui-notice {
  box-sizing: border-box;
  margin: 0;
  padding: 9px 12px;
  border-radius: 9px;
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
  border-left: 3px solid var(--dsw-alias-brand-primary, #1677ff);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #1677ff) 9%, transparent);
  color: var(--dsw-alias-label-primary, inherit);
}
.dpui-notice[data-kind="ok"] {
  border-left-color: var(--dsw-alias-state-success-primary, #25b879);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #25b879) 10%, transparent);
}
.dpui-notice[data-kind="warn"] {
  border-left-color: var(--dsw-alias-state-warn-primary, #d99b28);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d99b28) 10%, transparent);
}
.dpui-notice[data-kind="busy"] {
  border-left-color: var(--dsw-alias-brand-primary, #1677ff);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #1677ff) 12%, transparent);
  animation: dpui-busy-pulse 1.8s ease-in-out infinite;
}
.dpui-notice[data-kind="error"] {
  border-left-color: var(--dsw-alias-state-error-primary, #e5534b);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 10%, transparent);
}
.dpui-field {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.dpui-field-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}
.dpui-field-desc {
  font-size: 11px;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dpui-field-desc[data-error="true"] {
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.dpui-field-desc[data-warn="true"] {
  color: var(--dsw-alias-state-warn-primary, #d99b28);
}
.dpui-input,
.dpui-textarea,
.dpui-select {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 10px;
  min-height: 30px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .32));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 12px;
}
.dpui-textarea {
  min-height: 72px;
  line-height: 1.5;
  resize: vertical;
}
.dpui-input[aria-invalid="true"],
.dpui-textarea[aria-invalid="true"],
.dpui-select[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, #e5534b);
}
.dpui-input:disabled,
.dpui-textarea:disabled,
.dpui-select:disabled {
  opacity: .55;
  cursor: not-allowed;
}
.dpui-secret-wrap {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
}
.dpui-secret-wrap .dpui-input {
  flex: 1 1 auto;
  min-width: 0;
}
.dpui-switch-row {
  box-sizing: border-box;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, .22));
  background: var(--dsw-alias-bg-layer-1, transparent);
}
.dpui-switch-row label.dpui-field-label {
  cursor: pointer;
}
.dpui-switch-row[data-disabled="true"] label.dpui-field-label {
  cursor: not-allowed;
}
.dpui-switch {
  flex: none;
  width: 34px;
  height: 20px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .35));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, .24));
  padding: 2px;
  box-sizing: border-box;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: flex-start;
  transition: background 140ms ease, border-color 140ms ease;
}
.dpui-switch[aria-checked="true"] {
  background: var(--dsw-alias-state-success-primary, #25b879);
  border-color: var(--dsw-alias-state-success-primary, #25b879);
}
.dpui-switch:disabled {
  opacity: .5;
  cursor: not-allowed;
}
.dpui-switch-thumb {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, .24);
  transform: translateX(0);
  transition: transform 140ms ease;
}
.dpui-switch[aria-checked="true"] .dpui-switch-thumb {
  transform: translateX(14px);
}
.dpui-dirty-bar {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .28));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, .1));
}
.dpui-dirty-bar[data-sticky="true"] {
  position: sticky;
  bottom: 0;
  z-index: 5;
  backdrop-filter: blur(8px);
}
.dpui-grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px;
}
.dpui-code {
  box-sizing: border-box;
  display: block;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, .12));
  color: var(--dsw-alias-label-primary, inherit);
  user-select: all;
}
.dpui-code-wrap {
  box-sizing: border-box;
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
.dpui-code-wrap .dpui-code {
  flex: 1 1 auto;
  min-width: 0;
}
.dpui-model-list {
  display: grid;
  gap: 10px;
}
.dpui-model-scroll {
  display: grid;
  gap: 10px;
  max-height: 360px;
  overflow-y: auto;
  padding-right: 2px;
}
.dpui-model-empty {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.dpui-model-group {
  display: grid;
  gap: 6px;
}
.dpui-model-group-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}
.dpui-model-row {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, .2));
  background: var(--dsw-alias-bg-layer-1, transparent);
  transition: opacity 120ms ease;
}
.dpui-model-row[data-enabled="false"] {
  opacity: .62;
}
.dpui-model-info {
  display: grid;
  gap: 3px;
  min-width: 0;
}
.dpui-model-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
  overflow-wrap: anywhere;
}
.dpui-model-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dpui-progress {
  display: block;
  width: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, .22));
  overflow: hidden;
}
.dpui-progress-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-state-success-primary, #25b879);
  transition: width 160ms ease;
}
.dpui-progress-fill[data-tone="brand"] { background: var(--dsw-alias-brand-primary, #1677ff); }
.dpui-progress-fill[data-tone="warn"] { background: var(--dsw-alias-state-warn-primary, #d99b28); }
.dpui-progress-fill[data-tone="error"] { background: var(--dsw-alias-state-error-primary, #e5534b); }
.dpui-progress-fill[data-tone="idle"] { background: var(--dsw-alias-state-idle-primary, #8b909a); }
.dpui-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  min-height: 26px;
  box-sizing: border-box;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .3));
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
  max-width: min(52vw, 260px);
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease;
}
.dpui-pill:not([data-interactive="false"]):hover {
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, .12));
}
.dpui-pill[data-interactive="false"] {
  cursor: default;
}
.dpui-pill[data-stale="true"] {
  opacity: .72;
}
.dpui-pill[data-tone="warn"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d99b28) 50%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d99b28) 12%, transparent);
}
.dpui-pill[data-tone="error"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 50%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 12%, transparent);
}
.dpui-pill-label {
  overflow: hidden;
  text-overflow: ellipsis;
}
.dpui-pill-value {
  font-variant-numeric: tabular-nums;
}
.dpui-pill-bars {
  display: grid;
  gap: 2px;
}
.dpui-pill-bars[data-sparse="true"] {
  gap: 3px;
}
.dpui-popover {
  box-sizing: border-box;
  position: fixed;
  z-index: 10000;
  width: min(320px, calc(100vw - 24px));
  max-height: min(70vh, 420px);
  overflow-y: auto;
  padding: 12px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .3));
  background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, #1e1f24));
  color: var(--dsw-alias-label-primary, inherit);
  box-shadow: 0 10px 28px rgba(0, 0, 0, .28);
  display: grid;
  gap: 10px;
  font-size: 12px;
  line-height: 1.5;
}
[data-dpui="v1"] :is(button, a, input, select, textarea):focus-visible,
.dpui-pill:focus-visible,
.dpui-popover :is(button, a, input, select, textarea):focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #4a90e2);
  outline-offset: 2px;
}
@media (prefers-reduced-motion: reduce) {
  [data-dpui="v1"] *,
  .dpui-pill,
  .dpui-pill *,
  .dpui-popover,
  .dpui-popover * {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
  }
}
`;
/**
* Mount the shared stylesheet into `document.head` with reference counting.
* Safe to call from multiple plugins on the same page; returns a disposer.
* Newer style revisions within the same major version upgrade the sheet in place.
*/
function mountProviderUiStyles() {
	if (typeof document === "undefined" || !document.head || typeof document.createElement !== "function") return () => void 0;
	let el = document.head.querySelector(`style[${STYLE_ATTR}="v1"]`);
	if (!el) {
		el = document.createElement("style");
		el.setAttribute(STYLE_ATTR, "v1");
		el.setAttribute(REF_ATTR, "1");
		el.setAttribute(REV_ATTR, String(2));
		el.textContent = PROVIDER_UI_STYLES;
		document.head.appendChild(el);
	} else {
		const next = (Number.parseInt(el.getAttribute(REF_ATTR) ?? "0", 10) || 0) + 1;
		el.setAttribute(REF_ATTR, String(next));
		if (2 > (Number.parseInt(el.getAttribute(REV_ATTR) ?? "0", 10) || 0)) {
			el.textContent = PROVIDER_UI_STYLES;
			el.setAttribute(REV_ATTR, String(2));
		}
	}
	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		const current = document.head?.querySelector(`style[${STYLE_ATTR}="v1"]`);
		if (!current) return;
		const remaining = (Number.parseInt(current.getAttribute(REF_ATTR) ?? "1", 10) || 1) - 1;
		if (remaining <= 0) current.remove();
		else current.setAttribute(REF_ATTR, String(remaining));
	};
}
//#endregion
//#region node_modules/dsh-provider-ui/dist/portal.js
let directCreatePortal;
let optionalRequire;
let resolvedCreatePortal;
function setCreatePortal(fn) {
	directCreatePortal = fn;
}
function setPortalRequire(fn) {
	optionalRequire = fn;
	resolvedCreatePortal = void 0;
}
function getCreatePortal() {
	if (typeof document === "undefined" || !document.body) return null;
	if (typeof directCreatePortal === "function") return directCreatePortal;
	if (resolvedCreatePortal !== void 0) return resolvedCreatePortal;
	try {
		const mod = optionalRequire?.("react-dom");
		const fn = mod?.createPortal ?? mod?.default?.createPortal;
		resolvedCreatePortal = typeof fn === "function" ? fn : null;
	} catch {
		resolvedCreatePortal = null;
	}
	return resolvedCreatePortal;
}
function renderInBodyPortal(children) {
	if (typeof document === "undefined" || !document.body) return children;
	const createPortal = getCreatePortal();
	return createPortal ? createPortal(children, document.body) : children;
}
//#endregion
//#region node_modules/dsh-provider-ui/dist/components/Primitives.js
function joinClass(...parts) {
	return parts.filter(Boolean).join(" ");
}
function hasRenderable$1(value) {
	return value !== void 0 && value !== null && value !== "" && value !== false;
}
const Button = react.default.forwardRef(function Button({ variant = "default", size = "md", confirming, className, type = "button", ...rest }, ref) {
	return react.default.createElement("button", {
		ref,
		type,
		className: joinClass("dpui-btn", className),
		"data-variant": variant === "default" ? void 0 : variant,
		"data-size": size === "md" ? void 0 : size,
		"data-confirm": confirming ? "true" : void 0,
		...rest
	});
});
function ConfirmButton({ label, confirmLabel, onConfirm, disabled, resetMs = 3e3, variant = "danger", onKeyDown, ...rest }) {
	const [confirming, setConfirming] = react.default.useState(false);
	const timerRef = react.default.useRef(void 0);
	const clearTimer = react.default.useCallback(() => {
		if (timerRef.current !== void 0) {
			clearTimeout(timerRef.current);
			timerRef.current = void 0;
		}
	}, []);
	react.default.useEffect(() => clearTimer, [clearTimer]);
	react.default.useEffect(() => {
		if (disabled && confirming) {
			setConfirming(false);
			clearTimer();
		}
	}, [
		disabled,
		confirming,
		clearTimer
	]);
	const handleClick = () => {
		if (disabled) return;
		if (confirming) {
			clearTimer();
			setConfirming(false);
			onConfirm();
			return;
		}
		setConfirming(true);
		clearTimer();
		timerRef.current = setTimeout(() => {
			timerRef.current = void 0;
			setConfirming(false);
		}, resetMs);
	};
	const handleKeyDown = (event) => {
		if (confirming && event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			clearTimer();
			setConfirming(false);
		}
		onKeyDown?.(event);
	};
	return react.default.createElement(Button, {
		variant,
		confirming,
		disabled,
		"aria-live": "polite",
		onClick: handleClick,
		onKeyDown: handleKeyDown,
		...rest
	}, confirming ? confirmLabel : label);
}
const Card = react.default.forwardRef(function Card({ active, as = "section", className, children, ...rest }, ref) {
	return react.default.createElement(as, {
		...rest,
		ref,
		className: joinClass("dpui-card", className),
		"data-active": active ? "true" : void 0
	}, children);
});
function Tag({ tone = "default", className, children, ...rest }) {
	return react.default.createElement("span", {
		className: joinClass("dpui-tag", className),
		"data-tone": tone === "default" ? void 0 : tone,
		...rest
	}, children);
}
function StatusDot({ tone = "idle", className, ...rest }) {
	return react.default.createElement("span", {
		"aria-hidden": true,
		className: joinClass("dpui-dot", className),
		"data-tone": tone === "idle" ? void 0 : tone,
		...rest
	});
}
function Notice({ kind = "info", className, children, role, ...rest }) {
	return react.default.createElement("div", {
		className: joinClass("dpui-notice", className),
		"data-kind": kind === "info" ? void 0 : kind,
		role: role ?? (kind === "error" ? "alert" : "status"),
		...rest
	}, children);
}
const Switch = react.default.forwardRef(function Switch({ checked, disabled, onChange, className, ...rest }, ref) {
	return react.default.createElement("button", {
		ref,
		type: "button",
		role: "switch",
		className: joinClass("dpui-switch", className),
		"aria-checked": checked,
		disabled,
		onClick: () => {
			if (!disabled) onChange(!checked);
		},
		...rest
	}, react.default.createElement("span", { className: "dpui-switch-thumb" }));
});
function SwitchRow({ label, ariaLabel, description, checked, disabled, onChange, className, ...rest }) {
	const baseId = react.default.useId();
	const switchId = `${baseId}-switch`;
	const labelId = `${baseId}-label`;
	const descId = `${baseId}-desc`;
	const showDesc = hasRenderable$1(description);
	const explicitAria = ariaLabel ?? (typeof label === "string" ? label : void 0);
	return react.default.createElement("div", {
		className: joinClass("dpui-switch-row", className),
		"data-disabled": disabled ? "true" : void 0,
		...rest
	}, react.default.createElement("div", { className: "dpui-field" }, react.default.createElement("label", {
		htmlFor: switchId,
		id: labelId,
		className: "dpui-field-label"
	}, label), showDesc ? react.default.createElement("span", {
		id: descId,
		className: "dpui-field-desc"
	}, description) : null), react.default.createElement(Switch, {
		id: switchId,
		checked,
		disabled,
		"aria-label": explicitAria,
		"aria-labelledby": explicitAria ? void 0 : labelId,
		"aria-describedby": showDesc ? descId : void 0,
		onChange
	}));
}
function Field({ label, description, error, htmlFor, as, className, children, ...rest }) {
	const useDiv = as === "div" || htmlFor !== void 0;
	const showError = hasRenderable$1(error);
	const showDesc = hasRenderable$1(description);
	const body = react.default.createElement(react.default.Fragment, null, useDiv && htmlFor !== void 0 ? react.default.createElement("label", {
		htmlFor,
		className: "dpui-field-label"
	}, label) : react.default.createElement("span", { className: "dpui-field-label" }, label), children, showError ? react.default.createElement("span", {
		className: "dpui-field-desc",
		"data-error": "true",
		role: "alert"
	}, error) : showDesc ? react.default.createElement("span", { className: "dpui-field-desc" }, description) : null);
	if (useDiv) return react.default.createElement("div", {
		className: joinClass("dpui-field", className),
		...rest
	}, body);
	return react.default.createElement("label", {
		className: joinClass("dpui-field", className),
		...rest
	}, body);
}
const TextInput = react.default.forwardRef(function TextInput({ className, ...rest }, ref) {
	return react.default.createElement("input", {
		ref,
		className: joinClass("dpui-input", className),
		...rest
	});
});
react.default.forwardRef(function SecretInput({ defaultRevealed = false, showLabel = "Show", hideLabel = "Hide", toggleAriaLabel, wrapperClassName, disabled, ...rest }, ref) {
	const [revealed, setRevealed] = react.default.useState(defaultRevealed);
	return react.default.createElement("div", { className: joinClass("dpui-secret-wrap", wrapperClassName) }, react.default.createElement(TextInput, {
		ref,
		type: revealed ? "text" : "password",
		disabled,
		...rest
	}), react.default.createElement(Button, {
		size: "sm",
		disabled,
		"aria-pressed": revealed,
		"aria-label": toggleAriaLabel,
		onClick: () => setRevealed((prev) => !prev)
	}, revealed ? hideLabel : showLabel));
});
react.default.forwardRef(function Textarea({ className, ...rest }, ref) {
	return react.default.createElement("textarea", {
		ref,
		className: joinClass("dpui-textarea", className),
		...rest
	});
});
react.default.forwardRef(function Select({ className, ...rest }, ref) {
	return react.default.createElement("select", {
		ref,
		className: joinClass("dpui-select", className),
		...rest
	});
});
react.default.forwardRef(function Chip({ active = false, className, type = "button", ...rest }, ref) {
	return react.default.createElement("button", {
		ref,
		type,
		className: joinClass("dpui-chip", className),
		"aria-pressed": active,
		...rest
	});
});
function KeyValueRow({ label, value, className, ...rest }) {
	return react.default.createElement("div", {
		className: joinClass("dpui-kv", className),
		...rest
	}, react.default.createElement("span", { className: "dpui-kv-label" }, label), react.default.createElement("span", { className: "dpui-kv-value" }, value));
}
function DirtyBar({ dirty, saving = false, canSave = true, sticky = false, hint, saveLabel, savingLabel, discardLabel, resetLabel, onSave, onDiscard, onReset, className, ...rest }) {
	const hasReset = Boolean(onReset && hasRenderable$1(resetLabel));
	if (!dirty && !hasReset) return null;
	return react.default.createElement("div", {
		className: joinClass("dpui-dirty-bar", className),
		"data-sticky": sticky ? "true" : void 0,
		...rest
	}, react.default.createElement("div", { className: "dpui-row" }, hasRenderable$1(hint) ? react.default.createElement("span", { className: "dpui-muted" }, hint) : null, hasReset ? react.default.createElement(Button, {
		disabled: saving,
		onClick: onReset
	}, resetLabel) : null), react.default.createElement("div", { className: "dpui-row" }, dirty && onDiscard && hasRenderable$1(discardLabel) ? react.default.createElement(Button, {
		disabled: saving,
		onClick: onDiscard
	}, discardLabel) : null, react.default.createElement(Button, {
		variant: "primary",
		disabled: saving || !dirty || !canSave,
		onClick: onSave
	}, saving ? savingLabel ?? saveLabel : saveLabel)));
}
//#endregion
//#region node_modules/dsh-provider-ui/dist/components/ProviderShell.js
function hasRenderable(value) {
	return value !== void 0 && value !== null && value !== "" && value !== false;
}
function findNextEnabledIndex(items, fromIndex, step) {
	const len = items.length;
	if (len === 0) return -1;
	for (let offset = 1; offset <= len; offset += 1) {
		const idx = (fromIndex + step * offset + len) % len;
		if (!items[idx]?.disabled) return idx;
	}
	return -1;
}
function findEdgeEnabledIndex(items, fromEnd) {
	if (fromEnd) {
		for (let i = items.length - 1; i >= 0; i -= 1) if (!items[i]?.disabled) return i;
		return -1;
	}
	return items.findIndex((item) => !item.disabled);
}
function Tabs({ tabs, activeTab, onChange, ariaLabel }) {
	const baseId = react.default.useId();
	const tabRefs = react.default.useRef([]);
	const firstEnabledIdx = findEdgeEnabledIndex(tabs, false);
	const activeIdx = tabs.findIndex((tab) => tab.id === activeTab && !tab.disabled);
	const focusableIdx = activeIdx !== -1 ? activeIdx : firstEnabledIdx;
	const handleKeyDown = (event, idx) => {
		let nextIdx = -1;
		if (event.key === "ArrowRight") nextIdx = findNextEnabledIndex(tabs, idx, 1);
		else if (event.key === "ArrowLeft") nextIdx = findNextEnabledIndex(tabs, idx, -1);
		else if (event.key === "Home") nextIdx = findEdgeEnabledIndex(tabs, false);
		else if (event.key === "End") nextIdx = findEdgeEnabledIndex(tabs, true);
		if (nextIdx === -1) return;
		event.preventDefault();
		tabRefs.current[nextIdx]?.focus();
		const target = tabs[nextIdx];
		if (target && !target.disabled && target.id !== activeTab) onChange(target.id);
	};
	return react.default.createElement(react.default.Fragment, null, react.default.createElement("div", {
		className: "dpui-tabs",
		role: "tablist",
		"aria-label": ariaLabel
	}, tabs.map((tab, idx) => {
		const isSelected = tab.id === activeTab;
		return react.default.createElement("button", {
			key: tab.id,
			ref: (el) => {
				tabRefs.current[idx] = el;
			},
			id: `${baseId}-tab-${idx}`,
			type: "button",
			role: "tab",
			className: "dpui-tab",
			"aria-selected": isSelected,
			"aria-controls": `${baseId}-panel-${idx}`,
			tabIndex: idx === focusableIdx ? 0 : -1,
			disabled: tab.disabled,
			onClick: () => {
				if (!tab.disabled) onChange(tab.id);
			},
			onKeyDown: (e) => handleKeyDown(e, idx)
		}, react.default.createElement("span", null, tab.label), hasRenderable(tab.badge) ? react.default.createElement("span", { className: "dpui-tag" }, tab.badge) : null);
	})), tabs.map((tab, idx) => {
		const isActive = tab.id === activeTab;
		if (!isActive && !tab.keepMounted) return null;
		return react.default.createElement("div", {
			key: tab.id,
			id: `${baseId}-panel-${idx}`,
			role: "tabpanel",
			"aria-labelledby": `${baseId}-tab-${idx}`,
			className: "dpui-tabpanel",
			hidden: !isActive
		}, tab.content);
	}));
}
function ProviderShell({ title, subtitle, headerExtra, tabs, activeTab, onTabChange, tablistAriaLabel, className, children }) {
	react.default.useEffect(() => mountProviderUiStyles(), []);
	const defaultTab = tabs?.find((t) => !t.disabled)?.id ?? tabs?.[0]?.id;
	const [uncontrolledTab, setUncontrolledTab] = react.default.useState(defaultTab);
	const candidateTab = activeTab ?? uncontrolledTab;
	const currentTab = candidateTab !== void 0 && tabs?.some((t) => t.id === candidateTab) ? candidateTab : defaultTab;
	const handleTabChange = (next) => {
		if (activeTab === void 0) setUncontrolledTab(next);
		onTabChange?.(next);
	};
	const showTitle = hasRenderable(title);
	const showSubtitle = hasRenderable(subtitle);
	const showHeaderExtra = hasRenderable(headerExtra);
	return react.default.createElement("div", {
		className: className ? `dpui-shell ${className}` : "dpui-shell",
		"data-dpui": "v1"
	}, showTitle || showSubtitle || showHeaderExtra ? react.default.createElement("header", { className: "dpui-header" }, react.default.createElement("div", { className: "dpui-header-text" }, showTitle ? react.default.createElement("h2", { className: "dpui-title" }, title) : null, showSubtitle ? react.default.createElement("p", { className: "dpui-subtitle" }, subtitle) : null), showHeaderExtra ? react.default.createElement("div", { className: "dpui-row" }, headerExtra) : null) : null, tabs && tabs.length > 0 && currentTab !== void 0 ? react.default.createElement(Tabs, {
		tabs,
		activeTab: currentTab,
		onChange: handleTabChange,
		ariaLabel: tablistAriaLabel
	}) : null, children);
}
//#endregion
//#region node_modules/dsh-provider-ui/dist/components/ModelList.js
function ModelList({ items, onToggle, disabled = false, hint, emptyText, noMatchText = "No matching models.", clearSearchLabel = "Clear", searchPlaceholder = "Search models…", searchable, searchThreshold = 8, onRefresh, refreshing = false, refreshLabel = "Refresh", refreshingLabel = "Refreshing…", onSelectAll, onSelectNone, selectAllLabel = "All", selectNoneLabel = "None", switchAriaSuffix = "", warning, maxHeight, className }) {
	const [query, setQuery] = react.default.useState("");
	const showSearch = searchable ?? items.length > searchThreshold;
	const trimmed = query.trim().toLowerCase();
	const filtered = react.default.useMemo(() => {
		if (!trimmed) return items;
		return items.filter((item) => {
			return [
				item.id,
				item.name,
				item.description ?? "",
				item.group ?? "",
				...item.badges?.map((b) => b.label) ?? [],
				...item.meta ?? []
			].join(" ").toLowerCase().includes(trimmed);
		});
	}, [items, trimmed]);
	const visibleIds = react.default.useMemo(() => filtered.map((item) => item.id), [filtered]);
	const grouped = react.default.useMemo(() => {
		if (!filtered.some((item) => Boolean(item.group))) return [{
			group: "",
			rows: filtered
		}];
		const order = [];
		const map = /* @__PURE__ */ new Map();
		for (const item of filtered) {
			const key = item.group ?? "";
			let list = map.get(key);
			if (!list) {
				list = [];
				map.set(key, list);
				order.push(key);
			}
			list.push(item);
		}
		return order.map((group) => ({
			group,
			rows: map.get(group)
		}));
	}, [filtered]);
	const hasToolbar = Boolean(hint || onRefresh || onSelectAll || onSelectNone);
	const scrollStyle = maxHeight === "none" ? {
		maxHeight: "none",
		overflowY: "visible"
	} : maxHeight !== void 0 ? { maxHeight: typeof maxHeight === "number" ? `${maxHeight}px` : maxHeight } : void 0;
	return react.default.createElement("div", { className: className ? `dpui-model-list ${className}` : "dpui-model-list" }, hasToolbar ? react.default.createElement("div", { className: "dpui-row-between" }, hint ? react.default.createElement("span", { className: "dpui-muted" }, hint) : react.default.createElement("span", null), react.default.createElement("div", { className: "dpui-row" }, onSelectAll ? react.default.createElement(Button, {
		disabled: disabled || filtered.length === 0,
		onClick: () => onSelectAll(visibleIds)
	}, selectAllLabel) : null, onSelectNone ? react.default.createElement(Button, {
		disabled: disabled || filtered.length === 0,
		onClick: () => onSelectNone(visibleIds)
	}, selectNoneLabel) : null, onRefresh ? react.default.createElement(Button, {
		disabled: refreshing,
		onClick: onRefresh
	}, refreshing ? refreshingLabel : refreshLabel) : null)) : null, showSearch ? react.default.createElement(TextInput, {
		type: "search",
		placeholder: searchPlaceholder,
		value: query,
		onChange: (e) => setQuery(e.target.value)
	}) : null, items.length === 0 ? react.default.createElement("p", {
		className: "dpui-muted",
		role: "status"
	}, emptyText ?? "No models available.") : filtered.length === 0 ? react.default.createElement("div", {
		className: "dpui-model-empty",
		role: "status"
	}, react.default.createElement("p", { className: "dpui-muted" }, noMatchText), trimmed ? react.default.createElement(Button, {
		size: "sm",
		onClick: () => setQuery("")
	}, clearSearchLabel) : null) : react.default.createElement("div", {
		className: "dpui-model-scroll",
		style: scrollStyle
	}, grouped.map((section) => react.default.createElement("section", {
		key: section.group || "_default",
		className: "dpui-model-group"
	}, section.group ? react.default.createElement("div", { className: "dpui-model-group-head" }, react.default.createElement("span", null, section.group), react.default.createElement("span", { className: "dpui-muted" }, section.rows.length)) : null, section.rows.map((item) => {
		const rowDisabled = disabled || item.disabled === true;
		return react.default.createElement("div", {
			key: item.id,
			className: "dpui-model-row",
			"data-enabled": item.enabled ? "true" : "false",
			title: item.title ?? item.id
		}, react.default.createElement("div", { className: "dpui-model-info" }, react.default.createElement("div", { className: "dpui-row" }, react.default.createElement("span", { className: "dpui-model-name" }, item.name), item.badges?.map((badge, idx) => react.default.createElement(Tag, {
			key: `${badge.label}-${idx}`,
			tone: badge.tone ?? "ok"
		}, badge.label))), item.description ? react.default.createElement("span", { className: "dpui-field-desc" }, item.description) : null, item.meta && item.meta.length > 0 ? react.default.createElement("div", { className: "dpui-model-meta" }, item.meta.map((m, idx) => react.default.createElement("span", { key: `${m}-${idx}` }, m))) : null), react.default.createElement(Switch, {
			checked: item.enabled,
			disabled: rowDisabled,
			"aria-label": switchAriaSuffix ? `${item.name} ${switchAriaSuffix}` : item.name,
			onChange: (nextEnabled) => onToggle(item.id, nextEnabled)
		}));
	})))), warning ? react.default.createElement("p", {
		className: "dpui-field-desc",
		"data-warn": "true",
		role: "status"
	}, warning) : null);
}
//#endregion
//#region node_modules/dsh-provider-ui/dist/components/Quota.js
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? react.default.useLayoutEffect : react.default.useEffect;
function resolveQuotaTone(pct, disabled = false) {
	if (disabled || pct === void 0) return "idle";
	if (pct <= 10) return "error";
	if (pct <= 25) return "warn";
	return "ok";
}
function computePopoverPosition(rect, viewportWidth, viewportHeight) {
	const margin = 12;
	const gap = 8;
	const width = Math.min(320, Math.max(200, viewportWidth - 24));
	const left = Math.max(margin, Math.min(rect.right - width, viewportWidth - width - margin));
	const spaceAbove = Math.max(0, rect.top - gap - margin);
	const spaceBelow = Math.max(0, viewportHeight - rect.bottom - gap - margin);
	const cap = Math.min(420, Math.floor(viewportHeight * .7));
	if (spaceAbove >= 180 || spaceAbove >= spaceBelow) return {
		left,
		bottom: Math.max(margin, viewportHeight - rect.top + gap),
		maxHeight: Math.max(120, Math.min(cap, Math.floor(spaceAbove))),
		placement: "above"
	};
	return {
		left,
		top: Math.max(margin, rect.bottom + gap),
		maxHeight: Math.max(120, Math.min(cap, Math.floor(spaceBelow))),
		placement: "below"
	};
}
function QuotaProgressBar({ pct, disabled = false, tone, mini = false, height, label }) {
	const validPct = !disabled && pct !== void 0 && Number.isFinite(pct);
	const clamped = validPct ? Math.max(0, Math.min(100, pct)) : 0;
	const resolvedTone = tone ?? resolveQuotaTone(pct, disabled);
	const h = height ?? (mini ? 4 : 6);
	return react.default.createElement("span", {
		role: "progressbar",
		"aria-label": label,
		"aria-valuemin": 0,
		"aria-valuemax": 100,
		"aria-valuenow": validPct ? Math.round(clamped) : void 0,
		className: "dpui-progress",
		style: {
			width: mini ? "28px" : "100%",
			height: `${h}px`
		}
	}, react.default.createElement("span", {
		className: "dpui-progress-fill",
		"data-tone": resolvedTone === "ok" ? void 0 : resolvedTone,
		style: { width: `${clamped}%` }
	}));
}
function ComposerQuotaPill({ label, value, ariaLabel, title, tone = "default", dot = false, miniBars, stale = false, className, popoverTitle, popoverAriaLabel, onRefresh, refreshing = false, refreshLabel = "Refresh", refreshingLabel = "Refreshing…", closeLabel = "Close", onOpenChange, children }) {
	react.default.useEffect(() => mountProviderUiStyles(), []);
	const [open, setOpen] = react.default.useState(false);
	const openRef = react.default.useRef(open);
	openRef.current = open;
	const [popoverPos, setPopoverPos] = react.default.useState(null);
	const pillRef = react.default.useRef(null);
	const popoverRef = react.default.useRef(null);
	const setOpenSafe = react.default.useCallback((next) => {
		const prev = openRef.current;
		const resolved = typeof next === "function" ? next(prev) : next;
		if (resolved === prev) return;
		openRef.current = resolved;
		setOpen(resolved);
		onOpenChange?.(resolved);
	}, [onOpenChange]);
	const updatePopoverPosition = react.default.useCallback(() => {
		const el = pillRef.current;
		if (!el || typeof window === "undefined") return;
		const rect = el.getBoundingClientRect();
		setPopoverPos(computePopoverPosition(rect, window.innerWidth, window.innerHeight));
	}, []);
	useIsomorphicLayoutEffect(() => {
		if (!open || typeof window === "undefined") return;
		updatePopoverPosition();
	}, [open, updatePopoverPosition]);
	react.default.useEffect(() => {
		if (!open || typeof document === "undefined" || typeof window === "undefined") return;
		const onPointerDown = (event) => {
			const target = event.target;
			if (pillRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
			setOpenSafe(false);
		};
		const onKeyDown = (event) => {
			if (event.key === "Escape") {
				setOpenSafe(false);
				pillRef.current?.focus();
			}
		};
		const onReposition = () => updatePopoverPosition();
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		window.addEventListener("resize", onReposition);
		window.addEventListener("scroll", onReposition, true);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
			window.removeEventListener("resize", onReposition);
			window.removeEventListener("scroll", onReposition, true);
		};
	}, [
		open,
		updatePopoverPosition,
		setOpenSafe
	]);
	const bars = miniBars?.slice(0, 5) ?? [];
	const barHeight = bars.length <= 1 ? 6 : bars.length === 2 ? 5 : bars.length === 3 ? 4 : 3;
	const hasPopover = Boolean(children || popoverTitle || onRefresh);
	const pillTone = tone === "warn" || tone === "error" ? tone : void 0;
	const posStyle = popoverPos ? {
		left: `${popoverPos.left}px`,
		...popoverPos.bottom !== void 0 ? { bottom: `${popoverPos.bottom}px` } : {},
		...popoverPos.top !== void 0 ? { top: `${popoverPos.top}px` } : {},
		maxHeight: `${popoverPos.maxHeight}px`
	} : {
		left: "16px",
		bottom: "72px"
	};
	const popover = open && hasPopover ? renderInBodyPortal(react.default.createElement("div", {
		ref: popoverRef,
		className: "dpui-popover",
		"data-dpui": "v1",
		"data-placement": popoverPos?.placement ?? "above",
		role: "dialog",
		"aria-label": popoverAriaLabel ?? (typeof popoverTitle === "string" ? popoverTitle : ariaLabel),
		style: posStyle
	}, react.default.createElement("div", { className: "dpui-row-between" }, react.default.createElement("strong", null, popoverTitle ?? label), react.default.createElement("div", { className: "dpui-row" }, onRefresh ? react.default.createElement(Button, {
		size: "sm",
		disabled: refreshing,
		onClick: onRefresh
	}, refreshing ? refreshingLabel : refreshLabel) : null, react.default.createElement(Button, {
		size: "sm",
		onClick: () => setOpenSafe(false)
	}, closeLabel))), children)) : null;
	return react.default.createElement(react.default.Fragment, null, react.default.createElement("button", {
		ref: pillRef,
		type: "button",
		className: className ? `dpui-pill ${className}` : "dpui-pill",
		"data-tone": pillTone,
		"data-stale": stale ? "true" : void 0,
		"data-interactive": hasPopover ? void 0 : "false",
		"aria-label": ariaLabel,
		"aria-haspopup": hasPopover ? "dialog" : void 0,
		"aria-expanded": hasPopover ? open : void 0,
		title: title ?? ariaLabel,
		onClick: () => {
			if (!hasPopover) return;
			if (!openRef.current) updatePopoverPosition();
			setOpenSafe((prev) => !prev);
		}
	}, dot ? react.default.createElement(StatusDot, { tone: tone === "default" ? "ok" : tone }) : null, react.default.createElement("span", { className: "dpui-pill-label" }, label), react.default.createElement("span", { className: "dpui-pill-value" }, value), bars.length > 0 ? react.default.createElement("span", {
		"aria-hidden": true,
		className: "dpui-pill-bars",
		"data-sparse": bars.length <= 2 ? "true" : void 0
	}, bars.map((bar, idx) => react.default.createElement(QuotaProgressBar, {
		key: `${bar.label}-${idx}`,
		pct: bar.pct,
		disabled: bar.disabled,
		tone: bar.tone,
		mini: true,
		height: barHeight,
		label: bar.label
	}))) : null), popover);
}
//#endregion
//#region node_modules/dsh-provider-ui/dist/slots.js
const SETTINGS_SECTION_SLOT = "settings.section";
const COMPOSER_QUOTA_SLOT = "conversation.input.right";
/**
* Register a provider settings panel into DSH's canonical `settings.section` slot
* and ensure the shared stylesheet is mounted for the lifetime of `ctx`.
*/
function registerProviderSettings(ctx, options, component) {
	ctx.effect(() => mountProviderUiStyles(), `${options.id}: provider-ui styles`);
	ctx.effect(() => ctx.slots.inject(SETTINGS_SECTION_SLOT, () => ctx.slots.register({
		name: SETTINGS_SECTION_SLOT,
		id: options.id,
		...options.order !== void 0 ? { order: options.order } : {},
		label: options.label,
		...options.locale !== void 0 ? { locale: options.locale } : {},
		...options.inject !== void 0 ? { inject: options.inject } : {}
	}, component)), `${options.id}: settings section`);
}
/**
* Register a provider quota pill into DSH's canonical `conversation.input.right` slot.
*/
function registerComposerQuotaSlot(ctx, options, component) {
	if (options.createPortal) setCreatePortal(options.createPortal);
	else if (options.portalRequire) setPortalRequire(options.portalRequire);
	ctx.effect(() => mountProviderUiStyles(), `${options.id}: provider-ui styles`);
	ctx.effect(() => ctx.slots.inject(COMPOSER_QUOTA_SLOT, () => ctx.slots.register({
		name: COMPOSER_QUOTA_SLOT,
		id: options.id,
		...options.order !== void 0 ? { order: options.order } : {},
		...options.locale !== void 0 ? { locale: options.locale } : {},
		...options.inject !== void 0 ? { inject: options.inject } : {}
	}, component)), `${options.id}: composer quota pill`);
}
//#endregion
//#region src/shared/rpc-contract.ts
const PACKAGE_NAME = "dsh-bundle-antigravity-acp";
const REMOTE_SERVICE_NAME = "antigravity";
const PROVIDER_ID = "antigravity-acp";
/** 兼容精确 `llm-antigravity-acp` 与带前缀 `include:llm-antigravity-acp`。 */
function matchSettingsNamespace(namespaces) {
	if (!namespaces?.length) return void 0;
	return namespaces.find((item) => item?.ns === "llm-antigravity-acp") ?? namespaces.find((item) => typeof item?.ns === "string" && item.ns.endsWith(`:llm-antigravity-acp`));
}
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function strictCodec(typeSymbol, parse) {
	const schema = { parse };
	return {
		mode: "strict",
		typeSymbol,
		create: () => schema
	};
}
function parseReadQuotaRequest(value) {
	if (value === void 0 || value === null) return void 0;
	if (!isRecord(value)) throw new TypeError("Invalid ReadQuotaRequest");
	const { force, model, accountId } = value;
	if (force !== void 0 && typeof force !== "boolean") throw new TypeError("Invalid ReadQuotaRequest.force");
	if (model !== void 0 && (typeof model !== "string" || !model.trim())) throw new TypeError("Invalid ReadQuotaRequest.model");
	if (accountId !== void 0 && (typeof accountId !== "string" || !accountId.trim())) throw new TypeError("Invalid ReadQuotaRequest.accountId");
	return {
		...force === void 0 ? {} : { force },
		...model === void 0 ? {} : { model: model.trim() },
		...accountId === void 0 ? {} : { accountId: accountId.trim() }
	};
}
function parseQuotaSnapshot(value) {
	if (!isRecord(value)) throw new TypeError("Invalid QuotaSnapshot");
	if (value.status !== "ok" && value.status !== "error") throw new TypeError("Invalid QuotaSnapshot.status");
	if (typeof value.updatedAt !== "string") throw new TypeError("Invalid QuotaSnapshot.updatedAt");
	if (!Array.isArray(value.groups)) throw new TypeError("Invalid QuotaSnapshot.groups");
	return value;
}
function parseListModelsRequest(value) {
	if (value === void 0 || value === null) return void 0;
	if (!isRecord(value)) throw new TypeError("Invalid ListModelsRequest");
	if (value.force !== void 0 && typeof value.force !== "boolean") throw new TypeError("Invalid ListModelsRequest.force");
	return value.force === void 0 ? {} : { force: value.force };
}
function parseModelsResult(value) {
	if (!isRecord(value)) throw new TypeError("Invalid ModelsResult");
	if (value.status !== "ok" && value.status !== "error") throw new TypeError("Invalid ModelsResult.status");
	if (!Array.isArray(value.models)) throw new TypeError("Invalid ModelsResult.models");
	return value;
}
function parseStartLoginRequest(value) {
	if (!isRecord(value)) throw new TypeError("Invalid StartLoginRequest");
	if (value.mode !== "add" && value.mode !== "relogin") throw new TypeError("Invalid StartLoginRequest.mode");
	const { id, alias } = value;
	if (id !== void 0 && (typeof id !== "string" || !id.trim())) throw new TypeError("Invalid StartLoginRequest.id");
	if (alias !== void 0 && typeof alias !== "string") throw new TypeError("Invalid StartLoginRequest.alias");
	if (value.mode === "relogin" && !id) throw new TypeError("StartLoginRequest.id is required for relogin");
	return {
		mode: value.mode,
		...id === void 0 ? {} : { id: id.trim() },
		...alias === void 0 ? {} : { alias: alias.slice(0, 80) }
	};
}
function parseImportRefreshTokenRequest(value) {
	if (!isRecord(value)) throw new TypeError("Invalid ImportRefreshTokenRequest");
	const mode = value.mode === void 0 ? "add" : value.mode;
	if (mode !== "add" && mode !== "relogin") throw new TypeError("Invalid ImportRefreshTokenRequest.mode");
	const { id, alias, refreshToken } = value;
	if (id !== void 0 && (typeof id !== "string" || !id.trim())) throw new TypeError("Invalid ImportRefreshTokenRequest.id");
	if (alias !== void 0 && typeof alias !== "string") throw new TypeError("Invalid ImportRefreshTokenRequest.alias");
	if (mode === "relogin" && !id) throw new TypeError("ImportRefreshTokenRequest.id is required for relogin");
	if (typeof refreshToken !== "string" || !refreshToken.trim()) throw new TypeError("Invalid ImportRefreshTokenRequest.refreshToken");
	return {
		mode,
		...id === void 0 ? {} : { id: id.trim() },
		...alias === void 0 ? {} : { alias: alias.slice(0, 80) },
		refreshToken: refreshToken.slice(0, 8192)
	};
}
function parseSubmitCallbackRequest(value) {
	if (!isRecord(value) || typeof value.callbackUrl !== "string") throw new TypeError("Invalid SubmitCallbackRequest");
	return { callbackUrl: value.callbackUrl.slice(0, 4096) };
}
function parseAccountIdRequest(value) {
	if (!isRecord(value) || typeof value.id !== "string" || !value.id.trim()) throw new TypeError("Invalid AccountIdRequest");
	return { id: value.id.trim() };
}
function parseAccountsResult(value) {
	if (!isRecord(value)) throw new TypeError("Invalid AccountsResult");
	if (!Array.isArray(value.accounts)) throw new TypeError("Invalid AccountsResult.accounts");
	if (typeof value.activeAccountId !== "string") throw new TypeError("Invalid AccountsResult.activeAccountId");
	if (!isRecord(value.auth) || typeof value.auth.phase !== "string") throw new TypeError("Invalid AccountsResult.auth");
	if (typeof value.cliInstalled !== "boolean") throw new TypeError("Invalid AccountsResult.cliInstalled");
	return value;
}
function parseInstallCliResult(value) {
	if (!isRecord(value) || typeof value.installed !== "boolean" || typeof value.message !== "string") throw new TypeError("Invalid InstallCliResult");
	return value;
}
function parseMaintainStorageRequest(value) {
	if (!isRecord(value) || value.action !== "compact" && value.action !== "clean-old") throw new TypeError("Invalid MaintainStorageRequest");
	return { action: value.action };
}
function parseStorageStatsResult(value) {
	if (!isRecord(value)) throw new TypeError("Invalid StorageStatsResult");
	if (value.status !== "ok" && value.status !== "error") throw new TypeError("Invalid StorageStatsResult.status");
	if (typeof value.count !== "number" || !Number.isFinite(value.count)) throw new TypeError("Invalid StorageStatsResult.count");
	if (typeof value.totalSize !== "string") throw new TypeError("Invalid StorageStatsResult.totalSize");
	return value;
}
const accountsResultCodec = strictCodec(`${PACKAGE_NAME}#AccountsResult`, parseAccountsResult);
/**
* 构造直接 RPC 描述符。
*
* 注意：DSH `dsh-api-gateway` 客户端严格按 `values.length === descriptor.parameters.length`
* 校验入参个数（`acceptsUndefined: true` 只允许显式传 `undefined`，不放行少传参数）。
* 因此无参方法（`listAccounts` / `cancelAccountLogin` / `installCli`）必须声明 `parameters: []`。
*/
function directMethod(method, reqCodec, resCodec, acceptsUndefined = false) {
	return {
		id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/${method}`,
		service: REMOTE_SERVICE_NAME,
		namespace: REMOTE_SERVICE_NAME,
		method,
		invocation: { kind: "direct" },
		parameters: reqCodec ? [{
			name: "request",
			wire: "request",
			source: "json",
			...acceptsUndefined ? { acceptsUndefined: true } : {},
			codec: reqCodec
		}] : [],
		result: resCodec
	};
}
const ANTIGRAVITY_REMOTE_INVOCATIONS = [
	directMethod("readQuota", strictCodec(`${PACKAGE_NAME}#ReadQuotaRequest`, parseReadQuotaRequest), strictCodec(`${PACKAGE_NAME}#QuotaSnapshot`, parseQuotaSnapshot), true),
	directMethod("listModels", strictCodec(`${PACKAGE_NAME}#ListModelsRequest`, parseListModelsRequest), strictCodec(`${PACKAGE_NAME}#ModelsResult`, parseModelsResult), true),
	directMethod("listAccounts", void 0, accountsResultCodec),
	directMethod("startAccountLogin", strictCodec(`${PACKAGE_NAME}#StartLoginRequest`, parseStartLoginRequest), accountsResultCodec),
	directMethod("importAccountRefreshToken", strictCodec(`${PACKAGE_NAME}#ImportRefreshTokenRequest`, parseImportRefreshTokenRequest), accountsResultCodec),
	directMethod("submitAccountCallback", strictCodec(`${PACKAGE_NAME}#SubmitCallbackRequest`, parseSubmitCallbackRequest), accountsResultCodec),
	directMethod("cancelAccountLogin", void 0, accountsResultCodec),
	directMethod("activateAccount", strictCodec(`${PACKAGE_NAME}#AccountIdRequest`, parseAccountIdRequest), accountsResultCodec),
	directMethod("removeAccount", strictCodec(`${PACKAGE_NAME}#AccountIdRequest`, parseAccountIdRequest), accountsResultCodec),
	directMethod("installCli", void 0, strictCodec(`${PACKAGE_NAME}#InstallCliResult`, parseInstallCliResult)),
	directMethod("getStorageStats", void 0, strictCodec(`${PACKAGE_NAME}#StorageStatsResult`, parseStorageStatsResult)),
	directMethod("maintainStorage", strictCodec(`${PACKAGE_NAME}#MaintainStorageRequest`, parseMaintainStorageRequest), strictCodec(`${PACKAGE_NAME}#StorageStatsResult`, parseStorageStatsResult))
];
//#endregion
//#region src/client/i18n.ts
/**
* Web Client 国际化支持：接入宿主 `ctx.get('locale')` 服务并内置完整中英文词典。
* 宿主未提供 locale 服务（如独立单元测试）时默认回退中文词典。
*/
const CLIENT_LOCALE_NS = "dsh-bundle-antigravity-acp";
const CLIENT_LOCALE_ZH = {
	"settings.tablist": "Antigravity 设置分页",
	"settings.tab.account": "账号",
	"settings.tab.models": "模型",
	"settings.tab.advanced": "连接与高级",
	"settings.noDescribe": "宿主未提供 settings.describe，无法编辑插件设置",
	"settings.saving": "保存中…",
	"settings.saved": "已保存；进行中的会话不受影响。",
	"settings.saveAdvanced": "保存高级配置",
	"settings.discard": "放弃修改",
	"settings.readonly": "当前配置只读或未找到插件配置条目，无法在线保存。",
	"accounts.newAliasPlaceholder": "新账号备注名（可选）",
	"accounts.addLogin": "新增账号登录",
	"accounts.importRt": "导入 RT",
	"accounts.importRtTitle": "通过 Refresh Token 导入账号",
	"accounts.importRtHint": "仅限迁移本人已登录的 Antigravity 账号，禁止跨人共享或池化。粘贴纯 refresh_token 或包含 refresh_token 的 JSON，将交由官方 agy CLI 刷新校验并获取邮箱。",
	"accounts.importRtPlaceholder": "粘贴 refresh_token 或完整 JSON…",
	"accounts.importRtSubmit": "确认导入",
	"accounts.importRtCancel": "取消",
	"accounts.installCli": "安装官方 CLI",
	"accounts.installingCli": "安装中…",
	"accounts.installingCliNotice": "正在下载并校验官方 agy CLI…",
	"accounts.retry": "重试",
	"accounts.authInProgress": "进行中的授权流程",
	"accounts.waitingAuth": "等待完成 Google 授权…",
	"accounts.cancelLogin": "取消登录",
	"accounts.copyAuthUrl": "复制授权链接",
	"accounts.copied": "已复制",
	"accounts.copyFailed": "复制失败，请手动选中",
	"accounts.openAuthPage": "打开 Google 授权页面",
	"accounts.callbackPlaceholder": "粘贴浏览器跳转后的回调地址（https://antigravity.google/oauth-callback?...）或授权码",
	"accounts.submitCallback": "提交回调",
	"accounts.activeTag": "当前使用",
	"accounts.readyTag": "已登录",
	"accounts.notReadyTag": "未登录",
	"accounts.useAccount": "使用此账号",
	"accounts.relogin": "重新登录",
	"accounts.delete": "删除",
	"accounts.confirmDelete": "确认删除",
	"accounts.loginSuccess": "登录成功",
	"accounts.loginFailed": "登录失败",
	"accounts.planPrefix": "套餐：",
	"accounts.planQuota": "套餐额度",
	"accounts.refreshQuota": "刷新额度",
	"accounts.refreshing": "刷新中…",
	"accounts.notReadyQuotaHint": "未登录，完成登录后将自动读取额度",
	"models.hint": "点击开关即时生效，立即同步至 DSH 模型选择器（无需手动保存）",
	"models.refresh": "刷新模型目录",
	"models.refreshing": "刷新目录中…",
	"models.selectAll": "全部显示",
	"models.selectNone": "全部隐藏",
	"models.empty": "模型目录为空；请点击「刷新模型目录」或先发起一次对话。",
	"models.otherFamily": "其它",
	"models.notInCatalog": "不在当前目录",
	"models.allHiddenWarn": "全部隐藏后，Antigravity 将从模型选择器中消失。",
	"advanced.hint": "以下配置支持热更新，保存后立即生效（无需重启 DSH）。",
	"advanced.proxyUrl.label": "出网代理地址",
	"advanced.proxyUrl.placeholder": "http://127.0.0.1:7890（留空继承宿主代理）",
	"advanced.proxyUrl.desc": "支持 HTTP/HTTPS/SOCKS5；始终自动绕过 localhost / 127.0.0.1 / ::1。",
	"advanced.agyCliPath.label": "官方 agy CLI 路径",
	"advanced.agyCliPath.placeholder": "留空依次查 AGY_CLI_BIN、PATH 和默认安装目录",
	"advanced.resumeSessions.label": "跨进程恢复会话（resumeSessions）",
	"advanced.resumeSessions.desc": "重启或空闲回收后通过 session/resume 接回原 ACP 会话。",
	"advanced.idleRecycleMs.label": "空闲回收时长（毫秒）",
	"advanced.idleRecycleMs.desc": "默认 900000（15 分钟），范围 0–3600000；0 表示不自动回收。",
	"advanced.cancelGraceMs.label": "取消宽限等待（毫秒）",
	"advanced.cancelGraceMs.desc": "默认 30000，范围 0–60000；0 表示取消后立即回收。",
	"advanced.invalidRange": "请输入合法范围内的整数值。",
	"advanced.storage.title": "CLI 会话磁盘存储",
	"advanced.storage.desc": "查看当前账号在 agy conversations 中的磁盘占用；一次性辅助请求已自动清理，可按需压缩闲置会话或清理 30 天前旧会话。",
	"advanced.storage.loading": "正在读取会话存储统计…",
	"advanced.storage.summary": "已保存 {count} 个会话，占用 {size}",
	"advanced.storage.summaryWithBackups": "已保存 {count} 个会话，占用 {size}（含压缩备份 {backups}）",
	"advanced.storage.refresh": "刷新统计",
	"advanced.storage.compact": "压缩冗余会话",
	"advanced.storage.compacting": "压缩中…",
	"advanced.storage.cleanOld": "清理 30 天前旧会话",
	"advanced.storage.confirmCleanOld": "确认清理（保留最近 50 条）",
	"advanced.storage.cleaning": "清理中…",
	"quota.window5h": "5 小时",
	"quota.windowWeekly": "每周",
	"quota.windowDefault": "额度",
	"quota.resetSoon": "即将重置",
	"quota.resetMin": "{m} 分钟后重置",
	"quota.resetHourMin": "{h} 小时 {m} 分后重置",
	"quota.resetHour": "{h} 小时后重置",
	"quota.resetDayHour": "{d} 天 {h} 小时后重置",
	"quota.loading": "正在读取…",
	"quota.loadingQuota": "正在读取额度…",
	"quota.queryFailed": "查询失败",
	"quota.notProvided": "未提供",
	"quota.noData": "未提供额度数据",
	"quota.disabled": "已停用",
	"quota.disabledWindow": "此窗口不可用",
	"quota.unknown": "未知",
	"quota.readFailed": "读取失败",
	"quota.reading": "读取中",
	"quota.otherGroup": "其他额度",
	"quota.popoverTitle": "Antigravity 额度详情",
	"quota.refresh": "刷新",
	"quota.close": "关闭",
	"quota.remainingSuffix": "剩余额度",
	"quota.noBuckets": "暂无窗口数据",
	"quota.fallbackHint": "共享额度组",
	"quota.openVerification": "前往 Google 完成账号验证"
};
const CLIENT_LOCALE_EN = {
	"settings.tablist": "Antigravity settings tabs",
	"settings.tab.account": "Accounts",
	"settings.tab.models": "Models",
	"settings.tab.advanced": "Connection & advanced",
	"settings.noDescribe": "Host did not expose settings.describe; unable to edit plugin settings.",
	"settings.saving": "Saving…",
	"settings.saved": "Saved; active conversations are not affected.",
	"settings.saveAdvanced": "Save advanced settings",
	"settings.discard": "Discard changes",
	"settings.readonly": "Settings are read-only or the plugin config entry was not found.",
	"accounts.newAliasPlaceholder": "Account label (optional)",
	"accounts.addLogin": "Add account",
	"accounts.importRt": "Import RT",
	"accounts.importRtTitle": "Import account via Refresh Token",
	"accounts.importRtHint": "For migrating your own Antigravity account only — do not share or pool credentials across users. Paste a raw refresh_token or JSON containing refresh_token; official agy CLI will refresh and verify it.",
	"accounts.importRtPlaceholder": "Paste refresh_token or JSON…",
	"accounts.importRtSubmit": "Import",
	"accounts.importRtCancel": "Cancel",
	"accounts.installCli": "Install agy CLI",
	"accounts.installingCli": "Installing…",
	"accounts.installingCliNotice": "Downloading and verifying official agy CLI…",
	"accounts.retry": "Retry",
	"accounts.authInProgress": "Active sign-in flow",
	"accounts.waitingAuth": "Waiting for Google authorization…",
	"accounts.cancelLogin": "Cancel sign-in",
	"accounts.copyAuthUrl": "Copy auth URL",
	"accounts.copied": "Copied",
	"accounts.copyFailed": "Copy failed; select manually",
	"accounts.openAuthPage": "Open Google authorization page",
	"accounts.callbackPlaceholder": "Paste the callback URL (https://antigravity.google/oauth-callback?...) or authorization code",
	"accounts.submitCallback": "Submit callback",
	"accounts.activeTag": "Active",
	"accounts.readyTag": "Signed in",
	"accounts.notReadyTag": "Not signed in",
	"accounts.useAccount": "Use account",
	"accounts.relogin": "Sign in again",
	"accounts.delete": "Delete",
	"accounts.confirmDelete": "Confirm delete",
	"accounts.loginSuccess": "Sign-in complete",
	"accounts.loginFailed": "Sign-in failed",
	"accounts.planPrefix": "Plan: ",
	"accounts.planQuota": "Plan quota",
	"accounts.refreshQuota": "Refresh quota",
	"accounts.refreshing": "Refreshing…",
	"accounts.notReadyQuotaHint": "Not signed in yet; quota will load after sign-in.",
	"models.hint": "Toggle models to update the DSH model selector immediately (no save needed)",
	"models.refresh": "Refresh catalog",
	"models.refreshing": "Refreshing…",
	"models.selectAll": "Show all",
	"models.selectNone": "Hide all",
	"models.empty": "Model catalog is empty; click \"Refresh catalog\" or start a conversation first.",
	"models.otherFamily": "Other",
	"models.notInCatalog": "Not in current catalog",
	"models.allHiddenWarn": "Hiding all models removes Antigravity from the model selector.",
	"advanced.hint": "These settings hot-reload immediately on save without restarting DSH.",
	"advanced.proxyUrl.label": "Outbound proxy URL",
	"advanced.proxyUrl.placeholder": "http://127.0.0.1:7890 (empty inherits host proxy)",
	"advanced.proxyUrl.desc": "Supports HTTP/HTTPS/SOCKS5; localhost / 127.0.0.1 / ::1 are always bypassed.",
	"advanced.agyCliPath.label": "Official agy CLI path",
	"advanced.agyCliPath.placeholder": "Empty checks AGY_CLI_BIN, PATH, and default install directories",
	"advanced.resumeSessions.label": "Resume sessions across restarts (resumeSessions)",
	"advanced.resumeSessions.desc": "Reconnects prior ACP sessions via session/resume after restart or idle recycle.",
	"advanced.idleRecycleMs.label": "Idle recycle timeout (ms)",
	"advanced.idleRecycleMs.desc": "Default 900000 (15 min), range 0–3600000; 0 disables auto-recycle.",
	"advanced.cancelGraceMs.label": "Cancel grace period (ms)",
	"advanced.cancelGraceMs.desc": "Default 30000, range 0–60000; 0 recycles immediately on cancel.",
	"advanced.invalidRange": "Enter an integer within the allowed range.",
	"advanced.storage.title": "CLI conversation storage",
	"advanced.storage.desc": "Inspect disk usage under agy conversations for the active account. One-shot auxiliary sessions are cleaned automatically; compact idle history or prune sessions older than 30 days on demand.",
	"advanced.storage.loading": "Loading conversation storage stats…",
	"advanced.storage.summary": "{count} saved conversations ({size})",
	"advanced.storage.summaryWithBackups": "{count} saved conversations ({size}, backups {backups})",
	"advanced.storage.refresh": "Refresh stats",
	"advanced.storage.compact": "Compact idle sessions",
	"advanced.storage.compacting": "Compacting…",
	"advanced.storage.cleanOld": "Clean >30d sessions",
	"advanced.storage.confirmCleanOld": "Confirm clean (keep latest 50)",
	"advanced.storage.cleaning": "Cleaning…",
	"quota.window5h": "5h",
	"quota.windowWeekly": "Weekly",
	"quota.windowDefault": "Quota",
	"quota.resetSoon": "Resets soon",
	"quota.resetMin": "Resets in {m}m",
	"quota.resetHourMin": "Resets in {h}h {m}m",
	"quota.resetHour": "Resets in {h}h",
	"quota.resetDayHour": "Resets in {d}d {h}h",
	"quota.loading": "Loading…",
	"quota.loadingQuota": "Loading quota…",
	"quota.queryFailed": "Query failed",
	"quota.notProvided": "Unavailable",
	"quota.noData": "No quota data provided",
	"quota.disabled": "Disabled",
	"quota.disabledWindow": "Window unavailable",
	"quota.unknown": "Unknown",
	"quota.readFailed": "Failed",
	"quota.reading": "Loading",
	"quota.otherGroup": "Other quota",
	"quota.popoverTitle": "Antigravity quota",
	"quota.refresh": "Refresh",
	"quota.close": "Close",
	"quota.remainingSuffix": " remaining",
	"quota.noBuckets": "No quota windows",
	"quota.fallbackHint": "Shared quota group",
	"quota.openVerification": "Verify account with Google"
};
function formatTemplate(template, params) {
	if (!params) return template;
	return template.replace(/\{(\w+)\}/g, (_match, name) => params[name] === void 0 ? `{${name}}` : String(params[name]));
}
function createStaticTranslator(lang = "zh") {
	const dict = lang === "en" ? CLIENT_LOCALE_EN : CLIENT_LOCALE_ZH;
	return (key, params) => formatTemplate(dict[key] ?? CLIENT_LOCALE_ZH[key] ?? key, params);
}
function registerClientLocales(locale) {
	if (!locale) return () => void 0;
	const disposers = [];
	for (const [lang, dict] of [["zh", CLIENT_LOCALE_ZH], ["en", CLIENT_LOCALE_EN]]) try {
		disposers.push(locale.register(CLIENT_LOCALE_NS, lang, dict));
	} catch {}
	return () => {
		for (const dispose of disposers) dispose();
	};
}
function resolveLangFromService(locale) {
	const active = locale?.getSnapshot().active;
	if (!active) return "zh";
	return active.toLowerCase().startsWith("en") ? "en" : "zh";
}
function useClientTranslator(locale) {
	const subscribe = react.default.useCallback((onStoreChange) => locale ? locale.subscribe(onStoreChange) : () => void 0, [locale]);
	const getSnapshot = react.default.useCallback(() => {
		if (!locale) return "zh:0";
		const snap = locale.getSnapshot();
		return `${snap.active}:${snap.revision}`;
	}, [locale]);
	react.default.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
	return react.default.useMemo(() => {
		const fallback = createStaticTranslator(resolveLangFromService(locale));
		const bound = locale?.bind(CLIENT_LOCALE_NS);
		return (key, params) => {
			if (bound) {
				const translated = bound(key, params);
				if (translated && translated !== key) return formatTemplate(translated, params);
			}
			return fallback(key, params);
		};
	}, [locale, getSnapshot()]);
}
//#endregion
//#region src/shared/model-groups.ts
const TIER_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
/** 拆词时忽略的泛化修饰词（避免 `pro` / `preview` 等词误匹配无关额度组）。 */
const GENERIC_MODEL_TOKENS = /* @__PURE__ */ new Set([
	"pro",
	"preview",
	"latest",
	"exp",
	"experimental",
	"beta",
	"alpha",
	"chat",
	"thinking",
	"model",
	"models",
	"oss"
]);
const DISPLAY_GROUP_PRIORITY = [
	"gemini",
	"claude",
	"gpt"
];
const CANONICAL_DISPLAY_NAMES = {
	gemini: "Gemini",
	claude: "Claude",
	gpt: "GPT"
};
/** 去掉模型 ID 末尾的思考档位后缀（如 `-xhigh`）。 */
function stripModelTierSuffix(modelId) {
	return modelId.trim().replace(TIER_SUFFIX_RE, "");
}
/**
* 为设置页模型列表推导展示分组（与额度池解耦，按主前缀动态归类）。
*/
function modelDisplayGroup(id, fallbackName = "其它") {
	const trimmed = id?.trim();
	if (!trimmed) return {
		key: "other",
		name: fallbackName
	};
	const lower = trimmed.toLowerCase();
	if (/gemini/i.test(lower)) return {
		key: "gemini",
		name: "Gemini"
	};
	if (/claude/i.test(lower)) return {
		key: "claude",
		name: "Claude"
	};
	if (/(?:^|[^a-z0-9])gpt(?:[^a-z0-9]|$)/i.test(lower)) return {
		key: "gpt",
		name: "GPT"
	};
	const firstToken = lower.split(/[^a-z0-9]+/).find((token) => /[a-z]/.test(token));
	if (!firstToken) return {
		key: "other",
		name: fallbackName
	};
	const canonical = CANONICAL_DISPLAY_NAMES[firstToken];
	if (canonical) return {
		key: firstToken,
		name: canonical
	};
	return {
		key: firstToken,
		name: firstToken.charAt(0).toUpperCase() + firstToken.slice(1)
	};
}
/** 设置页模型分组排序权重（常见厂商靠前，未知动态分组按字典序，other 垫底）。 */
function compareModelDisplayGroups(a, b) {
	if (a.key === b.key) return 0;
	if (a.key === "other") return 1;
	if (b.key === "other") return -1;
	const ai = DISPLAY_GROUP_PRIORITY.indexOf(a.key);
	const bi = DISPLAY_GROUP_PRIORITY.indexOf(b.key);
	if (ai !== -1 && bi !== -1) return ai - bi;
	if (ai !== -1) return -1;
	if (bi !== -1) return 1;
	return a.name.localeCompare(b.name);
}
/** 规范化隐藏模型列表：去空白、去重、字典序排序，确保脏值比较与序列化稳定。 */
function canonicalHiddenModels(input) {
	if (!Array.isArray(input)) return [];
	const unique = /* @__PURE__ */ new Set();
	for (const item of input) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (trimmed) unique.add(trimmed);
	}
	return [...unique].sort();
}
function sameHiddenModels(a, b) {
	const left = canonicalHiddenModels(a);
	const right = canonicalHiddenModels(b);
	if (left.length !== right.length) return false;
	return left.every((value, index) => value === right[index]);
}
/**
* 以上游返回的 `groups` 为准构建额度分组视图（按 id/名称合并同类项，保留空 buckets 组便于排障）。
*/
function groupedQuotas$1(data, fallbackOtherName = "其他额度") {
	const entries = /* @__PURE__ */ new Map();
	for (const group of data?.groups ?? []) {
		const id = group.id?.trim() || void 0;
		const name = group.name?.trim() || fallbackOtherName;
		const key = (id ?? name).toLowerCase();
		const buckets = Array.isArray(group.buckets) ? group.buckets : [];
		const models = Array.isArray(group.models) ? group.models.map((m) => m.trim()).filter(Boolean) : [];
		const existing = entries.get(key);
		if (existing) {
			existing.buckets.push(...buckets);
			if (!existing.description && group.description?.trim()) existing.description = group.description.trim();
			if (models.length > 0) {
				const seen = new Set(existing.models);
				for (const m of models) if (!seen.has(m)) {
					seen.add(m);
					existing.models.push(m);
				}
			}
		} else entries.set(key, {
			key,
			...id ? { id } : {},
			name,
			...group.description?.trim() ? { description: group.description.trim() } : {},
			models: [...new Set(models)],
			buckets: [...buckets]
		});
	}
	return [...entries.values()];
}
function extractModelTokens(modelId) {
	const tokens = stripModelTierSuffix(modelId).toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 2 && /[a-z]/.test(token) && !GENERIC_MODEL_TOKENS.has(token));
	if (tokens.length === 0) return { specifics: [] };
	const [primary, ...rest] = tokens;
	return {
		primary,
		specifics: [...new Set(rest)]
	};
}
function groupHaystack(group) {
	return [
		group.id,
		group.name,
		group.description
	].filter(Boolean).join(" ").toLowerCase();
}
function escapeRegExp(input) {
	return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function hasWholeToken(haystack, token) {
	return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:[^a-z0-9]|$)`, "i").test(haystack);
}
function pickBestCandidate(candidates) {
	if (candidates.length === 0) return void 0;
	return [...candidates].sort((a, b) => {
		const aHasBuckets = a.group.buckets.length > 0 ? 1 : 0;
		const bHasBuckets = b.group.buckets.length > 0 ? 1 : 0;
		if (aHasBuckets !== bHasBuckets) return bHasBuckets - aHasBuckets;
		return b.score - a.score;
	})[0]?.group;
}
/**
* 为给定模型匹配最相关的上游额度组，并返回命中层级（`exact` / `specific` / `family-fallback`）。
*/
function resolveQuotaGroupForModel(groups, model) {
	if (!model?.trim() || groups.length === 0) return void 0;
	const normModel = model.trim().toLowerCase();
	const baseModel = stripModelTierSuffix(normModel);
	const exactHit = pickBestCandidate(groups.filter((group) => group.models.some((declared) => {
		const normDeclared = declared.trim().toLowerCase();
		return normDeclared === normModel || normDeclared === baseModel;
	})).map((group) => ({
		group,
		score: 1
	})));
	if (exactHit) return {
		group: exactHit,
		matchKind: "exact"
	};
	const { primary, specifics } = extractModelTokens(model);
	if (specifics.length > 0) {
		const specificCandidates = [];
		for (const group of groups) {
			const haystack = groupHaystack(group);
			let hits = 0;
			for (const token of specifics) if (hasWholeToken(haystack, token)) hits += 1;
			if (hits > 0) specificCandidates.push({
				group,
				score: hits
			});
		}
		const specificHit = pickBestCandidate(specificCandidates);
		if (specificHit) return {
			group: specificHit,
			matchKind: "specific"
		};
	}
	if (primary) {
		const familyCandidates = [];
		for (const group of groups) if (hasWholeToken(groupHaystack(group), primary)) familyCandidates.push({
			group,
			score: 1
		});
		const familyHit = pickBestCandidate(familyCandidates);
		if (familyHit) return {
			group: familyHit,
			matchKind: "family-fallback"
		};
	}
}
//#endregion
//#region src/client/quota-view.tsx
/**
* 额度展示与输入框旁额度药丸（基于 dsh-provider-ui 统一组件）。
*
* - 保留未知额度组（不静默丢弃），支持前端切模型零重复请求；
* - 额度药丸支持点击弹出 fixed popover（经 portal 挂载到 `document.body`）查看全部额度组与手动刷新。
*/
const POLL_INTERVAL_MS = 3e5;
const DEFAULT_T$1 = createStaticTranslator("zh");
const SAFE_VERIFICATION_PREFIX = "https://accounts.google.com/v3/signin/continue?";
function bucketPercentage(bucket) {
	if (typeof bucket.remainingPct === "number" && Number.isFinite(bucket.remainingPct)) return Math.max(0, Math.min(100, bucket.remainingPct));
	if (typeof bucket.remainingFraction === "number" && Number.isFinite(bucket.remainingFraction)) return Math.max(0, Math.min(100, bucket.remainingFraction * 100));
}
function windowLabel(bucket, t = DEFAULT_T$1) {
	const win = bucket.window?.toLowerCase();
	if (win === "5h" || /five\s*hour|5\s*h/i.test(bucket.name)) return t("quota.window5h");
	if (win === "weekly" || win === "7d" || /week/i.test(bucket.name)) return t("quota.windowWeekly");
	return bucket.name || t("quota.windowDefault");
}
function resetCountdown(resetTime, t) {
	if (!resetTime) return "";
	const target = Date.parse(resetTime);
	if (!Number.isFinite(target)) return resetTime;
	const diffMs = target - Date.now();
	if (diffMs <= 0) return t("quota.resetSoon");
	const minutes = Math.ceil(diffMs / 6e4);
	if (minutes < 60) return t("quota.resetMin", { m: minutes });
	const hours = Math.floor(minutes / 60);
	const remMin = minutes % 60;
	if (hours < 24) return remMin > 0 ? t("quota.resetHourMin", {
		h: hours,
		m: remMin
	}) : t("quota.resetHour", { h: hours });
	return t("quota.resetDayHour", {
		d: Math.floor(hours / 24),
		h: hours % 24
	});
}
/**
* 将后端返回的额度组按预设家族聚合，同时保留未命中预设家族的原始组（绝不静默丢弃）。
*/
function groupedQuotas(data, t = DEFAULT_T$1) {
	return groupedQuotas$1(data, t("quota.otherGroup"));
}
/**
* SWR 合并额度更新：新快照成功时完整替换；刷新失败但已有上次成功数据时，保留原有额度分组与进度条，
* 仅附带错误提示，避免偶发抖动把界面清空成空白报错。
*/
function mergeQuotaUpdate(prev, next) {
	if (next.status === "ok") return next;
	if (prev && prev.status === "ok" && prev.groups.length > 0) return {
		...prev,
		...next.error ? { error: next.error } : {}
	};
	return next;
}
function QuotaDetails({ data, t = DEFAULT_T$1 }) {
	const groups = groupedQuotas(data, t);
	const verificationUrl = data?.error?.verificationUrl?.startsWith(SAFE_VERIFICATION_PREFIX) ? data.error.verificationUrl : void 0;
	return /* @__PURE__ */ react.default.createElement("div", { style: {
		display: "grid",
		gap: "10px"
	} }, data?.error?.message ? /* @__PURE__ */ react.default.createElement(Notice, { kind: "error" }, /* @__PURE__ */ react.default.createElement("div", { style: {
		display: "grid",
		gap: "6px"
	} }, /* @__PURE__ */ react.default.createElement("span", null, data.error.message), verificationUrl ? /* @__PURE__ */ react.default.createElement("a", {
		href: verificationUrl,
		target: "_blank",
		rel: "noopener noreferrer",
		style: {
			fontWeight: 600,
			textDecoration: "underline"
		}
	}, t("quota.openVerification")) : null)) : null, groups.length > 0 ? groups.map((group) => /* @__PURE__ */ react.default.createElement("section", {
		key: group.key,
		"aria-label": group.name,
		style: {
			display: "grid",
			gap: "6px"
		}
	}, /* @__PURE__ */ react.default.createElement("strong", { style: { fontSize: "12px" } }, group.name), group.buckets.length > 0 ? /* @__PURE__ */ react.default.createElement("div", { style: {
		display: "grid",
		gap: "6px"
	} }, group.buckets.map((bucket, idx) => {
		const pct = bucketPercentage(bucket);
		const value = bucket.disabled ? t("quota.disabled") : pct === void 0 ? t("quota.unknown") : `${Math.round(pct)}%`;
		return /* @__PURE__ */ react.default.createElement("div", {
			key: `${group.key}-${idx}`,
			style: {
				display: "grid",
				gap: "3px"
			}
		}, /* @__PURE__ */ react.default.createElement(KeyValueRow, {
			label: windowLabel(bucket, t),
			value
		}), /* @__PURE__ */ react.default.createElement(QuotaProgressBar, {
			pct,
			disabled: bucket.disabled,
			label: `${group.name} ${windowLabel(bucket, t)}${t("quota.remainingSuffix")}`
		}), bucket.resetTime || bucket.disabled ? /* @__PURE__ */ react.default.createElement("div", { className: "dpui-field-desc" }, bucket.disabled ? bucket.description ?? t("quota.disabledWindow") : resetCountdown(bucket.resetTime, t)) : null);
	})) : /* @__PURE__ */ react.default.createElement("span", { className: "dpui-field-desc" }, t("quota.noBuckets")))) : data?.status !== "error" ? /* @__PURE__ */ react.default.createElement("span", { className: "dpui-field-desc" }, data ? t("quota.noData") : t("quota.loadingQuota")) : null);
}
function AgYQuotaPill({ store, api, locale }) {
	const t = useClientTranslator(locale);
	const snapshot = react.default.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
	const isAcp = snapshot?.current?.provider === PROVIDER_ID;
	const model = snapshot?.current?.model;
	const [data, setData] = react.default.useState(() => api.getCachedCurrentQuota());
	const [refreshing, setRefreshing] = react.default.useState(false);
	const loadRef = react.default.useRef(void 0);
	react.default.useEffect(() => {
		if (!isAcp) return;
		let alive = true;
		let lastAttemptAt = 0;
		const cached = api.getCachedCurrentQuota();
		if (cached) setData(cached);
		const load = async (force) => {
			lastAttemptAt = Date.now();
			if (alive && force) setRefreshing(true);
			try {
				const value = await api.readCurrentQuota({ force });
				if (alive) setData((prev) => mergeQuotaUpdate(prev, value));
			} catch (error) {
				if (alive) {
					const failure = {
						status: "error",
						updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
						groups: [],
						error: {
							code: "request-failed",
							message: error instanceof Error ? error.message : String(error)
						}
					};
					setData((prev) => mergeQuotaUpdate(prev, failure));
				}
			} finally {
				if (alive && force) setRefreshing(false);
			}
		};
		const isPageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
		loadRef.current = load;
		load(false);
		const offQuota = api.subscribeCurrentQuota((next) => {
			if (alive) setData(next);
		});
		const offAccount = api.subscribeAccountChanged(() => {
			if (alive) setData(api.getCachedCurrentQuota());
			load(false);
		});
		const timer = setInterval(() => {
			if (!isPageHidden()) load(false);
		}, POLL_INTERVAL_MS);
		const onVisibilityChange = () => {
			if (!isPageHidden() && Date.now() - lastAttemptAt >= POLL_INTERVAL_MS) load(false);
		};
		if (typeof document !== "undefined" && typeof document.addEventListener === "function") document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			alive = false;
			loadRef.current = void 0;
			offQuota();
			offAccount();
			clearInterval(timer);
			if (typeof document !== "undefined" && typeof document.removeEventListener === "function") document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [api, isAcp]);
	if (!isAcp) return null;
	const groups = groupedQuotas(data, t);
	const activeModel = model ?? data?.requestedModel;
	const matched = resolveQuotaGroupForModel(groups, activeModel);
	const group = matched?.group;
	const buckets = group?.buckets ?? [];
	const usable = buckets.filter((b) => !b.disabled && bucketPercentage(b) !== void 0);
	const worst = usable.length > 0 ? Math.min(...usable.map((b) => bucketPercentage(b))) : void 0;
	const failed = data?.status === "error";
	const familyName = group?.name ?? (activeModel ? modelDisplayGroup(activeModel, t("quota.windowDefault")).name : t("quota.windowDefault"));
	const value = failed ? t("quota.readFailed") : !data ? t("quota.reading") : !group ? t("quota.unknown") : worst === void 0 ? buckets.some((b) => b.disabled) ? t("quota.disabled") : t("quota.unknown") : `${Math.round(worst)}%`;
	const tone = failed ? "error" : resolveQuotaTone(worst);
	const fallbackSuffix = matched?.matchKind === "family-fallback" ? ` (${t("quota.fallbackHint")})` : "";
	const label = failed ? `${familyName} ${t("quota.readFailed")}${data?.error?.message ? `：${data.error.message}` : ""}` : `${familyName}${fallbackSuffix} ${value}${buckets.length ? ` · ${buckets.map((b) => `${windowLabel(b, t)} ${b.disabled ? t("quota.disabled") : bucketPercentage(b) === void 0 ? t("quota.unknown") : `${Math.round(bucketPercentage(b))}%`}`).join(" · ")}` : ""}`;
	return /* @__PURE__ */ react.default.createElement(ComposerQuotaPill, {
		className: "antigravity-usage-pill",
		label: familyName,
		value,
		ariaLabel: label,
		title: label,
		tone,
		miniBars: buckets.map((bucket) => ({
			pct: bucketPercentage(bucket),
			disabled: bucket.disabled,
			label: `${familyName} ${windowLabel(bucket, t)}${t("quota.remainingSuffix")}`
		})),
		popoverTitle: data?.plan ? `${t("accounts.planPrefix")}${data.plan}` : t("quota.popoverTitle"),
		popoverAriaLabel: t("quota.popoverTitle"),
		onRefresh: () => {
			loadRef.current?.(true);
		},
		refreshing,
		refreshLabel: t("quota.refresh"),
		refreshingLabel: t("accounts.refreshing"),
		closeLabel: t("quota.close")
	}, /* @__PURE__ */ react.default.createElement(QuotaDetails, {
		data,
		t
	}));
}
//#endregion
//#region src/client/remote.ts
/**
* Web Client 侧 `remote.antigravity` 挂载与调用封装。
*
* 复用 `src/shared/rpc-contract.ts` 的唯一契约（不再手写第二份 codec），
* 通过短轮询等待已挂载的贡献型 remote 服务就绪（绝不把 `remote.antigravity` 写进 inject）。
*/
function unwrapEnvelope(result) {
	if (result && typeof result === "object" && "ok" in result) {
		const env = result;
		if (env.ok) return env.value;
		throw new Error(env.error?.message || "未知错误");
	}
	return result;
}
function withTimeout(promise, ms, message) {
	let timer;
	return Promise.race([Promise.resolve(promise), new Promise((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(message)), ms);
	})]).finally(() => {
		if (timer !== void 0) clearTimeout(timer);
	});
}
const REMOTE_KEY = `remote.${REMOTE_SERVICE_NAME}`;
const MOUNT_WAIT_MS = 2e4;
const CALL_TIMEOUT_MS = 45e3;
async function waitForRemoteFace(ctx) {
	const deadline = Date.now() + MOUNT_WAIT_MS;
	for (;;) {
		const face = ctx.get?.(REMOTE_KEY);
		if (face && typeof face.readQuota === "function") return face;
		if (Date.now() >= deadline) throw new Error(`宿主 ${REMOTE_KEY} 服务未就绪；请确认 Host 插件已启用且版本一致`);
		await new Promise((resolve) => setTimeout(resolve, 80));
	}
}
/** 挂载 `remote.antigravity` 客户端描述符（兼容 DSH 异步 `$mount` 与同步测试桩）。 */
async function mountAntigravityRemote(ctx) {
	if (typeof ctx.remote?.$mount !== "function") return () => void 0;
	const unmount = await ctx.remote.$mount({
		package: PACKAGE_NAME,
		descriptors: [...ANTIGRAVITY_REMOTE_INVOCATIONS]
	});
	return typeof unmount === "function" ? unmount : () => void 0;
}
function createAntigravityClientApi(ctx) {
	const quotaListeners = /* @__PURE__ */ new Set();
	const accountQuotaListeners = /* @__PURE__ */ new Map();
	const accountListeners = /* @__PURE__ */ new Set();
	let currentQuotaCache = null;
	const accountQuotaCache = /* @__PURE__ */ new Map();
	let activeAccountIdCache = null;
	const inflightCurrent = /* @__PURE__ */ new Map();
	const inflightAccount = /* @__PURE__ */ new Map();
	const emitCurrentQuota = (snapshot) => {
		currentQuotaCache = snapshot;
		for (const listener of quotaListeners) listener(snapshot);
	};
	const emitAccountQuota = (accountId, snapshot) => {
		accountQuotaCache.set(accountId, snapshot);
		const set = accountQuotaListeners.get(accountId);
		if (set) for (const listener of set) listener(snapshot);
	};
	const observeAccounts = (result) => {
		const prevActive = activeAccountIdCache;
		activeAccountIdCache = result.activeAccountId;
		if (prevActive !== null && result.activeAccountId !== prevActive) {
			inflightCurrent.clear();
			const cachedForNext = accountQuotaCache.get(result.activeAccountId);
			if (cachedForNext && cachedForNext.status === "ok") emitCurrentQuota(cachedForNext);
			else currentQuotaCache = null;
		}
		return result;
	};
	const call = async (invoke, timeoutMs = CALL_TIMEOUT_MS) => {
		const raw = invoke(await waitForRemoteFace(ctx));
		if (!raw) throw new Error("远程方法不可用");
		return unwrapEnvelope(await withTimeout(raw, timeoutMs, "请求 Host 超时，请稍后重试"));
	};
	return {
		async readCurrentQuota(req) {
			const inflightKey = `${req?.force === true ? "1" : "0"}:${req?.model ?? ""}`;
			const existing = inflightCurrent.get(inflightKey);
			if (existing) return existing;
			const activeAtStart = activeAccountIdCache;
			const task = (async () => {
				const snapshot = await call((face) => face.readQuota?.(req));
				if (snapshot.status === "ok" && (activeAtStart === null || activeAtStart === activeAccountIdCache)) {
					emitCurrentQuota(snapshot);
					if (activeAtStart) emitAccountQuota(activeAtStart, snapshot);
				}
				return snapshot;
			})().finally(() => {
				if (inflightCurrent.get(inflightKey) === task) inflightCurrent.delete(inflightKey);
			});
			inflightCurrent.set(inflightKey, task);
			return task;
		},
		async readAccountQuota(accountId, force = false) {
			const inflightKey = `${accountId}:${force ? "1" : "0"}`;
			const existing = inflightAccount.get(inflightKey);
			if (existing) return existing;
			const task = (async () => {
				const snapshot = await call((face) => face.readQuota?.({
					accountId,
					force
				}));
				if (snapshot.status === "ok") {
					emitAccountQuota(accountId, snapshot);
					if (activeAccountIdCache === accountId) emitCurrentQuota(snapshot);
				}
				return snapshot;
			})().finally(() => {
				if (inflightAccount.get(inflightKey) === task) inflightAccount.delete(inflightKey);
			});
			inflightAccount.set(inflightKey, task);
			return task;
		},
		getCachedCurrentQuota() {
			return currentQuotaCache;
		},
		getCachedAccountQuota(accountId) {
			const direct = accountQuotaCache.get(accountId);
			if (direct) return direct;
			if (activeAccountIdCache === accountId && currentQuotaCache) return currentQuotaCache;
			return null;
		},
		subscribeCurrentQuota(listener) {
			quotaListeners.add(listener);
			return () => {
				quotaListeners.delete(listener);
			};
		},
		subscribeAccountQuota(accountId, listener) {
			let set = accountQuotaListeners.get(accountId);
			if (!set) {
				set = /* @__PURE__ */ new Set();
				accountQuotaListeners.set(accountId, set);
			}
			set.add(listener);
			return () => {
				set?.delete(listener);
				if (set && set.size === 0) accountQuotaListeners.delete(accountId);
			};
		},
		notifyAccountChanged(options) {
			if (options?.invalidate) {
				currentQuotaCache = null;
				accountQuotaCache.clear();
				inflightCurrent.clear();
				inflightAccount.clear();
			}
			for (const listener of accountListeners) listener();
		},
		subscribeAccountChanged(listener) {
			accountListeners.add(listener);
			return () => {
				accountListeners.delete(listener);
			};
		},
		listModels: (force = false) => call((face) => face.listModels?.({ force })),
		listAccounts: () => call((face) => face.listAccounts?.()).then(observeAccounts),
		startAccountLogin: (req) => call((face) => face.startAccountLogin?.(req)).then(observeAccounts),
		importAccountRefreshToken: (req) => call((face) => face.importAccountRefreshToken?.(req)).then(observeAccounts),
		submitAccountCallback: (callbackUrl) => call((face) => face.submitAccountCallback?.({ callbackUrl })).then(observeAccounts),
		cancelAccountLogin: () => call((face) => face.cancelAccountLogin?.()).then(observeAccounts),
		activateAccount: (id) => call((face) => face.activateAccount?.({ id })).then(observeAccounts),
		removeAccount: (id) => call((face) => face.removeAccount?.({ id })).then((res) => {
			accountQuotaCache.delete(id);
			return observeAccounts(res);
		}),
		installCli: () => call((face) => face.installCli?.(), 18e4),
		getStorageStats: () => call((face) => face.getStorageStats?.()),
		maintainStorage: (action) => call((face) => face.maintainStorage?.({ action }), 13e4)
	};
}
//#endregion
//#region src/client/settings/AdvancedTab.tsx
/**
* 设置页「连接与高级」标签：可视化编辑全部热更新配置项
* （proxyUrl、agyCliPath、resumeSessions、idleRecycleMs、cancelGraceMs）
* 及官方 CLI 会话磁盘维护（查看占用 / 压缩冗余 / 清理旧会话）。
*/
function extractAdvancedSettings(value) {
	const idleRaw = typeof value?.idleRecycleMs === "number" && Number.isFinite(value.idleRecycleMs) ? String(Math.trunc(value.idleRecycleMs)) : "900000";
	const graceRaw = typeof value?.cancelGraceMs === "number" && Number.isFinite(value.cancelGraceMs) ? String(Math.trunc(value.cancelGraceMs)) : "30000";
	return {
		proxyUrl: typeof value?.proxyUrl === "string" ? value.proxyUrl : "",
		agyCliPath: typeof value?.agyCliPath === "string" ? value.agyCliPath : "",
		resumeSessions: value?.resumeSessions !== false,
		idleRecycleMs: idleRaw,
		cancelGraceMs: graceRaw
	};
}
function sameAdvancedSettings(a, b) {
	return a.proxyUrl.trim() === b.proxyUrl.trim() && a.agyCliPath.trim() === b.agyCliPath.trim() && a.resumeSessions === b.resumeSessions && a.idleRecycleMs.trim() === b.idleRecycleMs.trim() && a.cancelGraceMs.trim() === b.cancelGraceMs.trim();
}
function parseBoundedInt(raw, min, max) {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return void 0;
	const num = Number.parseInt(trimmed, 10);
	if (!Number.isSafeInteger(num) || num < min || num > max) return void 0;
	return num;
}
function AdvancedTab({ draft, disabled, onChange, api, active, t }) {
	const idleValid = parseBoundedInt(draft.idleRecycleMs, 0, 36e5) !== void 0;
	const graceValid = parseBoundedInt(draft.cancelGraceMs, 0, 6e4) !== void 0;
	const [storage, setStorage] = react.default.useState(null);
	const [storageBusy, setStorageBusy] = react.default.useState("idle");
	const storageLoadedRef = react.default.useRef(false);
	const aliveRef = react.default.useRef(true);
	react.default.useEffect(() => {
		aliveRef.current = true;
		return () => {
			aliveRef.current = false;
		};
	}, []);
	const loadStorage = react.default.useCallback(async () => {
		if (!api) return;
		setStorageBusy("loading");
		try {
			const next = await api.getStorageStats();
			if (aliveRef.current) setStorage(next);
		} catch (error) {
			if (aliveRef.current) setStorage({
				status: "error",
				count: 0,
				totalSize: "0 B",
				message: error instanceof Error ? error.message : String(error)
			});
		} finally {
			if (aliveRef.current) setStorageBusy("idle");
		}
	}, [api]);
	const runMaintenance = react.default.useCallback(async (action) => {
		if (!api) return;
		setStorageBusy(action);
		try {
			const next = await api.maintainStorage(action);
			if (aliveRef.current) setStorage(next);
		} catch (error) {
			if (aliveRef.current) setStorage({
				status: "error",
				count: 0,
				totalSize: "0 B",
				message: error instanceof Error ? error.message : String(error)
			});
		} finally {
			if (aliveRef.current) setStorageBusy("idle");
		}
	}, [api]);
	react.default.useEffect(() => {
		if (!api || !active) return;
		if (!storageLoadedRef.current) {
			storageLoadedRef.current = true;
			loadStorage();
		}
		return api.subscribeAccountChanged(() => {
			loadStorage();
		});
	}, [
		api,
		active,
		loadStorage
	]);
	return /* @__PURE__ */ react.default.createElement("div", { style: {
		display: "grid",
		gap: "12px"
	} }, /* @__PURE__ */ react.default.createElement("span", { className: "dpui-muted" }, t("advanced.hint")), /* @__PURE__ */ react.default.createElement(Field, {
		label: t("advanced.proxyUrl.label"),
		description: t("advanced.proxyUrl.desc")
	}, /* @__PURE__ */ react.default.createElement(TextInput, {
		type: "text",
		disabled,
		placeholder: t("advanced.proxyUrl.placeholder"),
		value: draft.proxyUrl,
		onChange: (e) => onChange({
			...draft,
			proxyUrl: e.target.value
		})
	})), /* @__PURE__ */ react.default.createElement(Field, { label: t("advanced.agyCliPath.label") }, /* @__PURE__ */ react.default.createElement(TextInput, {
		type: "text",
		disabled,
		placeholder: t("advanced.agyCliPath.placeholder"),
		value: draft.agyCliPath,
		onChange: (e) => onChange({
			...draft,
			agyCliPath: e.target.value
		})
	})), /* @__PURE__ */ react.default.createElement(SwitchRow, {
		label: t("advanced.resumeSessions.label"),
		description: t("advanced.resumeSessions.desc"),
		checked: draft.resumeSessions,
		disabled,
		onChange: (checked) => onChange({
			...draft,
			resumeSessions: checked
		})
	}), /* @__PURE__ */ react.default.createElement("div", { className: "dpui-grid-2" }, /* @__PURE__ */ react.default.createElement(Field, {
		label: t("advanced.idleRecycleMs.label"),
		description: t("advanced.idleRecycleMs.desc"),
		error: !idleValid ? t("advanced.invalidRange") : void 0
	}, /* @__PURE__ */ react.default.createElement(TextInput, {
		type: "number",
		min: 0,
		max: 36e5,
		step: 6e4,
		disabled,
		"aria-invalid": !idleValid,
		value: draft.idleRecycleMs,
		onChange: (e) => onChange({
			...draft,
			idleRecycleMs: e.target.value
		})
	})), /* @__PURE__ */ react.default.createElement(Field, {
		label: t("advanced.cancelGraceMs.label"),
		description: t("advanced.cancelGraceMs.desc"),
		error: !graceValid ? t("advanced.invalidRange") : void 0
	}, /* @__PURE__ */ react.default.createElement(TextInput, {
		type: "number",
		min: 0,
		max: 6e4,
		step: 1e3,
		disabled,
		"aria-invalid": !graceValid,
		value: draft.cancelGraceMs,
		onChange: (e) => onChange({
			...draft,
			cancelGraceMs: e.target.value
		})
	}))), api ? /* @__PURE__ */ react.default.createElement(Card, { "aria-label": t("advanced.storage.title") }, /* @__PURE__ */ react.default.createElement("div", { style: {
		display: "grid",
		gap: "8px"
	} }, /* @__PURE__ */ react.default.createElement("div", { style: { fontWeight: 600 } }, t("advanced.storage.title")), /* @__PURE__ */ react.default.createElement("span", { className: "dpui-muted" }, t("advanced.storage.desc")), storageBusy === "loading" && !storage ? /* @__PURE__ */ react.default.createElement("span", { className: "dpui-muted" }, t("advanced.storage.loading")) : storage?.status === "error" ? /* @__PURE__ */ react.default.createElement(Notice, { kind: "error" }, storage.message || "读取失败") : storage ? /* @__PURE__ */ react.default.createElement("div", { style: {
		display: "grid",
		gap: "4px"
	} }, /* @__PURE__ */ react.default.createElement("div", null, storage.backupsSize ? t("advanced.storage.summaryWithBackups", {
		count: storage.count,
		size: storage.totalSize,
		backups: storage.backupsSize
	}) : t("advanced.storage.summary", {
		count: storage.count,
		size: storage.totalSize
	})), storage.message ? /* @__PURE__ */ react.default.createElement(Notice, { kind: "ok" }, storage.message) : null) : null, /* @__PURE__ */ react.default.createElement("div", { style: {
		display: "flex",
		flexWrap: "wrap",
		gap: "8px"
	} }, /* @__PURE__ */ react.default.createElement(Button, {
		disabled: storageBusy !== "idle",
		onClick: () => {
			loadStorage();
		}
	}, t("advanced.storage.refresh")), /* @__PURE__ */ react.default.createElement(Button, {
		disabled: storageBusy !== "idle",
		onClick: () => {
			runMaintenance("compact");
		}
	}, storageBusy === "compact" ? t("advanced.storage.compacting") : t("advanced.storage.compact")), /* @__PURE__ */ react.default.createElement(ConfirmButton, {
		label: storageBusy === "clean-old" ? t("advanced.storage.cleaning") : t("advanced.storage.cleanOld"),
		confirmLabel: t("advanced.storage.confirmCleanOld"),
		disabled: storageBusy !== "idle",
		onConfirm: () => {
			runMaintenance("clean-old");
		}
	})))) : null);
}
//#endregion
//#region src/client/settings/ModelsTab.tsx
/**
* 设置页「模型」标签：按动态推导的厂商/主前缀分组的模型显示/隐藏开关（读写 `hiddenModels`）。
*/
const DEFAULT_T = createStaticTranslator("zh");
function ModelsTab({ models, hiddenModels, disabled, refreshing, onToggle, onSelectAll, onSelectNone, onRefresh, t = DEFAULT_T }) {
	const hiddenSet = new Set(hiddenModels);
	const known = new Set(models.map((m) => m.id));
	const rows = [...models.map((m) => ({
		...m,
		inCatalog: true
	})), ...hiddenModels.filter((id) => !known.has(id)).map((id) => ({
		id,
		name: id,
		inCatalog: false
	}))];
	const otherName = t("models.otherFamily");
	const grouped = /* @__PURE__ */ new Map();
	for (const row of rows) {
		const meta = modelDisplayGroup(row.id, otherName);
		const existing = grouped.get(meta.key);
		if (existing) existing.rows.push(row);
		else grouped.set(meta.key, {
			meta,
			rows: [row]
		});
	}
	const orderedGroups = [...grouped.values()].sort((a, b) => compareModelDisplayGroups(a.meta, b.meta));
	const items = [];
	for (const { meta, rows: groupRows } of orderedGroups) for (const row of groupRows) items.push({
		id: row.id,
		name: row.name,
		group: meta.name,
		enabled: !hiddenSet.has(row.id),
		title: row.inCatalog ? row.id : `${row.id} · ${t("models.notInCatalog")}`,
		meta: row.inCatalog ? [row.id] : [row.id, t("models.notInCatalog")]
	});
	const hiddenCount = rows.filter((row) => hiddenSet.has(row.id)).length;
	return /* @__PURE__ */ react.default.createElement(ModelList, {
		items,
		disabled,
		hint: t("models.hint"),
		emptyText: t("models.empty"),
		onRefresh,
		refreshing,
		refreshLabel: t("models.refresh"),
		refreshingLabel: t("models.refreshing"),
		onToggle: (id) => onToggle(id),
		onSelectAll,
		onSelectNone,
		selectAllLabel: t("models.selectAll"),
		selectNoneLabel: t("models.selectNone"),
		warning: rows.length > 0 && hiddenCount === rows.length ? t("models.allHiddenWarn") : void 0
	});
}
//#endregion
//#region src/client/settings/SettingsCard.tsx
/**
* Antigravity ACP 设置卡片（模型 / 连接与高级 两分页；账号由团队「模型账号」页统一管理）。
*
* - 兼容带前缀的设置命名空间（如 `include:llm-antigravity-acp` 与 `llm-antigravity-acp`）；
* - 切账号后自动联动刷新模型目录；隐藏账号分页时停止后台额度请求；
* - 经 `remote.settings.mutate` 原子提交 `hiddenModels` 与全部热更新高级配置。
*/
function isMatchingNamespaceId(ns, activeNs) {
	if (!ns) return true;
	if (activeNs && ns === activeNs) return true;
	return ns === "llm-antigravity-acp" || ns.endsWith(`:llm-antigravity-acp`);
}
const DEFAULT_ADVANCED = extractAdvancedSettings(void 0);
function AntigravitySettingsCard({ remote, api, locale }) {
	const t = useClientTranslator(locale);
	const [tab, setTab] = react.default.useState("models");
	const [models, setModels] = react.default.useState([]);
	const [refreshingModels, setRefreshingModels] = react.default.useState(false);
	const [matchedNs, setMatchedNs] = react.default.useState(null);
	const [revision, setRevision] = react.default.useState(null);
	const [writable, setWritable] = react.default.useState(false);
	const [settingsLoaded, setSettingsLoaded] = react.default.useState(false);
	const [draft, setDraft] = react.default.useState([]);
	const [advBaseline, setAdvBaseline] = react.default.useState(DEFAULT_ADVANCED);
	const [advDraft, setAdvDraft] = react.default.useState(DEFAULT_ADVANCED);
	const [saving, setSaving] = react.default.useState(false);
	const [modelsError, setModelsError] = react.default.useState(null);
	const [status, setStatus] = react.default.useState(null);
	const alive = react.default.useRef(true);
	const baselineRef = react.default.useRef([]);
	const desiredHiddenRef = react.default.useRef([]);
	const hiddenFlushingRef = react.default.useRef(false);
	const advBaselineRef = react.default.useRef(DEFAULT_ADVANCED);
	const matchedNsRef = react.default.useRef(null);
	const revisionRef = react.default.useRef(null);
	const writableRef = react.default.useRef(false);
	react.default.useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	const loadSettings = react.default.useCallback(async () => {
		if (!remote?.settings?.describe) {
			const msg = t("settings.noDescribe");
			setStatus({
				kind: "error",
				text: msg
			});
			setModelsError(msg);
			return;
		}
		try {
			const doc = unwrapEnvelope(await remote.settings.describe());
			if (!alive.current) return;
			const ns = matchSettingsNamespace(doc.namespaces);
			const nsId = typeof ns?.ns === "string" ? ns.ns : null;
			const nextWritable = doc.writable === true && nsId !== null;
			const nextRevision = typeof ns?.revision === "number" ? ns.revision : null;
			matchedNsRef.current = nsId;
			writableRef.current = nextWritable;
			revisionRef.current = nextRevision;
			setMatchedNs(nsId);
			setWritable(nextWritable);
			setRevision(nextRevision);
			setSettingsLoaded(true);
			const hidden = canonicalHiddenModels(ns?.value?.hiddenModels);
			const prevBaseline = baselineRef.current;
			baselineRef.current = hidden;
			if (!hiddenFlushingRef.current && sameHiddenModels(desiredHiddenRef.current, prevBaseline)) {
				desiredHiddenRef.current = hidden;
				setDraft(hidden);
			}
			const nextAdv = extractAdvancedSettings(ns?.value);
			const prevAdvBaseline = advBaselineRef.current;
			advBaselineRef.current = nextAdv;
			setAdvBaseline(nextAdv);
			setAdvDraft((prev) => sameAdvancedSettings(prev, prevAdvBaseline) ? nextAdv : prev);
		} catch (error) {
			if (alive.current) setStatus({
				kind: "error",
				text: error instanceof Error ? error.message : String(error)
			});
		}
	}, [remote, t]);
	const loadModels = react.default.useCallback(async (force = false) => {
		setRefreshingModels(true);
		try {
			const result = await api.listModels(force);
			if (!alive.current) return;
			setModels(result.models);
			if (result.status === "error" && result.message) setModelsError(result.message);
			else setModelsError(null);
		} catch (error) {
			if (alive.current) setModelsError(error instanceof Error ? error.message : String(error));
		} finally {
			if (alive.current) setRefreshingModels(false);
		}
	}, [api]);
	react.default.useEffect(() => {
		loadSettings();
		loadModels(false);
		const offSettings = remote?.$on?.("settings/document-updated", (ns) => {
			if (isMatchingNamespaceId(ns, matchedNsRef.current)) loadSettings();
		});
		const offAccount = api.subscribeAccountChanged(() => {
			loadModels(false);
		});
		return () => {
			if (typeof offSettings === "function") offSettings();
			offAccount();
		};
	}, [
		api,
		loadSettings,
		loadModels,
		remote
	]);
	const advDirty = !sameAdvancedSettings(advDraft, advBaseline);
	const idleParsed = parseBoundedInt(advDraft.idleRecycleMs, 0, 36e5);
	const graceParsed = parseBoundedInt(advDraft.cancelGraceMs, 0, 6e4);
	const advValid = idleParsed !== void 0 && graceParsed !== void 0;
	const mutateWithRevision = react.default.useCallback(async (ns, ops, rev) => {
		const mutated = unwrapEnvelope(await remote.settings.mutate(ns, ops, rev));
		if (mutated && typeof mutated === "object" && typeof mutated.revision === "number") {
			revisionRef.current = mutated.revision;
			if (alive.current) setRevision(mutated.revision);
			return true;
		}
		return false;
	}, [remote]);
	const flushHiddenModels = react.default.useCallback(async () => {
		if (hiddenFlushingRef.current) return;
		hiddenFlushingRef.current = true;
		try {
			while (alive.current) {
				const target = desiredHiddenRef.current;
				if (sameHiddenModels(target, baselineRef.current)) break;
				const ns = matchedNsRef.current;
				const rev = revisionRef.current;
				if (!writableRef.current || !ns || rev === null || !remote?.settings?.mutate) break;
				try {
					const gotRevision = await mutateWithRevision(ns, [{
						op: "set",
						path: ["hiddenModels"],
						value: target
					}], rev);
					if (!alive.current) return;
					baselineRef.current = target;
					setModelsError(null);
					if (!gotRevision) await loadSettings();
				} catch (firstError) {
					await loadSettings();
					if (!alive.current) return;
					const retryNs = matchedNsRef.current;
					const retryRev = revisionRef.current;
					if (retryNs && retryRev !== null && retryRev !== rev && typeof remote?.settings?.mutate === "function") try {
						const latestTarget = desiredHiddenRef.current;
						const gotRevision = await mutateWithRevision(retryNs, [{
							op: "set",
							path: ["hiddenModels"],
							value: latestTarget
						}], retryRev);
						if (!alive.current) return;
						baselineRef.current = latestTarget;
						setModelsError(null);
						if (!gotRevision) await loadSettings();
						continue;
					} catch (retryError) {
						if (alive.current) {
							desiredHiddenRef.current = baselineRef.current;
							setDraft(baselineRef.current);
							setModelsError(retryError instanceof Error ? retryError.message : String(retryError));
						}
						break;
					}
					if (alive.current) {
						desiredHiddenRef.current = baselineRef.current;
						setDraft(baselineRef.current);
						setModelsError(firstError instanceof Error ? firstError.message : String(firstError));
					}
					break;
				}
			}
		} finally {
			hiddenFlushingRef.current = false;
		}
	}, [
		loadSettings,
		mutateWithRevision,
		remote
	]);
	const applyHiddenModelsImmediate = react.default.useCallback((nextHidden) => {
		if (!writableRef.current) return;
		const canonical = canonicalHiddenModels(nextHidden);
		if (sameHiddenModels(canonical, desiredHiddenRef.current)) return;
		desiredHiddenRef.current = canonical;
		setDraft(canonical);
		setModelsError(null);
		flushHiddenModels();
	}, [flushHiddenModels]);
	const toggleModel = (id) => {
		const set = new Set(desiredHiddenRef.current);
		if (set.has(id)) set.delete(id);
		else set.add(id);
		applyHiddenModelsImmediate([...set]);
	};
	const selectAllModels = (visibleIds) => {
		const set = new Set(desiredHiddenRef.current);
		for (const id of visibleIds) set.delete(id);
		applyHiddenModelsImmediate([...set]);
	};
	const selectNoneModels = (visibleIds) => {
		const set = new Set(desiredHiddenRef.current);
		for (const id of visibleIds) set.add(id);
		applyHiddenModelsImmediate([...set]);
	};
	const commitOps = async (ops, onSuccess) => {
		const ns = matchedNs ?? matchedNsRef.current;
		const rev = revisionRef.current ?? revision;
		if (!writable || !ns || rev === null || !remote?.settings?.mutate || saving) return;
		setSaving(true);
		setStatus({
			kind: "busy",
			text: t("settings.saving")
		});
		try {
			await mutateWithRevision(ns, ops, rev);
			if (!alive.current) return;
			onSuccess();
			setStatus({
				kind: "ok",
				text: t("settings.saved")
			});
			await loadSettings();
		} catch (error) {
			if (alive.current) {
				setStatus({
					kind: "error",
					text: error instanceof Error ? error.message : String(error)
				});
				await loadSettings();
			}
		} finally {
			if (alive.current) setSaving(false);
		}
	};
	const saveAdvanced = () => {
		if (!advDirty || !advValid || idleParsed === void 0 || graceParsed === void 0) return;
		const ops = [];
		if (advDraft.proxyUrl.trim() !== advBaseline.proxyUrl.trim()) ops.push({
			op: "set",
			path: ["proxyUrl"],
			value: advDraft.proxyUrl.trim()
		});
		if (advDraft.agyCliPath.trim() !== advBaseline.agyCliPath.trim()) ops.push({
			op: "set",
			path: ["agyCliPath"],
			value: advDraft.agyCliPath.trim()
		});
		if (advDraft.resumeSessions !== advBaseline.resumeSessions) ops.push({
			op: "set",
			path: ["resumeSessions"],
			value: advDraft.resumeSessions
		});
		if (advDraft.idleRecycleMs.trim() !== advBaseline.idleRecycleMs.trim()) ops.push({
			op: "set",
			path: ["idleRecycleMs"],
			value: idleParsed
		});
		if (advDraft.cancelGraceMs.trim() !== advBaseline.cancelGraceMs.trim()) ops.push({
			op: "set",
			path: ["cancelGraceMs"],
			value: graceParsed
		});
		if (ops.length === 0) return;
		const normalized = {
			proxyUrl: advDraft.proxyUrl.trim(),
			agyCliPath: advDraft.agyCliPath.trim(),
			resumeSessions: advDraft.resumeSessions,
			idleRecycleMs: String(idleParsed),
			cancelGraceMs: String(graceParsed)
		};
		commitOps(ops, () => {
			advBaselineRef.current = normalized;
			setAdvBaseline(normalized);
			setAdvDraft(normalized);
		});
	};
	return /* @__PURE__ */ react.default.createElement(ProviderShell, {
		className: "antigravity-settings-card",
		activeTab: tab,
		onTabChange: setTab,
		tablistAriaLabel: t("settings.tablist"),
		tabs: [{
			id: "models",
			label: t("settings.tab.models"),
			keepMounted: true,
			content: /* @__PURE__ */ react.default.createElement(react.default.Fragment, null, modelsError ? /* @__PURE__ */ react.default.createElement(Notice, { kind: "error" }, modelsError) : null, settingsLoaded && !writable ? /* @__PURE__ */ react.default.createElement(Notice, { kind: "busy" }, t("settings.readonly")) : null, /* @__PURE__ */ react.default.createElement(ModelsTab, {
				models,
				hiddenModels: draft,
				disabled: !writable,
				refreshing: refreshingModels,
				onToggle: toggleModel,
				onSelectAll: selectAllModels,
				onSelectNone: selectNoneModels,
				onRefresh: () => {
					loadModels(true);
				},
				t
			}))
		}, {
			id: "advanced",
			label: t("settings.tab.advanced"),
			keepMounted: true,
			content: /* @__PURE__ */ react.default.createElement(react.default.Fragment, null, status ? /* @__PURE__ */ react.default.createElement(Notice, { kind: status.kind }, status.text) : null, settingsLoaded && !writable ? /* @__PURE__ */ react.default.createElement(Notice, { kind: "busy" }, t("settings.readonly")) : null, /* @__PURE__ */ react.default.createElement(AdvancedTab, {
				draft: advDraft,
				disabled: !writable || saving,
				onChange: setAdvDraft,
				api,
				active: tab === "advanced",
				t
			}), /* @__PURE__ */ react.default.createElement(DirtyBar, {
				dirty: advDirty,
				saving,
				canSave: advValid && writable,
				saveLabel: t("settings.saveAdvanced"),
				savingLabel: t("settings.saving"),
				discardLabel: t("settings.discard"),
				onSave: saveAdvanced,
				onDiscard: () => setAdvDraft(advBaseline)
			}))
		}]
	});
}
//#endregion
//#region src/client/index.tsx
/**
* Web Client 插件入口（经 rolldown 打包成单文件 `dist/client.js`）。
*
* 硬契约：
* - 不得导入任何 Node 原生模块（`tsconfig.client.json` 编译期锁定）；
* - `remote.settings` 显式声明在 `inject` 中；
* - `remote.antigravity` 绝不写进 `inject`（贡献型 remote 须在 `$mount` 后按需查询）。
*/
const CLIENT_MOUNT_RETRY_MS = 100;
const CLIENT_MOUNT_RETRY_LIMIT = 50;
function isAlreadyRegisteredError(error) {
	const message = error instanceof Error ? error.message : String(error);
	return /already registered/i.test(message);
}
const clientPlugin = {
	name: PACKAGE_NAME,
	inject: [
		"slots",
		"remote",
		"remote.settings"
	],
	__setOptionalRequire: setPortalRequire,
	apply(ctx) {
		const getLocale = () => ctx.get?.("locale");
		ctx.effect(() => registerClientLocales(getLocale()), "antigravity-acp: locales");
		ctx.effect(() => {
			let disposed = false;
			let unmount;
			let timer;
			let attempts = 0;
			const tryMount = async () => {
				if (disposed || unmount !== void 0) return;
				try {
					const release = await mountAntigravityRemote(ctx);
					if (disposed) {
						await release();
						return;
					}
					unmount = release;
				} catch (error) {
					if (disposed) return;
					if (isAlreadyRegisteredError(error) && attempts < CLIENT_MOUNT_RETRY_LIMIT) {
						attempts += 1;
						timer = setTimeout(() => {
							tryMount();
						}, CLIENT_MOUNT_RETRY_MS);
						return;
					}
					console.error(`[${PACKAGE_NAME}] remote 客户端挂载失败:`, error);
				}
			};
			tryMount();
			return () => {
				disposed = true;
				if (timer !== void 0) clearTimeout(timer);
				const release = unmount;
				unmount = void 0;
				return release?.();
			};
		}, "antigravity-acp: mount remote");
		const api = createAntigravityClientApi(ctx);
		registerProviderSettings(ctx, {
			id: "antigravity-acp",
			order: 42,
			label: () => "Antigravity ACP",
			inject: () => ({
				remote: ctx.remote,
				api,
				locale: getLocale()
			})
		}, AntigravitySettingsCard);
		ctx.inject(["slots", "modelDirectories"], (scope) => {
			registerComposerQuotaSlot(scope, {
				id: "antigravity-quota",
				order: 1002,
				inject: (sessionId) => ({
					store: scope.modelDirectories.directoryFor(sessionId).store,
					api,
					locale: getLocale()
				})
			}, AgYQuotaPill);
		});
	}
};
//#endregion
module.exports = clientPlugin;

    const plugin = module.exports && module.exports.__esModule ? module.exports.default : module.exports;
    if (plugin && typeof plugin.__setOptionalRequire === "function") plugin.__setOptionalRequire(__optionalRequire);
    return plugin;
  },
});
