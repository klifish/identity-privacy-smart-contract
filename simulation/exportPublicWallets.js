// Write the public part of the simulation wallet files: everything except privateKey and secret.
//
// The full files hold the simulated users' private keys and secrets, so they stay local (gitignored).
// The analysis and evaluation scripts only need the public part (which addresses belong to which
// user), so they read the *.public.json copies, which are tracked. Run this after a simulation step
// changed a wallet file:
//
//   node simulation/exportPublicWallets.js
const fs = require("fs");
const path = require("path");

const FILES = [
    "wallets.json",
    "wallets_with_shuffling.json",
    "accountShuffling/role_merged_wallets.json",
];
const PRIVATE_FIELDS = new Set(["privateKey", "secret"]);

// Drop private fields at any depth; keep everything else, including array order (= user index).
const strip = (value) => Array.isArray(value)
    ? value.map(strip)
    : value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value)
            .filter(([key]) => !PRIVATE_FIELDS.has(key))
            .map(([key, v]) => [key, strip(v)]))
        : value;

for (const file of FILES) {
    const source = path.join(__dirname, file);
    if (!fs.existsSync(source)) {
        console.log(`skip ${file}: not found`);
        continue;
    }
    const target = source.replace(/\.json$/, ".public.json");
    const publicData = strip(JSON.parse(fs.readFileSync(source, "utf8")));
    fs.writeFileSync(target, JSON.stringify(publicData, null, 2) + "\n");
    console.log(`wrote ${path.relative(__dirname, target)}`);
}
