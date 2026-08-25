// ============================================================================
// VARUNA — Cinematic layer
//
// Two jobs, both purely presentational (zero effect on the science):
//
//  1 · ARRIVAL — instead of the diorama simply existing when the boot screen
//      clears, the block *rises out of the regional map* while the camera pulls
//      from an orbital establishing shot down to the working three-quarter view.
//      Runs once, ~4.6 s, skippable by any input.
//
//  2 · IDLE ORBIT — an opt-in slow turntable for demos/kiosk mode. It yields
//      instantly to the user (any pointer/key input hands control back), and
//      resumes only when re-armed, so it never fights the operator.
// ============================================================================
import * as THREE from 'three';
import { Atmos } from './atmosphere.js';
import { World } from './world.js';

const easeOutCubic = t => 1 - Math.pow(1 - t, 3);
const easeInOutCubic = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

export const Cinematic = {
  S: null, state: null, actions: null,
  intro: null, autoOrbit: false, orbitSpeed: 0.055,
  _userTouch: 0, _reveal: 1,

  init(Scene, state, actions) {
    this.S = Scene; this.state = state; this.actions = actions;
    const cancel = () => { this.skipIntro(); this._userTouch = performance.now(); };
    const dom = Scene.renderer.domElement;
    // any deliberate interaction cancels the intro and pauses auto-orbit
    for (const ev of ['pointerdown', 'wheel', 'touchstart']) {
      dom.addEventListener(ev, cancel, { passive: true });
    }
    addEventListener('keydown', e => {
      if (e.key === 'Escape' || e.key === ' ') this.skipIntro();
      this._userTouch = performance.now();
    });
    return this;
  },

  /** Push the block's reveal progress into every material that supports it. */
  setReveal(r) {
    this._reveal = r;
    World.setReveal(r);
    if (Atmos.cloudMat) Atmos.cloudMat.uniforms.uReveal.value = r;
  },

  // ------------------------------------------------------------------ intro
  playIntro() {
    const S = this.S;
    // establishing shot: high, wide, looking down the monsoon axis
    const from = { pos: new THREE.Vector3(-96, 188, 232), tgt: new THREE.Vector3(0, -3, 0) };
    const to = { pos: S.camera.position.clone(), tgt: S.controls.target.clone() };
    S.camera.position.copy(from.pos);
    S.controls.target.copy(from.tgt);
    S.controls.enabled = false;
    this.setReveal(0);
    this.intro = { t0: performance.now(), dur: 4600, from, to };
  },

  skipIntro() {
    if (!this.intro) return;
    const { to } = this.intro;
    this.S.camera.position.copy(to.pos);
    this.S.controls.target.copy(to.tgt);
    this.S.controls.enabled = true;
    this.S.controls.update();
    this.setReveal(1);
    this.intro = null;
  },

  setAutoOrbit(on) {
    this.autoOrbit = on;
    if (on) this.skipIntro();
  },

  // ----------------------------------------------------------------- update
  update(dt, elapsed) {
    // ---- intro playback
    if (this.intro) {
      const I = this.intro;
      const t = Math.min(1, (performance.now() - I.t0) / I.dur);
      const e = easeInOutCubic(t);
      this.S.camera.position.lerpVectors(I.from.pos, I.to.pos, e);
      this.S.controls.target.lerpVectors(I.from.tgt, I.to.tgt, e);
      // the surrounding world and clouds fade in slightly ahead of the camera
      this.setReveal(easeOutCubic(Math.min(1, t * 1.55)));
      if (t >= 1) {
        this.S.controls.enabled = true;
        this.intro = null;
        this.setReveal(1);
      }
      return;
    }

    // ---- idle turntable: only while the user is hands-off
    if (this.autoOrbit && performance.now() - this._userTouch > 2500) {
      const S = this.S;
      const off = S.camera.position.clone().sub(S.controls.target);
      const a = this.orbitSpeed * dt;
      const cs = Math.cos(a), sn = Math.sin(a);
      const x = off.x * cs - off.z * sn;
      const z = off.x * sn + off.z * cs;
      off.set(x, off.y, z);
      S.camera.position.copy(S.controls.target).add(off);
    }
  }
};
