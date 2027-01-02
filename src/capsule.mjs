/** Wraps `assets/capsule.js` into CDP install, state-push, health-probe, and reload payloads. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { pluginRoot } from './paths.mjs';

export const CAPSULE_ASSET = 'assets/capsule.js';
export const BINDING_NAME = '__emberHost';
export const APPLY_FN = '__emberCapsule';

export const capsuleSource = (root = pluginRoot()) => fs.readFileSync(path.join(root, CAPSULE_ASSET), 'utf8');
export const capsuleVersion = (root = pluginRoot()) => /const VERSION = '([^']+)'/.exec(capsuleSource(root))?.[1] ?? null;
export const capsuleBuild = (root = pluginRoot()) => crypto.createHash('sha256').update(capsuleSource(root)).digest('hex').slice(0, 12);
const safeJson = (v) => JSON.stringify(v).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function buildCapsuleScript(state = null, { root = pluginRoot() } = {}) {
  const source = capsuleSource(root);
  const stamp = `\ntry{globalThis.__emberCapsule&&(globalThis.__emberCapsule.build=${JSON.stringify(capsuleBuild(root))});}catch(e){}`;
  const boot = state ? `\ntry{globalThis.__emberCapsule&&globalThis.__emberCapsule.apply(${safeJson({ type: 'state', state })});}catch(e){}` : '';
  return `${source}${stamp}${boot}`;
}

export const buildApplyScript = (message) => `try{globalThis.__emberCapsule&&globalThis.__emberCapsule.apply(${safeJson(message)});}catch(e){}`;

export function buildProbeScript() {
  return `(function(){try{const h=document.getElementById('ember-capsule-host'),c=globalThis.__emberCapsule,s=h&&h.shadowRoot,r=h?h.getBoundingClientRect():null,p=s?s.querySelector('.panel'):null,pr=p&&!p.hidden?p.getBoundingClientRect():null;return{installed:Boolean(h&&s),version:c?c.version:null,bridge:typeof globalThis['${BINDING_NAME}']==='function',build:c?c.build:null,status:h?h.getAttribute('data-status'):null,hidden:h?Boolean(h.hidden):null,open:c?Boolean(c.open):null,min:c?Boolean(c.min):null,theme:h?h.getAttribute('data-theme'):null,rect:r?{x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}:null,panelRect:pr?{x:Math.round(pr.x),y:Math.round(pr.y),w:Math.round(pr.width),h:Math.round(pr.height)}:null,viewport:{w:Math.round(window.innerWidth||0),h:Math.round(window.innerHeight||0)},nodes:s?s.querySelectorAll('*').length:0};}catch(e){return{error:String(e&&e.message||e)};}})()`;
}

export const buildReloadScript = (state = null, opts = {}) => buildCapsuleScript(state, opts);
