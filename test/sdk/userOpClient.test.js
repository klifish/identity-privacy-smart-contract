/**
 * UserOpClient against a local stand-in for an ERC-4337 bundler. The stand-in answers the bundler
 * methods the client uses and executes eth_sendUserOperation with handleOps on the Hardhat network,
 * so the flow of SDK.md (fill, sponsor, prove, pre-verify, send, wait) runs against the contracts
 * deployed by deploySystem.
 */
const http = require('http');
const path = require('path');
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { deploySystem, artifactsFromDir } = require('../../src/deploy');
const { ABIs } = require('../../src/contracts');
const { ZKPClient, messageFromHash } = require('../../src/zkp');
const { generateSecret, deriveRegistrySecrets } = require('../../src/secret');
const { UserOpClient, getDefaultUserOp, getCallData, packUserOp, randomNonceKey } = require('../../src/userOp');

const ROOT = path.join(__dirname, '..', '..');
const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/;
const coder = ethers.AbiCoder.defaultAbiCoder();

// What the stand-in reports, as Alchemy's bundler (Rundler) would: its minimum priority fee, and
// a gas estimate.
const BUNDLER_PRIORITY_FEE = ethers.parseUnits('30', 'gwei');
const ESTIMATE = {
  preVerificationGas: 50_000n,
  verificationGasLimit: 300_000n,
  callGasLimit: 500_000n,
  paymasterVerificationGasLimit: 100_000n,
};

// The packed operation handleOps takes, from the RPC fields (written apart from the SDK's packUserOp).
function packRpc(op) {
  const u128 = (value) => ethers.toBeHex(value, 16);
  return {
    sender: op.sender,
    nonce: op.nonce,
    initCode: op.factory ? ethers.concat([op.factory, op.factoryData]) : '0x',
    callData: op.callData,
    accountGasLimits: ethers.concat([u128(op.verificationGasLimit), u128(op.callGasLimit)]),
    preVerificationGas: op.preVerificationGas,
    gasFees: ethers.concat([u128(op.maxPriorityFeePerGas), u128(op.maxFeePerGas)]),
    paymasterAndData: op.paymaster
      ? ethers.concat([op.paymaster, u128(op.paymasterVerificationGasLimit), u128(op.paymasterPostOpGasLimit), op.paymasterData])
      : '0x',
    signature: op.signature,
  };
}

// Bundlers take numbers as hex quantities only.
function expectQuantities(op) {
  for (const key of ['nonce', 'callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas',
    'maxPriorityFeePerGas', 'paymasterVerificationGasLimit', 'paymasterPostOpGasLimit']) {
    if (key in op) expect(op[key], key).to.match(QUANTITY);
  }
}

