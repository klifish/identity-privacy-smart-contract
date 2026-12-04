/**
 * Deployment Module (operator side)
 *
 * Deploys the whole system with one call, records every address as soon as it exists, and checks
 * the wiring afterwards. A recorded contract that has code on chain is not deployed again, so a run
 * that failed half way can simply be repeated.
 * @module deploy
 */

const { ethers } = require('ethers');
const circomlibjs = require('circomlibjs');
const { ZKPClient } = require('./zkp');

// ERC-4337 v0.7 EntryPoint (same address on every chain where it is deployed)
const ENTRY_POINT_V07 = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
// Must equal the depth of circuits/register.circom (Register(20))
const DEFAULT_MERKLE_TREE_LEVELS = 20;

// Where each contract's Hardhat artifact lives, relative to the artifacts directory
const ARTIFACT_PATHS = {
  RegisterGroth16Verifier: 'contracts/RegisterGroth16Verifier.sol/RegisterGroth16Verifier.json',
  CommitmentGroth16Verifier: 'contracts/CommitmentGroth16Verifier.sol/CommitmentGroth16Verifier.json',
  MerkleRegistry: 'contracts/MerkleRegistry.sol/MerkleRegistry.json',
  MyAccountFactory: 'contracts/MyAccountFactory.sol/MyAccountFactory.json',
  MyAccount: 'contracts/MyAccount.sol/MyAccount.json',
  RunnerFactory: 'contracts/RunnerFactory.sol/RunnerFactory.json',
  Runner: 'contracts/Runner.sol/Runner.json',
  UserData: 'contracts/simulation/UserData.sol/UserData.json',
  VerifyingPaymaster: '@account-abstraction/contracts/samples/VerifyingPaymaster.sol/VerifyingPaymaster.json',
  EntryPoint: '@account-abstraction/contracts/core/EntryPoint.sol/EntryPoint.json',
};

const VERIFIER_ABI = [
  'function verifyProof(uint[2] _pA, uint[2][2] _pB, uint[2] _pC, uint[2] _pubSignals) view returns (bool)',
];

/**
 * Read contract artifacts from a Hardhat artifacts directory (Node.js only).
 * @param {string} dir - e.g. <repo>/artifacts (run `npx hardhat compile` first)
 * @returns {Function} name => { abi, bytecode, deployedBytecode }
 */
function artifactsFromDir(dir) {
  const fs = require('fs');
  const path = require('path');
  return (name) => {
    const relative = ARTIFACT_PATHS[name];
    if (!relative) throw new Error(`No artifact path known for ${name}`);
    const file = path.join(dir, relative);
    if (!fs.existsSync(file)) throw new Error(`Artifact not found: ${file} (run npx hardhat compile)`);
    const { abi, bytecode, deployedBytecode } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { abi, bytecode, deployedBytecode };
  };
}

/**
 * Code hash of every UserData instance. UserData has no immutables, so its runtime code, and the
 * EXTCODEHASH the Runner allowlist checks, is the same for all instances.
 */
function userDataCodehash(artifacts) {
  return ethers.keccak256(artifacts('UserData').deployedBytecode);
}

/**
 * Deploy the whole system, or finish a deployment recorded earlier, then check its wiring.
 *
 * Contracts and configuration:
 *   Hasher (MiMC), RegisterVerifier, CommitmentVerifier, Registry (owner: operator),
 *   EntryPoint (the v0.7 one if the chain has it, else deployed), AccountFactory,
 *   RunnerFactory (admin: operator) and one Runner, VerifyingPaymaster (signer: operator) with
 *   its EntryPoint deposit, and the Runner allowlist (UserData by code hash, plus allowTargets).
 *
 * @param {ethers.Signer} signer - the operator: registry owner, RunnerFactory admin, paymaster signer
 * @param {Object} options
 * @param {Function} options.artifacts - name => { abi, bytecode, deployedBytecode } (see artifactsFromDir)
 * @param {Object} [options.record] - an earlier record to continue from
 * @param {Function} [options.save] - called with the record after every step
 * @param {bigint} [options.paymasterDeposit=0n] - EntryPoint deposit the paymaster should hold at least
 * @param {Object} [options.allowTargets] - { name: address } of fixed contracts members may call through the Runner
 * @param {number} [options.merkleTreeLevels=20]
 * @param {Function} [options.log]
 * @returns {Promise<Object>} the record
 */
