// 1대1 대결 연결부
// - Firebase(pp/rooms/{방 번호})는 두 기기가 서로를 찾는 데만 쓰고, 그다음은 WebRTC로 직접 주고받는다(얼굴 포함).
// - 직접 연결이 안 되는 인터넷이면 달리기 정보만 Firebase를 거쳐 보낸다(얼굴은 안 보임).
// - ?test=1 : 같은 브라우저의 창끼리 연결하는 시험용.
// 방: { h 방장, g 손님, at 만든 때, hx 방장이 쓰는 칸, gx 손님이 쓰는 칸 } — 칸마다 주인만 쓸 수 있다.
import { firebaseConfig } from './config.js';

const TEST = new URLSearchParams(location.search).has('test');
export const ready = TEST || !!(firebaseConfig.apiKey && firebaseConfig.databaseURL);
const ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
const P = 'pp/rooms/';
const rnd = () => Math.random().toString(36).slice(2, 12);
const inTime = (p, ms) => { let k; return Promise.race([p, new Promise((_, n) => { k = setTimeout(() => n(new Error('시간 초과')), ms); })]).finally(() => clearTimeout(k)); };

let dbP = null;
const connect = () => dbP || (dbP = inTime(TEST ? testDB() : fireDB(), 20000).catch((e) => { dbP = null; throw e; }));

async function fireDB() {
  const base = 'https://www.gstatic.com/firebasejs/10.12.2';
  const [{ initializeApp, getApps }, A, D] = await Promise.all([import(`${base}/firebase-app.js`), import(`${base}/firebase-auth.js`), import(`${base}/firebase-database.js`)]);
  const app = getApps().find((a) => a.name === 'ppbb') || initializeApp(firebaseConfig, 'ppbb');
  const auth = A.getAuth(app);
  await A.signInAnonymously(auth);
  const d = D.getDatabase(app), R = (p) => D.ref(d, P + p);
  return {
    uid: auth.currentUser.uid,
    room: (c, uid) => D.set(R(c), { h: uid, at: D.serverTimestamp() }),
    set: (p, v) => D.set(R(p), v),
    push: (p, v) => D.push(R(p), v),
    remove: (p) => D.remove(R(p)),
    on: (p, cb) => D.onValue(R(p), (s) => cb(s.val()), () => cb(null)),
  };
}

/* 시험용: 보안 규칙 가운데 "방이 있어야, 빈자리여야 들어갈 수 있다"만 흉내 낸다 */
async function testDB() {
  const K = 'ppbb-testdb', read = () => JSON.parse(localStorage.getItem(K) || '{}'), subs = new Set();
  const at = (o, p) => p.split('/').reduce((a, k) => (a == null ? a : a[k]), o);
  const fire = () => { const r = read(); for (const s of [...subs]) { const v = JSON.stringify(at(r, s.p) ?? null); if (v !== s.last) { s.last = v; s.cb(JSON.parse(v)); } } };
  const put = async (p, v) => {
    const r = read(), ks = p.split('/'), last = ks.pop(); let o = r;
    if (ks.length && !r[ks[0]]?.h) throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' });
    for (const k of ks) o = o[k] = o[k] || {};
    if (last === 'g' && v && o.g && o.g !== v) throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' });
    if (v == null) delete o[last]; else o[last] = v;
    localStorage.setItem(K, JSON.stringify(r)); setTimeout(fire, 0);
  };
  addEventListener('storage', (e) => { if (e.key === K) fire(); });
  return {
    uid: 'u' + rnd(), room: (c, uid) => put(c, { h: uid, at: Date.now() }), set: put, remove: (p) => put(p, null).catch(() => {}),
    push: (p, v) => put(p + '/' + Date.now().toString(36) + rnd(), v),
    on: (p, cb) => { const s = { p, cb }; subs.add(s); setTimeout(fire, 0); return () => subs.delete(s); },
  };
}

/* code가 없으면 방을 만들고, 있으면 그 방에 들어간다.
   h = { onLink('direct'|'relay'), onMsg(msg), onTrack(track), onLeave() } */