async function startBundler(entryPoint, submitter) {
  const requests = [];
  const receipts = new Map();
  const asked = new Set(); // the first receipt request for an operation gets null, as before inclusion
  const methods = {
    rundler_maxPriorityFeePerGas: async () => ethers.toQuantity(BUNDLER_PRIORITY_FEE),
    eth_estimateUserOperationGas: async (op) => {
      expectQuantities(op);
      return Object.fromEntries(Object.entries(ESTIMATE).map(([key, value]) => [key, ethers.toQuantity(value)]));
    },
    eth_sendUserOperation: async (op, entryPointAddress) => {
      expectQuantities(op);
      const packed = packRpc(op);
      const userOpHash = await entryPoint.getUserOpHash(packed);
      const receipt = await (await entryPoint.connect(submitter).handleOps([packed], submitter.address)).wait();
      const event = receipt.logs.map((log) => { try { return entryPoint.interface.parseLog(log); } catch { return null; } })
        .find((parsed) => parsed && parsed.name === 'UserOperationEvent');
      receipts.set(userOpHash, {
        userOpHash,
        entryPoint: entryPointAddress,
        sender: op.sender,
        nonce: op.nonce,
        success: event.args.success,
        reason: '0x',
        actualGasCost: ethers.toQuantity(event.args.actualGasCost),
        actualGasUsed: ethers.toQuantity(event.args.actualGasUsed),
        logs: [],
        receipt: { transactionHash: receipt.hash },
      });
      return userOpHash;
    },
    eth_getUserOperationReceipt: async (userOpHash) => {
      if (!asked.has(userOpHash)) {
        asked.add(userOpHash);
        return null;
      }
      return receipts.get(userOpHash) ?? null;
    },
  };
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    requests.push({ method, params });
    let reply;
    try {
      if (!methods[method]) throw Object.assign(new Error(`the method ${method} does not exist`), { code: -32601 });
      reply = { jsonrpc: '2.0', id, result: await methods[method](...params) };
    } catch (error) {
      reply = { jsonrpc: '2.0', id, error: { code: error.code ?? -32000, message: error.message } };
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(reply));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe('UserOpClient through a bundler', function () {
  this.timeout(300000);
  const artifacts = artifactsFromDir(path.join(ROOT, 'artifacts'));
  const zkp = new ZKPClient({ circuitsPath: path.join(ROOT, 'build', 'circuits') });
  const MEMBER = deriveRegistrySecrets(generateSecret()); // the registered member's leaf inputs
  let operator;   // deploys, registers members, signs for the paymaster
  let member;     // pre-verifies the proof; also the stand-in bundler's submitter
  let c;
  let entryPoint;
  let runner;
  let registry;
  let chainId;
  let bundler;
  let client;
  let counterInit;

  // The operator signs for the paymaster once the other fields are final.
  async function sponsor(op) {
    const validUntil = (await ethers.provider.getBlock('latest')).timestamp + 3600;
    const timeRange = coder.encode(['uint48', 'uint48'], [validUntil, 0]);
    const paymaster = new ethers.Contract(c.VerifyingPaymaster, ABIs.VerifyingPaymaster, operator);
    const hash = await paymaster.getHash(packUserOp({ ...op, paymasterData: timeRange }), validUntil, 0);
    return { ...op, paymasterData: ethers.concat([timeRange, await operator.signMessage(ethers.getBytes(hash))]) };
  }

  // The member proves membership for the operation's hash, and the proof is pre-verified.
  async function prove(op) {
    const userOpHash = client.getUserOpHash(op);
    const leaves = (await registry.queryFilter(registry.filters.UserRegistered())).map((event) => event.args.leaf);
    const { proof } = await zkp.generateRegistrationProof({ ...MEMBER, leaves, message: messageFromHash(userOpHash) });
    await (await runner.connect(member).preVerifySignature(proof, userOpHash)).wait();
    return userOpHash;
  }

  // A Runner operation that deploys `initCode`, sponsored by the paymaster.
  function runnerOp(initCode) {
    const op = getDefaultUserOp(c.Runner[0], c.VerifyingPaymaster);
    op.callData = getCallData(ethers.ZeroAddress, 0, initCode);
    return op;
  }

  before(async () => {
    [operator, , member] = await ethers.getSigners();
    c = (await deploySystem(operator, { artifacts, paymasterDeposit: ethers.parseEther('1') })).contracts;
    const at = (name, address) => new ethers.Contract(address, artifacts(name).abi, operator);
    entryPoint = at('EntryPoint', c.EntryPoint);
    runner = at('Runner', c.Runner[0]);
    registry = at('MerkleRegistry', c.Registry);
    await (await registry.registerUser(await zkp.calculateLeaf(MEMBER.secret, MEMBER.nullifier))).wait();
    chainId = (await ethers.provider.getNetwork()).chainId;
    counterInit = (await (await ethers.getContractFactory('Counter')).getDeployTransaction(7)).data;
    bundler = await startBundler(entryPoint, member);
    client = new UserOpClient({ provider: ethers.provider, bundlerUrl: bundler.url, entryPointAddress: c.EntryPoint, chainId });
  });

  after(async () => {
    if (bundler) await bundler.close();
  });

  it('fills in the fees and the gas limits from the bundler', async () => {
    expect((await ethers.provider.getFeeData()).maxPriorityFeePerGas).to.be.below(BUNDLER_PRIORITY_FEE);

    const filled = await client.fillUserOp(runnerOp(counterInit), { nonceKey: randomNonceKey() });

    const { baseFeePerGas } = await ethers.provider.getBlock('latest');
    const priorityFee = (BUNDLER_PRIORITY_FEE * 110n) / 100n;
    expect(filled.maxPriorityFeePerGas).to.equal(priorityFee);
    expect(filled.maxFeePerGas).to.equal(baseFeePerGas * 2n + priorityFee);
    expect(filled.verificationGasLimit).to.equal(ESTIMATE.verificationGasLimit + 50_000n);
    expect(filled.callGasLimit).to.equal((ESTIMATE.callGasLimit * 120n) / 100n);
    expect(filled.preVerificationGas).to.equal((ESTIMATE.preVerificationGas * 110n) / 100n);
    expect(filled.paymasterVerificationGasLimit).to.equal((ESTIMATE.paymasterVerificationGasLimit * 120n) / 100n);
    expect(BigInt(filled.paymasterPostOpGasLimit)).to.equal(0n);
    expect(typeof filled.nonce).to.equal('bigint');
  });

  it('sends a sponsored Runner operation and returns its transaction', async () => {
    const op = await sponsor(await client.fillUserOp(runnerOp(counterInit), { nonceKey: randomNonceKey() }));
    const userOpHash = await prove(op);
    expect(userOpHash).to.equal(await entryPoint.getUserOpHash(packUserOp(op)));

    const { result } = await client.sendUserOperation(op);
    expect(result).to.equal(userOpHash);
    const transactionHash = await client.waitForUserOperation(result, 5, 10);

    const receipt = await ethers.provider.getTransactionReceipt(transactionHash);
    const deployed = receipt.logs.map((log) => { try { return runner.interface.parseLog(log); } catch { return null; } })
      .find((parsed) => parsed && parsed.name === 'ContractDeployed');
    expect(await (await ethers.getContractAt('Counter', deployed.args.newContract)).getCount()).to.equal(7n);
  });

  // handleOps does not revert when the execution fails, so inclusion alone is not success.
  it('throws when the operation was included but its execution failed', async () => {
    const op = await sponsor(await client.fillUserOp(runnerOp('0xfe'), { nonceKey: randomNonceKey() })); // init code that reverts
    await prove(op);

    const { result } = await client.sendUserOperation(op);

    await expect(client.waitForUserOperation(result, 5, 10))
      .to.be.rejectedWith(/was included \(transaction 0x[0-9a-f]{64}\) but its execution failed/);
  });

  it("passes on the bundler's error", async () => {
    const op = await sponsor(await client.fillUserOp(runnerOp(counterInit), { nonceKey: randomNonceKey() })); // not pre-verified

    await expect(client.sendUserOperation(op)).to.be.rejectedWith(/Bundler error in eth_sendUserOperation: .*AA24/);
  });

  it('without a bundler, takes the fees from the node and has it estimate the call', async () => {
    const local = new UserOpClient({ provider: ethers.provider, entryPointAddress: c.EntryPoint, chainId });

    const filled = await local.fillUserOp(runnerOp(counterInit), { nonceKey: randomNonceKey() });

    const { maxPriorityFeePerGas } = await ethers.provider.getFeeData();
    expect(filled.maxPriorityFeePerGas).to.equal((maxPriorityFeePerGas * 110n) / 100n);
    expect(filled.callGasLimit).to.be.above(21_000n);
  });
});