async function deploySystem(signer, options = {}) {
  const {
    artifacts,
    save = () => {},
    log = () => {},
    paymasterDeposit = 0n,
    allowTargets = {},
    merkleTreeLevels = DEFAULT_MERKLE_TREE_LEVELS,
  } = options;
  if (typeof artifacts !== 'function') throw new Error('options.artifacts is required (see artifactsFromDir)');

  const provider = signer.provider;
  const operator = await signer.getAddress();
  const { chainId } = await provider.getNetwork();

  const record = options.record ? JSON.parse(JSON.stringify(options.record)) : {};
  if (record.chainId !== undefined && BigInt(record.chainId) !== chainId) {
    throw new Error(`The record is for chain ${record.chainId}, the signer is on chain ${chainId}`);
  }
  if (record.operator && record.operator.toLowerCase() !== operator.toLowerCase()) {
    throw new Error(`The record was deployed by ${record.operator}; continue with that operator or start a new record`);
  }
  Object.assign(record, { chainId: Number(chainId), operator, merkleTreeLevels });
  record.contracts = record.contracts || {};
  record.runnerAllowlist = record.runnerAllowlist || { codehashes: {}, targets: {} };
  const c = record.contracts;

  const hasCode = async (address) => Boolean(address) && (await provider.getCode(address)) !== '0x';
  const noteBlock = (blockNumber) => {
    if (record.startBlock === undefined || blockNumber < record.startBlock) record.startBlock = blockNumber;
  };
  const deployContract = async (key, { abi, bytecode }, args = []) => {
    if (await hasCode(c[key])) {
      log(`${key}: ${c[key]} (already deployed)`);
      return;
    }
    const contract = await new ethers.ContractFactory(abi, bytecode, signer).deploy(...args);
    const receipt = await contract.deploymentTransaction().wait();
    c[key] = await contract.getAddress();
    noteBlock(receipt.blockNumber);
    if (!record.deployedAt) record.deployedAt = new Date().toISOString();
    save(record);
    log(`${key}: ${c[key]}`);
  };
  const at = (name, address) => new ethers.Contract(address, artifacts(name).abi, signer);

  // 1-3: hasher, verifiers, registry
  await deployContract('Hasher', {
    abi: circomlibjs.mimcSpongecontract.abi,
    bytecode: circomlibjs.mimcSpongecontract.createCode('mimcsponge', 220),
  });
  await deployContract('RegisterVerifier', artifacts('RegisterGroth16Verifier'));
  await deployContract('CommitmentVerifier', artifacts('CommitmentGroth16Verifier'));
  await deployContract('Registry', artifacts('MerkleRegistry'), [merkleTreeLevels, c.Hasher, c.RegisterVerifier]);

  // 4: EntryPoint
  if (!(await hasCode(c.EntryPoint))) {
    if (await hasCode(ENTRY_POINT_V07)) {
      c.EntryPoint = ENTRY_POINT_V07;
      save(record);
      log(`EntryPoint: ${c.EntryPoint} (the chain's v0.7 EntryPoint)`);
    } else {
      delete c.EntryPoint;
      await deployContract('EntryPoint', artifacts('EntryPoint')); // local chains
    }
  } else {
    log(`EntryPoint: ${c.EntryPoint} (already deployed)`);
  }

  // 5-6: factories and the shared Runner
  await deployContract('AccountFactory', artifacts('MyAccountFactory'), [c.EntryPoint, c.CommitmentVerifier, 0]);
  await deployContract('RunnerFactory', artifacts('RunnerFactory'), [c.EntryPoint, c.Registry]);
  const runnerFactory = at('RunnerFactory', c.RunnerFactory);
  if (!(Array.isArray(c.Runner) && (await hasCode(c.Runner[0])))) {
    const receipt = await (await runnerFactory.createRunner()).wait();
    const created = receipt.logs
      .map((entry) => { try { return runnerFactory.interface.parseLog(entry); } catch { return null; } })
      .find((event) => event && event.name === 'RunnerCreated');
    c.Runner = [created.args.runnerAddress];
    noteBlock(receipt.blockNumber);
    save(record);
    log(`Runner: ${c.Runner[0]}`);
  } else {
    log(`Runner: ${c.Runner[0]} (already deployed)`);
  }

  // 7: paymaster and its deposit
  await deployContract('VerifyingPaymaster', artifacts('VerifyingPaymaster'), [c.EntryPoint, operator]);
  const entryPoint = at('EntryPoint', c.EntryPoint);
  const deposit = await entryPoint.balanceOf(c.VerifyingPaymaster);
  if (deposit < paymasterDeposit) {
    const paymaster = at('VerifyingPaymaster', c.VerifyingPaymaster);
    await (await paymaster.deposit({ value: paymasterDeposit - deposit })).wait();
    log(`VerifyingPaymaster deposit: ${ethers.formatEther(paymasterDeposit)}`);
  }

  // 8: Runner allowlist
  const runner = at('Runner', c.Runner[0]);
  const codehash = userDataCodehash(artifacts);
  if (!(await runner.allowedCodehashes(codehash))) {
    await (await runnerFactory.allowRunnerCodehash(c.Runner[0], codehash, true)).wait();
  }
  record.runnerAllowlist.codehashes.UserData = codehash;
  for (const [name, target] of Object.entries(allowTargets)) {
    if (!(await runner.allowedTargets(target))) {
      await (await runnerFactory.allowRunnerTarget(c.Runner[0], target, true)).wait();
    }
    record.runnerAllowlist.targets[name] = target;
  }
  save(record);

  // 9: wiring
  const problems = await checkDeployment(provider, record, artifacts);
  if (problems.length > 0) throw new Error(`Deployment check failed:\n- ${problems.join('\n- ')}`);
  log('Deployment check passed');
  return record;
}

