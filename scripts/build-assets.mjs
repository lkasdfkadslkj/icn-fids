// 공개해도 되는 파일만 dist/로 복사한다. 프로젝트 루트를 통째로 정적 자산으로 올리면 서버 코드와 설정이 공개된다.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const dist = new URL('./dist/', root);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

rmSync(dist, { recursive: true, force: true });
mkdirSync(new URL('./logos/', dist), { recursive: true });
for (const name of ['index.html', 'tiles.json', 'airplane-icon-white.svg', 'airplane-landing.svg']) {
  copyFileSync(new URL(name, root), new URL(name, dist));
}

let logos = 0;
for (const name of readdirSync(new URL('./logos/', root)).sort()) {
  const bytes = readFileSync(new URL(`./logos/${name}`, root));
  if (!/^[A-Z0-9]{2}\.png$/.test(name) || !bytes.subarray(0, 4).equals(PNG_MAGIC)) {
    console.warn(`건너뜀: logos/${name}`);
    continue;
  }
  writeFileSync(new URL(`./logos/${name}`, dist), bytes);
  logos++;
}

// Node 서버와 같이 로고는 하루 동안 캐시한다. 로고를 바꾸면 index.html의 LOGO_VERSION을 올린다.
writeFileSync(new URL('./_headers', dist), '/logos/*\n  Cache-Control: public, max-age=86400\n');
console.log(`dist/: 화면 파일 4개, 로고 ${logos}개`);
