import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const [a, b] = process.argv.slice(2);
const sides = { main: require(a), branch: require(b) };
const kana = "あいうえおかきくけこさしすせそ";
const inputs = {
  number: Array.from({ length: 100000 }, (_, i) => [kana.slice(i % 7, i % 7 + 4), { position: i % 5, pattern: "" }, i % 3 ? [] : ["v5"], "語る"]),
  pattern: Array.from({ length: 100000 }, (_, i) => [kana.slice(i % 7, i % 7 + 4), { position: 0, pattern: ["HLLL", "LHHL", "LHHHL", "LHHH"][i % 4] }, i % 3 ? [] : ["v5"], "語る"]),
  "two phrases": Array.from({ length: 100000 }, (_, i) => [kana.slice(i % 7, i % 7 + 4), { position: 0, pattern: ["HL.LH-", "HL.HL", "LH-.LH"][i % 3] }, i % 3 ? [] : ["v5"], "語る"]),
};
for (const [name, calls] of Object.entries(inputs)) {
  const samples = { main: [], branch: [] };
  for (let r = 0; r < 41; r++) for (const s of r % 2 ? ["branch", "main"] : ["main", "branch"]) {
    const t = process.hrtime.bigint(); for (const c of calls) sides[s].pitchAccentCategory(...c);
    if (r > 9) samples[s].push(Number(process.hrtime.bigint() - t) / calls.length);
  }
  for (const s in samples) console.log(name, s, samples[s].sort((x, y) => x - y)[15].toFixed(0), "ns");
}
