/**
 * Builds the JavaScript that is injected into the chat page.
 *
 * The UI itself lives in `assets/capsule.js` (plain, readable, reviewable). This module only
 * wraps it: one script that installs the capsule, one that pushes state, one that reports health.
 * Keeping the asset separate means the injected payload is auditable without reading a template
 * literal inside a module.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { pluginRoot } from './paths.mjs';

export const CAPSULE_ASSET = 'assets/capsule.js';
export const BINDING_NAME = '__emberHost';
export const APPLY_FN = '__emberCapsule';

export function capsuleSource(root = pluginRoot()) {
  const file = path.join(root, CAPSULE_ASSET);
  return fs.readFileSync(file, 'utf8');
}

/** The version baked into the asset, so the injector can hot-upgrade a stale capsule. */
export function capsuleVersion(root = pluginRoot()) {
  const match = /const VERSION = '([^']+)'/.exec(capsuleSource(root));
  return match ? match[1] : null;
}

/**
 * A content hash of the asset. The injector compares this, not the version string, so *any* edit —
 * including a bug fix that does not bump the version — replaces the capsule already running in the
 * page. (v1.1.0 shipped a `wire()` bug that a version-only check would have kept alive.)
 */
export function capsuleBuild(root = pluginRoot()) {
  return crypto.createHash('sha256').update(capsuleSource(root)).digest('hex').slice(0, 12);
}

function safeJson(value) {
  // U+2028/U+2029 are legal in JSON but historically line terminators in JS source.
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function buildCapsuleScript(state = null, { root = pluginRoot() } = {}) {
  const source = capsuleSource(root);
  const stamp = `\ntry{globalThis.__emberCapsule&&(globalThis.__emberCapsule.build=${JSON.stringify(capsuleBuild(root))});}catch(e){}`;
  const boot = state
    ? `\ntry{globalThis.__emberCapsule&&globalThis.__emberCapsule.apply(${safeJson({ type: 'state', state })});}catch(e){}`
    : '';
  return `${source}${stamp}${boot}`;
}

export function buildApplyScript(message) {
  return `try{globalThis.__emberCapsule&&globalThis.__emberCapsule.apply(${safeJson(message)});}catch(e){}`;
}

/** Cheap health probe: returns a small object the injector (and `ember ui`) can trust. */
export function buildProbeScript() {
  return `(function(){try{
    const host=document.getElementById('ember-capsule-host');
    const cap=globalThis.__emberCapsule;
    const shadow=host&&host.shadowRoot;
    const rect=host?host.getBoundingClientRect():null;
    const panel=shadow?shadow.querySelector('.panel'):null;
    const panelRect=panel&&!panel.hidden?panel.getBoundingClientRect():null;
    return {
      installed: Boolean(host&&shadow),
      version: cap?cap.version:null,
      bridge: typeof globalThis['${BINDING_NAME}']==='function',
      build: cap?cap.build:null,
      status: host?host.getAttribute('data-status'):null,
      hidden: host?Boolean(host.hidden):null,
      open: cap?Boolean(cap.open):null,
      min: cap?Boolean(cap.min):null,
      theme: host?host.getAttribute('data-theme'):null,
      rect: rect?{x:Math.round(rect.x),y:Math.round(rect.y),w:Math.round(rect.width),h:Math.round(rect.height)}:null,
      panelRect: panelRect?{x:Math.round(panelRect.x),y:Math.round(panelRect.y),w:Math.round(panelRect.width),h:Math.round(panelRect.height)}:null,
      viewport: {w:Math.round(window.innerWidth||0),h:Math.round(window.innerHeight||0)},
      nodes: shadow?shadow.querySelectorAll('*').length:0,
    };
  }catch(e){return {error:String(e&&e.message||e)};}})()`;
}

/** The script that survives a reload: `Page.addScriptToEvaluateOnNewDocument` payload. */
export function buildReloadScript(state = null, { root = pluginRoot() } = {}) {
  return buildCapsuleScript(state, { root });
}
