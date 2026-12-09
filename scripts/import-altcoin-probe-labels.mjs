import { importProbeLabels, mapSeedLabel, openProbeLabelDb } from "../src/lib/altcoin-probe-labels.ts";

const brian = "https://raw.githubusercontent.com/brianleect/etherscan-labels/923aba72c7e2d0682f7ae6194b6140bd90668dc9";
const daws = "https://raw.githubusercontent.com/dawsbot/eth-labels/d9b21aefeded56f7fce7208d6fa173d128526c1b";
const chains = { 1: "ethereum", 56: "bsc", 8453: "base" };

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Label download HTTP ${response.status}: ${url}`);
  return response.json();
}

const [ethereum, bsc, accounts] = await Promise.all([
  download(`${brian}/data/etherscan/combined/combinedAccountLabels.json`),
  download(`${brian}/data/bscscan/combined/combinedAccountLabels.json`),
  download(`${daws}/data/json/accounts.json`),
]);
const labels = new Map();
function add(chain, address, name, categories) {
  const entry = mapSeedLabel(chain, address, name, categories);
  if (entry) labels.set(`${chain}:${entry.address}`, entry);
}
for (const [chain, data] of [["ethereum", ethereum], ["bsc", bsc]]) {
  for (const [address, { name, labels: categories }] of Object.entries(data)) {
    add(chain, address, name, categories);
  }
}
for (const { address, chainId, nameTag, label } of accounts) {
  const chain = chains[chainId];
  if (chain) add(chain, address, nameTag, [label]);
}

const db = openProbeLabelDb(process.argv[2]);
try {
  const count = importProbeLabels(db, labels.values());
  const byChain = { ethereum: 0, bsc: 0, base: 0 };
  for (const { chain } of labels.values()) byChain[chain]++;
  console.log(JSON.stringify({ imported: count, byChain }));
} finally {
  db.close();
}
