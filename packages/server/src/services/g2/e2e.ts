// Verbatim copy of G2-Hammoc-Plugin shared/e2e.ts (2026-12-24, plugin build v0.2.0). The glasses plugin
// imports the same file, so keep it byte-compatible: change both sides together (ISSUE-193).
/**
 * relay를 지나는 메시지의 끝에서 끝 암호화 (XChaCha20-Poly1305). plugin(브라우저)과 bridge(Node 22)가 같이 쓴다.
 * 키는 bridge가 만들어 페어링으로 plugin에 건넨다. relay는 키를 모르고 암호문만 넘긴다.
 *
 * 브라우저 WebCrypto(crypto.subtle)는 HTTPS 페이지에서만 쓸 수 있어 http 개발 서버에서 연 plugin에서는 없다.
 * 그래서 순수 JS 구현(@noble/ciphers)을 쓴다. 난수(crypto.getRandomValues)는 http에서도 쓸 수 있다.
 *
 * 형식: base64url(nonce 24바이트 ‖ 암호문). 방향(h2c: bridge → plugin, c2h: plugin → bridge)을 추가 인증 데이터로 넣어,
 * relay가 한쪽이 보낸 메시지를 같은 쪽으로 되돌려 보내도 풀리지 않게 한다.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';

export type Direction = 'h2c' | 'c2h';

const NONCE_BYTES = 24;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function newE2eKey(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export function importE2eKey(base64url: string): Uint8Array {
  const key = fromBase64Url(base64url);
  if (key.length !== 32) throw new Error('E2E 키는 32바이트여야 합니다');
  return key;
}

export function seal(key: Uint8Array, direction: Direction, text: string): string {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const cipher = xchacha20poly1305(key, nonce, encoder.encode(direction)).encrypt(encoder.encode(text));
  const out = new Uint8Array(NONCE_BYTES + cipher.length);
  out.set(nonce);
  out.set(cipher, NONCE_BYTES);
  return toBase64Url(out);
}

/** 키가 다르거나 내용이 바뀌었으면 예외를 던진다. */
export function open(key: Uint8Array, direction: Direction, sealed: string): string {
  const bytes = fromBase64Url(sealed);
  const plain = xchacha20poly1305(key, bytes.subarray(0, NONCE_BYTES), encoder.encode(direction)).decrypt(bytes.subarray(NONCE_BYTES));
  return decoder.decode(plain);
}

function toBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
