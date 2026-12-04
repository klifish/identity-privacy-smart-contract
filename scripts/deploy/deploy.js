/**
 * Deploy the whole system, or finish an earlier run, and write deployments/<network>.json.
 *
 *   npm run deploy:local                       # hardhat node on localhost
 *   PAYMASTER_DEPOSIT=5 npm run deploy:amoy    # Polygon Amoy, operator key from PRIVATE_KEY in .env
 *
 * PAYMASTER_DEPOSIT (in ETH / POL, default 0) is the EntryPoint deposit the paymaster should hold.
 * Running it again with a record in place deploys nothing that already exists.
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const hre = require('hardhat');
const {
  deploySystem,
  artifactsFromDir,
  checkCircuitArtifacts,
  circuitArtifactHashes,
} = require('../../src/deploy');
const { operatorSigner } = require('./operator');

const ROOT = path.join(__dirname, '..', '..');
const NETWORK_NAMES = { polygonAmoy: 'amoy' };

function gitCommit() {
  try {
    const commit = execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim();
    const dirty = execSync('git status --porcelain --untracked-files=no', { cwd: ROOT }).toString().trim() !== '';
    return dirty ? `${commit}+uncommitted changes` : commit;
  } catch {
    return 'unknown';
  }
}

async function main() {
  const network = NETWORK_NAMES[hre.network.name] || hre.network.name;
  const file = path.join(ROOT, 'deployments', `${network}.json`);
  const circuitsPath = path.join(ROOT, 'build', 'circuits');
  const save = (record) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
  };

  const earlier = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const circuits = circuitArtifactHashes(circuitsPath);
  if (earlier && earlier.circuits && JSON.stringify(earlier.circuits) !== JSON.stringify(circuits)) {
    throw new Error(
      `build/circuits differs from the artifacts recorded in ${file}: the deployed verifiers only accept ` +
      'proofs made with the recorded artifacts. Restore them, or move the record away to deploy anew.'
    );
  }
  const record = earlier || { network, gitCommit: gitCommit() };
  record.circuits = circuits;

  const signer = await operatorSigner(hre);
  console.log(`Network ${network}, operator ${await signer.getAddress()}`);
  const result = await deploySystem(signer, {
    artifacts: artifactsFromDir(hre.config.paths.artifacts),
    record,
    save,
    log: (line) => console.log(`  ${line}`),
    paymasterDeposit: hre.ethers.parseEther(process.env.PAYMASTER_DEPOSIT || '0'),
  });

  const problems = await checkCircuitArtifacts(hre.ethers.provider, result, { circuitsPath });
  if (problems.length > 0) throw new Error(`Circuit check failed:\n- ${problems.join('\n- ')}`);
  console.log('  Proofs made with build/circuits pass the deployed verifiers');
  save(result);
  console.log(`Record: ${path.relative(ROOT, file)}`);
}

// Exit explicitly: the proof check leaves snarkjs worker threads that keep the process alive.
main().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
