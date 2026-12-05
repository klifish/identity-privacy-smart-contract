/**
 * Copies what the SDK needs of the compiled contracts into src/artifacts, so that the package
 * carries it: the ABI and bytecode of UserData, which members deploy through the Runner (see
 * MemberClient.createUserData). Run it after `npx hardhat compile`:
 *
 *   npm run sdk:artifacts
 *
 * test/sdk/member.test.js checks that the copy equals the compiled contract, and that its code hash
 * is the one deployments/amoy.json allows on the Runner. Contracts that are deployed must not
 * change, so neither should the copy.
 */
const fs = require('fs');
const path = require('path');
const { artifactsFromDir, ARTIFACT_PATHS } = require('../src/deploy');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'src', 'artifacts');
const SHIPPED = ['UserData'];

const artifacts = artifactsFromDir(path.join(ROOT, 'artifacts'));
fs.mkdirSync(OUT, { recursive: true });
for (const name of SHIPPED) {
  const { abi, bytecode, deployedBytecode } = artifacts(name);
  const sourceName = path.posix.dirname(ARTIFACT_PATHS[name]);
  const file = path.join(OUT, `${name}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ contractName: name, sourceName, abi, bytecode, deployedBytecode }, null, 2)}\n`);
  console.log(`Wrote ${path.relative(ROOT, file)}`);
}