export async function open(code, h) {
  const db = await connect(), host = !code, ok = () => {};
  if (host) {
    let err;
    for (let i = 0; i < 6 && !code; i++) {
      const c = String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
      try { await inTime(db.room(c, db.uid), 12000); code = c; } catch (e) { err = e; if (!/denied/i.test(e.code || e.message)) break; }
    }
    if (!code) throw err;
  } else {
    try { await inTime(db.set(code + '/g', db.uid), 12000); } catch (e) { if (/denied/i.test(e.code || e.message)) e.name = 'NoRoom'; throw e; }
  }
  const mine = code + (host ? '/hx' : '/gx'), yours = code + (host ? '/gx' : '/hx');
  let n = null, pc = null, tv = null, track = null, chE = null, chS = null, seen = new Set(), lastSt = '', kind = null, relayAt = 0, timer = 0, closed = false, job = Promise.resolve();
  const isOpen = (c) => !!c && c.readyState === 'open';
  const pack = (o) => JSON.stringify({ n, ...o });
  const setKind = (k) => { if (closed || kind === k) return; kind = k; h.onLink(k); };
  const take = (s) => { let m; try { m = JSON.parse(s); } catch { return; } if (m && typeof m === 'object') h.onMsg(m); };

  function shut() { clearTimeout(timer); const old = pc; pc = tv = chE = chS = null; if (old) { old.onconnectionstatechange = null; old.close(); } }
  function channel(c) {
    if (c.label === 'e') { chE = c; c.onopen = () => setKind('direct'); c.onclose = () => { if (chE === c) setKind('relay'); }; if (isOpen(c)) setKind('direct'); } else chS = c;
    c.onmessage = (e) => take(e.data);
  }
  async function putTrack() {
    if (!tv) return;
    await tv.sender.replaceTrack(track).catch(ok);
    try { const q = tv.sender.getParameters(); if (q.encodings?.length) { q.encodings[0].maxBitrate = 350000; q.encodings[0].scaleResolutionDownBy = 2; await tv.sender.setParameters(q); } } catch { /* 화질 제한은 안 돼도 괜찮다 */ }
  }
  function build() {
    shut(); seen = new Set(); lastSt = '';
    const p = pc = new RTCPeerConnection({ iceServers: ICE });
    p.onicecandidate = (e) => { if (e.candidate && pc === p && !closed) db.push(mine + '/ice', pack({ c: e.candidate.toJSON() })).catch?.(ok); };
    p.ontrack = (e) => h.onTrack(e.track);
    p.ondatachannel = (e) => channel(e.channel);
    p.onconnectionstatechange = () => { if (p.connectionState === 'failed') setKind('relay'); };
    timer = setTimeout(() => { if (!isOpen(chE)) setKind('relay'); }, 9000);
  }
  async function step(v) {
    if (closed) return;
    if (host) {
      if (!v?.j) { if (n) { n = null; const was = kind; kind = null; shut(); if (was) h.onLeave(); } return; }
      if (v.j !== n) {
        n = v.j; kind = null; build();
        await db.remove(mine);
        channel(pc.createDataChannel('e')); channel(pc.createDataChannel('s', { ordered: false, maxRetransmits: 0 }));
        tv = pc.addTransceiver('video', { direction: 'sendrecv' }); await putTrack();
        await pc.setLocalDescription(await pc.createOffer());
        await db.set(mine + '/sdp', pack({ d: { type: 'offer', sdp: pc.localDescription.sdp } }));
      }
    }
    if (!v) return;
    const sdp = v.sdp && JSON.parse(v.sdp);
    if (sdp && sdp.n === n) {
      if (host && pc && !pc.remoteDescription) await pc.setRemoteDescription(sdp.d);
      if (!host && !pc) {
        build(); await pc.setRemoteDescription(sdp.d);
        tv = pc.getTransceivers()[0]; if (tv) { tv.direction = 'sendrecv'; await putTrack(); }
        await pc.setLocalDescription(await pc.createAnswer());
        await db.set(mine + '/sdp', pack({ d: { type: 'answer', sdp: pc.localDescription.sdp } }));
      }
    }
    const fresh = (o) => Object.keys(o || {}).sort().filter((k) => !seen.has(k)).map((k) => { seen.add(k); return JSON.parse(o[k]); }).filter((m) => m.n === n);
    if (pc?.remoteDescription) for (const m of fresh(v.ice)) await pc.addIceCandidate(m.c).catch(ok);
    for (const m of fresh(v.m)) h.onMsg(m);
    if (v.st && v.st !== lastSt) { lastSt = v.st; const m = JSON.parse(v.st); if (m.n === n) h.onMsg(m); }
  }
  const offs = [];
  if (!host) { n = rnd(); await db.set(mine, { j: n }); }
  offs.push(db.on(yours, (v) => { job = job.then(() => step(v)).catch((e) => console.warn('대결 연결', e)); }));
  if (!host) offs.push(db.on(code + '/h', (v) => { if (!v && !closed && !isOpen(chE)) h.onLeave(); }));

  return {
    code, host,
    send(msg, often) {
      if (closed) return;
      const c = often && isOpen(chS) ? chS : chE;
      if (isOpen(c)) { try { c.send(JSON.stringify(msg)); return; } catch { /* 아래 느린 길로 */ } }
      if (kind !== 'relay') return;
      if (often) { const now = performance.now(); if (now - relayAt < 300) return; relayAt = now; Promise.resolve(db.set(mine + '/st', pack(msg))).catch(ok); } else Promise.resolve(db.push(mine + '/m', pack(msg))).catch(ok);
    },
    setTrack(t) { track = t; return putTrack(); },
    close() {
      if (closed) return; this.send({ t: 'bye' }); closed = true; offs.forEach((f) => f()); setTimeout(shut, 300);
      if (host) Promise.resolve(db.remove(code)).catch(ok); else Promise.resolve(db.remove(mine)).then(() => db.remove(code + '/g')).catch(ok);
    },
  };
}
