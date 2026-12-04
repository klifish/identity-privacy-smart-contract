/**
 * Smoke test of a deployment, used the way an application uses it: a new member deploys a
 * UserData through the shared Runner and then updates it. Both UserOperations are sponsored by
 * the VerifyingPaymaster, authorized by the member's registration proof (pre-verified by the
 * operator) and, on a public network, submitted through an ERC-4337 bundler, which also applies
 * the ERC-7562 validation rules.
 *
 *   npm run smoke:amoy     # bundler: BUNDLER_URL, else the network's RPC URL (Alchemy serves both)
 *   npm run smoke:local    # local node: no bundler, the operator calls handleOps itself
 *
 * Each run registers one more member (its secret is thrown away at the end) and costs the
 * operator a registration and two preVerifySignature transactions, and the paymaster two
 * operations.
 */
const path = require('path');
const crypto = require('crypto');
const hre = require('hardhat');
const { ZKPClient, messageFromHash } = require('../../src/zkp');
const { computePedersenHash } = require('../../src/utils');
const { randomNonceKey } = require('../../src/userOp');
const { artifactsFromDir, circuitArtifactHashes } = require('../../src/deploy');
const { operatorSigner, LOCAL_NETWORKS } = require('./operator');

const { ethers } = hre;
const ROOT = path.join(__dirname, '..', '..');
const CIRCUITS = path.join(ROOT, 'build', 'circuits');
const NETWORK_NAMES = { polygonAmoy: 'amoy' };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pol = (wei) => `${ethers.formatEther(wei)} POL`;

// A secret only this run knows: UTF-8 (not hex-looking), short enough that secret + "UserData"
// fits the 32 bytes of the commitment input.
function newMemberSecret() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return 'smoke-' + Array.from(crypto.randomBytes(16), (byte) => alphabet[byte % alphabet.length]).join('');
}

function bundlerClient(url) {
  let id = 0;
  return async (method, params) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const body = await response.json();
    if (body.error) {
      const data = body.error.data ? ` ${JSON.stringify(body.error.data)}` : '';
      throw new Error(`${method}: ${body.error.message}${data}`);
    }
    return body.result;
  };
}

// The UserOperation is kept unpacked (v0.7 RPC fields); the EntryPoint takes the packed form.
const quantity = (value) => ethers.toQuantity(value);
function toRpc(op) {
  const rpc = { sender: op.sender, nonce: quantity(op.nonce), callData: op.callData, signature: op.signature };
  for (const key of ['callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas', 'maxPriorityFeePerGas',
    'paymasterVerificationGasLimit', 'paymasterPostOpGasLimit']) {
    if (op[key] !== undefined) rpc[key] = quantity(op[key]);
  }
  if (op.paymaster) Object.assign(rpc, { paymaster: op.paymaster, paymasterData: op.paymasterData });
  return rpc;
}
function pack(op) {
  return {
    sender: op.sender,
    nonce: op.nonce,
    initCode: '0x',
    callData: op.callData,
    accountGasLimits: ethers.concat([ethers.toBeHex(op.verificationGasLimit, 16), ethers.toBeHex(op.callGasLimit, 16)]),
    preVerificationGas: op.preVerificationGas,
    gasFees: ethers.concat([ethers.toBeHex(op.maxPriorityFeePerGas, 16), ethers.toBeHex(op.maxFeePerGas, 16)]),
    paymasterAndData: ethers.concat([
      op.paymaster,
      ethers.toBeHex(op.paymasterVerificationGasLimit, 16),
      ethers.toBeHex(op.paymasterPostOpGasLimit, 16),
      op.paymasterData,
    ]),
    signature: op.signature,
  };
}