/**
 * Check that the recorded contracts exist and point at each other as they should.
 * @returns {Promise<string[]>} problems found (empty if none)
 */
async function checkDeployment(provider, record, artifacts) {
  const c = record.contracts || {};
  const problems = [];
  const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
  const expect = (label, actual, wanted) => {
    if (!same(String(actual), String(wanted))) problems.push(`${label}: ${actual}, expected ${wanted}`);
  };
  const at = (name, address) => new ethers.Contract(address, artifacts(name).abi, provider);

  for (const key of ['Hasher', 'RegisterVerifier', 'CommitmentVerifier', 'Registry', 'EntryPoint', 'AccountFactory', 'RunnerFactory', 'VerifyingPaymaster']) {
    if (!c[key] || (await provider.getCode(c[key])) === '0x') problems.push(`${key}: no contract at ${c[key]}`);
  }
  const runnerAddress = Array.isArray(c.Runner) ? c.Runner[0] : undefined;
  if (!runnerAddress || (await provider.getCode(runnerAddress)) === '0x') problems.push(`Runner: no contract at ${runnerAddress}`);
  if (problems.length > 0) return problems;

  const registry = at('MerkleRegistry', c.Registry);
  expect('Registry.verifier', await registry.verifier(), c.RegisterVerifier);
  expect('Registry.hasher', await registry.hasher(), c.Hasher);
  expect('Registry.owner', await registry.owner(), record.operator);
  if (Number(await registry.levels()) !== record.merkleTreeLevels) problems.push(`Registry.levels: ${await registry.levels()}, expected ${record.merkleTreeLevels}`);

  const accountFactory = at('MyAccountFactory', c.AccountFactory);
  const accountImplementation = at('MyAccount', await accountFactory.accountImplementation());
  expect('MyAccount implementation entryPoint', await accountImplementation.entryPoint(), c.EntryPoint);

  const runnerFactory = at('RunnerFactory', c.RunnerFactory);
  expect('RunnerFactory.admin', await runnerFactory.admin(), record.operator);
  const runner = at('Runner', runnerAddress);
  expect('Runner.owner', await runner.owner(), c.RunnerFactory);
  expect('Runner.entryPoint', await runner.entryPoint(), c.EntryPoint);
  expect('Runner.registry', await runner.registry(), c.Registry);
  for (const [name, codehash] of Object.entries(record.runnerAllowlist?.codehashes || {})) {
    if (!(await runner.allowedCodehashes(codehash))) problems.push(`Runner allowlist: code hash of ${name} is not allowed`);
  }
  for (const [name, target] of Object.entries(record.runnerAllowlist?.targets || {})) {
    if (!(await runner.allowedTargets(target))) problems.push(`Runner allowlist: ${name} (${target}) is not allowed`);
  }

  const paymaster = at('VerifyingPaymaster', c.VerifyingPaymaster);
  expect('VerifyingPaymaster.verifyingSigner', await paymaster.verifyingSigner(), record.operator);
  expect('VerifyingPaymaster.entryPoint', await paymaster.entryPoint(), c.EntryPoint);
  return problems;
}

