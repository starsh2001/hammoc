// Verbatim copy of G2-Hammoc-Plugin shared/pairing.ts (2026-12-24, plugin build v0.2.0). The glasses plugin
// imports the same file, so keep it byte-compatible: change both sides together (ISSUE-193).
/**
 * 페어링 QR에 담는 내용. bridge가 만들고(npm run pair), plugin이 폰 카메라로 찍어 읽는다.
 * 이 안의 E2E 키가 곧 그 Hammoc에 말할 권한이므로, QR은 본인만 보는 화면에 띄운다.
 */

export interface Pairing {
  /** 연결 목록에 보일 이름 (bridge PC 이름) */
  name: string;
  /** relay 주소 (wss://…) */
  url: string;
  /** 방 ID `<지역>-<해시>` */
  room: string;
  /** E2E 키 (base64url 32바이트) */
  key: string;
}

const VERSION = 1;

export function encodePairing(p: Pairing): string {
  return JSON.stringify({ v: VERSION, n: p.name, u: p.url, r: p.room, k: p.key });
}

/** QR에서 읽은 글을 페어링 정보로 바꾼다. 형식이 아니면 null. */
export function parsePairing(text: string): Pairing | null {
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    if (o.v !== VERSION) return null;
    const { n, u, r, k } = o;
    if (typeof n !== 'string' || typeof u !== 'string' || typeof r !== 'string' || typeof k !== 'string') return null;
    if (!/^wss:\/\//.test(u) || !/^[a-z]{2,4}-[A-Za-z0-9_-]{43}$/.test(r) || !/^[A-Za-z0-9_-]{43}$/.test(k)) return null;
    return { name: n.slice(0, 40) || 'Hammoc', url: u, room: r, key: k };
  } catch {
    return null;
  }
}