async function main() {
  const network = NETWORK_NAMES[hre.network.name] || hre.network.name;
  const record = require(path.join(ROOT, 'deployments', `${network}.json`));
  const c = record.contracts;
  const operator = await operatorSigner(hre);
  if (operator.address.toLowerCase() !== record.operator.toLowerCase()) {
    throw new Error(`The deployment's operator is ${record.operator}, the configured key is ${operator.address}`);
  }
  if (JSON.stringify(circuitArtifactHashes(CIRCUITS)) !== JSON.stringify(record.circuits)) {
    throw new Error('build/circuits differs from the circuit files recorded for this deployment');
  }
  const local = LOCAL_NETWORKS.includes(hre.network.name) && !process.env.BUNDLER_URL;
  const bundler = local ? null : bundlerClient(process.env.BUNDLER_URL || hre.network.config.url);
  if (bundler) {
    const supported = await bundler('eth_supportedEntryPoints', []);
    if (!supported.map((a) => a.toLowerCase()).includes(c.EntryPoint.toLowerCase())) {
      throw new Error(`The bundler does not support EntryPoint ${c.EntryPoint}`);
    }
  }
  console.log(`Network ${network}, operator ${operator.address}, ${bundler ? 'through the bundler' : 'handleOps by the operator (no bundler)'}`);

  const artifacts = artifactsFromDir(hre.config.paths.artifacts);
  const at = (name, address) => new ethers.Contract(address, artifacts(name).abi, operator);
  const entryPoint = at('EntryPoint', c.EntryPoint);
  const registry = at('MerkleRegistry', c.Registry);
  const runner = at('Runner', c.Runner[0]);
  const paymaster = at('VerifyingPaymaster', c.VerifyingPaymaster);
  const zkp = new ZKPClient({ circuitsPath: CIRCUITS });
  const depositBefore = await entryPoint.balanceOf(c.VerifyingPaymaster);
  const runnerBefore = { balance: await ethers.provider.getBalance(c.Runner[0]), deposit: await entryPoint.balanceOf(c.Runner[0]) };

  // 1. a new member, registered by the operator
  const secret = newMemberSecret();
  const nullifier = BigInt(ethers.hexlify(crypto.randomBytes(31)));
  const leaf = await zkp.calculateLeaf(secret, nullifier);
  const registration = await (await registry.registerUser(leaf)).wait();
  console.log(`1. Registered a new member (tx ${registration.hash})`);
  let leaves = [];
  for (let attempt = 0; attempt < 10 && !leaves.includes(leaf); attempt++) {
    if (attempt > 0) await sleep(2000);
    const events = await registry.queryFilter(registry.filters.UserRegistered(), record.startBlock);
    leaves = events.sort((a, b) => Number(a.args.index) - Number(b.args.index)).map((event) => BigInt(event.args.leaf));
  }
  if (!leaves.includes(leaf)) throw new Error('The new leaf does not show up in the registry events');
  console.log(`   ${leaves.length} member(s) in the registry`);

  // Gas limits and fees: from the bundler's estimate, or fixed on a local node.
  async function gasFor(op, callGasLocal) {
    const block = await ethers.provider.getBlock('latest');
    if (!bundler) {
      const maxPriorityFeePerGas = ethers.parseUnits('1', 'gwei');
      return {
        verificationGasLimit: 1_000_000n, callGasLimit: callGasLocal, preVerificationGas: 100_000n,
        paymasterVerificationGasLimit: 100_000n, paymasterPostOpGasLimit: 0n,
        maxPriorityFeePerGas, maxFeePerGas: block.baseFeePerGas * 2n + maxPriorityFeePerGas,
      };
    }
    const maxPriorityFeePerGas = (BigInt(await bundler('rundler_maxPriorityFeePerGas', [])) * 110n) / 100n;
    const maxFeePerGas = block.baseFeePerGas * 2n + maxPriorityFeePerGas;
    // The paymaster signature does not matter for the estimate, only its length (any valid
    // ECDSA signature: a wrong signer makes validation fail without reverting).
    const timeRange = ethers.AbiCoder.defaultAbiCoder().encode(['uint48', 'uint48'], [0, 0]);
    const dummy = { ...op, maxFeePerGas, maxPriorityFeePerGas, paymasterPostOpGasLimit: 0n,
      paymasterData: ethers.concat([timeRange, await operator.signMessage('gas estimate')]) };
    const estimate = await bundler('eth_estimateUserOperationGas', [toRpc(dummy), c.EntryPoint]);
    return {
      // The estimate runs validation before preVerifySignature, which takes the shorter path
      // (not verified yet); the verified path also checks the fee rule and the allowlist.
      verificationGasLimit: BigInt(estimate.verificationGasLimit) + 50_000n,
      callGasLimit: (BigInt(estimate.callGasLimit) * 120n) / 100n,
      preVerificationGas: (BigInt(estimate.preVerificationGas) * 110n) / 100n,
      paymasterVerificationGasLimit: (BigInt(estimate.paymasterVerificationGasLimit || 100_000n) * 120n) / 100n,
      paymasterPostOpGasLimit: 0n,
      maxPriorityFeePerGas,
      maxFeePerGas,
    };
  }

  // Sponsor, prove membership for this operation, pre-verify, submit, and wait for the result.
  async function runOperation(label, dest, func, callGasLocal) {
    let op = {
      sender: c.Runner[0],
      nonce: await entryPoint.getNonce(c.Runner[0], randomNonceKey()),
      callData: runner.interface.encodeFunctionData('execute', [dest, 0, func]),
      paymaster: c.VerifyingPaymaster,
      signature: '0x', // the Runner checks the pre-verified proof, not this field
    };
    op = { ...op, ...(await gasFor(op, callGasLocal)) };

    const validUntil = (await ethers.provider.getBlock('latest')).timestamp + 3600;
    const timeRange = ethers.AbiCoder.defaultAbiCoder().encode(['uint48', 'uint48'], [validUntil, 0]);
    const hashed = pack({ ...op, paymasterData: timeRange });
    const paymasterHash = await paymaster.getHash(hashed, validUntil, 0);
    op.paymasterData = ethers.concat([timeRange, await operator.signMessage(ethers.getBytes(paymasterHash))]);

    const packed = pack(op);
    const userOpHash = await entryPoint.getUserOpHash(packed);
    const { proof } = await zkp.generateRegistrationProof({ secret, nullifier, leaves, message: messageFromHash(userOpHash) });
    const preVerified = await (await runner.preVerifySignature(proof, userOpHash)).wait();

    let result;
    if (!bundler) {
      const receipt = await (await entryPoint.handleOps([packed], operator.address)).wait();
      const event = receipt.logs.map((log) => { try { return entryPoint.interface.parseLog(log); } catch { return null; } })
        .find((parsed) => parsed && parsed.name === 'UserOperationEvent');
      result = { success: event.args.success, actualGasUsed: event.args.actualGasUsed, actualGasCost: event.args.actualGasCost,
        transactionHash: receipt.hash, logs: receipt.logs };
    } else {
      let sentHash;
      for (let attempt = 1; !sentHash; attempt++) {
        try {
          sentHash = await bundler('eth_sendUserOperation', [toRpc(op), c.EntryPoint]);
        } catch (error) {
          // the bundler's node may not have the preVerifySignature block yet
          if (!/AA24/.test(error.message) || attempt >= 5) throw error;
          await sleep(3000);
        }
      }
      if (sentHash.toLowerCase() !== userOpHash.toLowerCase()) throw new Error(`The bundler returned ${sentHash}, expected ${userOpHash}`);
      let receipt = null;
      for (let attempt = 0; attempt < 60 && !receipt; attempt++) {
        await sleep(3000);
        receipt = await bundler('eth_getUserOperationReceipt', [userOpHash]);
      }
      if (!receipt) throw new Error(`No receipt for ${userOpHash} after 3 minutes`);
      result = { success: receipt.success, actualGasUsed: BigInt(receipt.actualGasUsed), actualGasCost: BigInt(receipt.actualGasCost),
        transactionHash: receipt.receipt.transactionHash, logs: receipt.logs, reason: receipt.reason };
    }
    if (!result.success) throw new Error(`${label}: the operation failed in execution ${result.reason || ''}`);
    console.log(`${label}\n   userOpHash ${userOpHash}\n   preVerifySignature tx ${preVerified.hash}\n   bundle tx ${result.transactionHash}`);
    console.log(`   gas: limits verification ${op.verificationGasLimit}, call ${op.callGasLimit}, paymaster ${op.paymasterVerificationGasLimit}, preVerification ${op.preVerificationGas}; used ${result.actualGasUsed}, paid by the paymaster ${pol(result.actualGasCost)}`);
    return result;
  }

  // 2. deploy a UserData through the Runner
  const userDataArtifact = artifacts('UserData');
  const commitment = await computePedersenHash(secret + 'UserData');
  const initCode = (await new ethers.ContractFactory(userDataArtifact.abi, userDataArtifact.bytecode)
    .getDeployTransaction(c.CommitmentVerifier, commitment, 'first')).data;
  const deployed = await runOperation('2. Deployed a UserData through the Runner', ethers.ZeroAddress, initCode, 3_000_000n);
  const event = deployed.logs.map((log) => { try { return runner.interface.parseLog(log); } catch { return null; } })
    .find((parsed) => parsed && parsed.name === 'ContractDeployed');
  const userData = at('UserData', event.args.newContract);
  console.log(`   UserData ${await userData.getAddress()}`);
  const codehash = ethers.keccak256(await ethers.provider.getCode(await userData.getAddress()));
  if (codehash !== record.runnerAllowlist.codehashes.UserData) throw new Error(`UserData code hash ${codehash} is not the allowlisted one`);

  // 3. update it: allowed because of its code hash, authorized by the commitment proof
  const { proof } = await zkp.generateCommitmentProof(secret, { domain: 'UserData', message: await userData.updateMessage('second') });
  await runOperation('3. Updated the UserData through the Runner', await userData.getAddress(),
    userData.interface.encodeFunctionData('update', ['second', proof]), 1_000_000n);
  if ((await userData.read()) !== 'second') throw new Error('UserData.read() did not return the update');

  // the paymaster paid, the Runner did not
  const runnerAfter = { balance: await ethers.provider.getBalance(c.Runner[0]), deposit: await entryPoint.balanceOf(c.Runner[0]) };
  if (runnerAfter.balance !== runnerBefore.balance || runnerAfter.deposit !== runnerBefore.deposit) {
    throw new Error('The Runner paid for an operation');
  }
  const depositAfter = await entryPoint.balanceOf(c.VerifyingPaymaster);
  console.log(`Smoke test passed. Paymaster deposit ${pol(depositBefore)} -> ${pol(depositAfter)}; the Runner paid nothing.`);
}

// Exit explicitly: snarkjs worker threads keep the process alive.
main().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