/**
 * Check that proofs made with the local circuit artifacts pass the deployed verifiers, i.e. that
 * the artifacts users need are the ones the verifiers were exported from.
 * @param {ethers.Provider} provider
 * @param {Object} record - deployment record
 * @param {Object} zkpConfig - ZKPClient config, e.g. { circuitsPath }
 * @returns {Promise<string[]>} problems found (empty if none)
 */
async function checkCircuitArtifacts(provider, record, zkpConfig) {
  const zkp = new ZKPClient(zkpConfig);
  const problems = [];
  const verify = async (address, { pA, pB, pC, pubSignals }) =>
    new ethers.Contract(address, VERIFIER_ABI, provider).verifyProof(pA, pB, pC, pubSignals);

  // Any field elements will do: these proofs only go to the verifiers.
  const commitment = await zkp.generateCommitmentProof(1n, { message: 1n });
  if (!(await verify(record.contracts.CommitmentVerifier, commitment.proofComponents))) {
    problems.push('CommitmentVerifier rejects a proof made with the local commitment artifacts');
  }
  const leaf = await zkp.calculateLeaf(1n, 2n);
  const registration = await zkp.generateRegistrationProof({ secret: 1n, nullifier: 2n, leaves: [leaf], message: 1n });
  if (!(await verify(record.contracts.RegisterVerifier, registration.proofComponents))) {
    problems.push('RegisterVerifier rejects a proof made with the local register artifacts');
  }
  return problems;
}

/**
 * sha256 of the circuit files users need to make proofs for this deployment (Node.js only).
 * @param {string} circuitsPath - build/circuits
 * @returns {Object} { relativePath: sha256 }
 */
function circuitArtifactHashes(circuitsPath) {
  const fs = require('fs');
  const path = require('path');
  const crypto = require('crypto');
  const files = [
    'register_js/register.wasm', 'register_final.zkey', 'register_vk.json',
    'commitment_js/commitment.wasm', 'commitment_final.zkey', 'commitment_vk.json',
  ];
  return Object.fromEntries(files.map((file) => [
    file,
    crypto.createHash('sha256').update(fs.readFileSync(path.join(circuitsPath, file))).digest('hex'),
  ]));
}

module.exports = {
  ENTRY_POINT_V07,
  ARTIFACT_PATHS,
  artifactsFromDir,
  userDataCodehash,
  deploySystem,
  checkDeployment,
  checkCircuitArtifacts,
  circuitArtifactHashes,
};
