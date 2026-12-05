/**
 * Smoke test of a deployment, used through the SDK the way an application uses it: the operator
 * (OperatorClient) registers a new member, and the member (MemberClient) creates a UserData
 * through the shared Runner and then updates it. The operator sponsors both operations with its
 * VerifyingPaymaster, pre-verifies the member's proofs and submits the operations: on a public
 * network through an ERC-4337 bundler, which also applies the ERC-7562 validation rules.
 *
 *   npm run smoke:amoy     # bundler: BUNDLER_URL, else the network's RPC URL (Alchemy serves both)
 *   npm run smoke:local    # local node: no bundler, the operator calls handleOps itself
 *
 * Each run registers one more member (its secret is thrown away at the end) and costs the
 * operator a registration and two preVerifySignature transactions, and the paymaster two
 * operations.
 */
const path = require('path');
const hre = require('hardhat');
const { OperatorClient } = require('../../src/operator');
const { MemberClient } = require('../../src/member');
const { generateSecret } = require('../../src/secret');
const { circuitArtifactHashes } = require('../../src/deploy');
const { operatorSigner, LOCAL_NETWORKS } = require('./operator');

const { ethers } = hre;
const ROOT = path.join(__dirname, '..', '..');
const CIRCUITS = path.join(ROOT, 'build', 'circuits');
const NETWORK_NAMES = { polygonAmoy: 'amoy' };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pol = (wei) => `${ethers.formatEther(wei)} POL`;

// The bundler must serve the deployment's EntryPoint
async function checkBundler(url, entryPoint) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_supportedEntryPoints', params: [] }),
  });
  const { result, error } = await response.json();
  if (error) throw new Error(`eth_supportedEntryPoints: ${error.message}`);
  if (!result.map((address) => address.toLowerCase()).includes(entryPoint.toLowerCase())) {
    throw new Error(`The bundler does not support EntryPoint ${entryPoint}`);
  }
}

function report(label, result) {
  console.log(`${label}\n   userOpHash ${result.userOpHash}`);
  console.log(`   preVerifySignature tx ${result.preVerifyTransactionHash}\n   bundle tx ${result.transactionHash}`);
  console.log(`   gas used ${result.actualGasUsed}, paid by the paymaster ${pol(result.actualGasCost)}`);
}

async function main() {
  const network = NETWORK_NAMES[hre.network.name] || hre.network.name;
  const record = require(path.join(ROOT, 'deployments', `${network}.json`));
  const signer = await operatorSigner(hre);
  if (signer.address.toLowerCase() !== record.operator.toLowerCase()) {
    throw new Error(`The deployment's operator is ${record.operator}, the configured key is ${signer.address}`);
  }
  if (JSON.stringify(circuitArtifactHashes(CIRCUITS)) !== JSON.stringify(record.circuits)) {
    throw new Error('build/circuits differs from the circuit files recorded for this deployment');
  }
  const local = LOCAL_NETWORKS.includes(hre.network.name) && !process.env.BUNDLER_URL;
  const bundlerUrl = local ? undefined : process.env.BUNDLER_URL || hre.network.config.url;
  if (bundlerUrl) await checkBundler(bundlerUrl, record.contracts.EntryPoint);
  console.log(`Network ${network}, operator ${signer.address}, ${bundlerUrl ? 'through the bundler' : 'handleOps by the operator (no bundler)'}`);

  const operator = new OperatorClient({ signer, deployment: record, bundlerUrl });
  const { provider } = signer;
  const { runner } = operator.addresses;
  const { entryPoint } = operator.contracts;
  const depositBefore = await operator.getPaymasterDeposit();
  const runnerBefore = { balance: await provider.getBalance(runner), deposit: await entryPoint.balanceOf(runner) };

  // 1. a new member, registered by the operator; only this run knows the secret
  const member = new MemberClient({ secret: generateSecret(), operator, provider, deployment: record, circuitsPath: CIRCUITS });
  const registration = await operator.registerMember(await member.getLeaf());
  console.log(`1. Registered a new member (tx ${registration.transactionHash})`);
  for (let attempt = 1; !(await member.isRegistered()); attempt++) {
    // the member reads the leaves through its provider, whose node may lag behind
    if (attempt >= 10) throw new Error('The new leaf does not show up in the registry events');
    await sleep(2000);
  }
  console.log(`   ${(await member.getLeaves()).length} member(s) in the registry`);

  // 2. the member creates a UserData through the Runner
  const created = await member.createUserData('first');
  report('2. Created a UserData through the Runner', created);
  console.log(`   UserData ${created.address}`);

  // 3. and updates it: the Runner allows the call by the UserData's code hash, and the commitment
  // proof authorizes the update
  const updated = await member.updateUserData(created.address, 'second');
  report('3. Updated the UserData through the Runner', updated);
  const userData = new ethers.Contract(created.address, ['function read() external view returns (string)'], provider);
  if ((await userData.read()) !== 'second') throw new Error('UserData.read() did not return the update');

  // the paymaster paid, the Runner did not
  const runnerAfter = { balance: await provider.getBalance(runner), deposit: await entryPoint.balanceOf(runner) };
  if (runnerAfter.balance !== runnerBefore.balance || runnerAfter.deposit !== runnerBefore.deposit) {
    throw new Error('The Runner paid for an operation');
  }
  const depositAfter = await operator.getPaymasterDeposit();
  console.log(`Smoke test passed. Paymaster deposit ${pol(depositBefore)} -> ${pol(depositAfter)}; the Runner paid nothing.`);
}

// Exit explicitly: snarkjs worker threads keep the process alive.
main().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
