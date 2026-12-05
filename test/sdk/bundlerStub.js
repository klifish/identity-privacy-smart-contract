/**
 * A local stand-in for an ERC-4337 bundler, for tests on the Hardhat network. It answers the
 * bundler methods the SDK uses and executes eth_sendUserOperation with handleOps, from `submitter`.
 */
const http = require('http');
const { expect } = require('chai');
const { ethers } = require('hardhat');

const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/;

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

/**
 * @param {ethers.Contract} entryPoint - with the EntryPoint's full ABI
 * @param {ethers.Signer} submitter - sends handleOps and is its beneficiary
 * @param {Object} [options]
 * @param {number} [options.aa24Failures=0] - Refuse this many eth_sendUserOperation requests with
 *   AA24 before handling them, as a bundler whose node lags behind the pre-verification does
 */
async function startBundler(entryPoint, submitter, { aa24Failures = 0 } = {}) {
  const requests = [];
  const receipts = new Map();
  const asked = new Set(); // the first receipt request for an operation gets null, as before inclusion
  let refusals = aa24Failures;
  const methods = {
    rundler_maxPriorityFeePerGas: async () => ethers.toQuantity(BUNDLER_PRIORITY_FEE),
    eth_estimateUserOperationGas: async (op) => {
      expectQuantities(op);
      return Object.fromEntries(Object.entries(ESTIMATE).map(([key, value]) => [key, ethers.toQuantity(value)]));
    },
    eth_sendUserOperation: async (op, entryPointAddress) => {
      expectQuantities(op);
      if (refusals > 0) {
        refusals--;
        throw new Error('AA24 signature error (the stand-in pretends not to see the pre-verification yet)');
      }
      const packed = packRpc(op);
      const userOpHash = await entryPoint.getUserOpHash(packed);
      const receipt = await (await entryPoint.connect(submitter).handleOps([packed], await submitter.getAddress())).wait();
      const parsed = receipt.logs.map((log) => { try { return entryPoint.interface.parseLog(log); } catch { return null; } });
      const event = parsed.find((p) => p && p.name === 'UserOperationEvent');
      const revert = parsed.find((p) => p && p.name === 'UserOperationRevertReason');
      receipts.set(userOpHash, {
        userOpHash,
        entryPoint: entryPointAddress,
        sender: op.sender,
        nonce: op.nonce,
        success: event.args.success,
        reason: revert ? revert.args.revertReason : '0x',
        actualGasCost: ethers.toQuantity(event.args.actualGasCost),
        actualGasUsed: ethers.toQuantity(event.args.actualGasUsed),
        logs: receipt.logs.map((log) => ({ address: log.address, topics: log.topics, data: log.data })),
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

module.exports = { BUNDLER_PRIORITY_FEE, ESTIMATE, startBundler };
