/**
 * Operator Module
 *
 * The operator's side of an operation through the shared Runner. A member's operation takes two
 * requests to the operator:
 *   1. prepare: the operator fills in the operation (nonce, fees, gas limits), checks it, and signs
 *      it for its VerifyingPaymaster;
 *   2. submit: once the member has proved membership for the operation's hash, the operator
 *      pre-verifies the proof on chain (preVerifySignature), sends the operation to the bundler and
 *      waits for its receipt.
 * The operator does both because the bundler URL carries an API key, and because the sender of
 * preVerifySignature is public: a member who sent it from an address of their own would show which
 * operation is theirs. OperatorClient.handle serves both requests as JSON, for any HTTP framework.
 *
 * The operator also registers members, maintains the Runner's allowlist, and manages the funds of
 * the paymaster and the Runner. It runs on the operator's server, with the operator's key: the
 * registry's owner, the RunnerFactory's admin and the paymaster's signer.
 * @module operator
 */

const { ethers } = require('ethers');
const { ABIs, AMOY_DEPLOYMENT } = require('./contracts');
const {
  UserOpClient,
  fromRpcUserOp,
  getDefaultUserOp,
  getUserOpHash,
  packUserOp,
  randomNonceKey,
  toRpcUserOp,
} = require('./userOp');

const FIELD_SIZE = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const coder = ethers.AbiCoder.defaultAbiCoder();

// The Runner signature: abi.encode(uint[2] pA, uint[2][2] pB, uint[2] pC, uint256 root)
const PROOF_LENGTH = 9 * 32;
// VerifyingPaymaster data: abi.encode(uint48 validUntil, uint48 validAfter), then a 65-byte signature
const TIME_RANGE_LENGTH = 64;
const SIGNATURE_LENGTH = 65;
// A sponsorship that ends within this many seconds is not submitted: the operation could not be
// included in time
const EXPIRY_MARGIN = 30;
// The bundler's node may not have the block with preVerifySignature yet (AA24): attempts to send
const BUNDLER_ATTEMPTS = 5;
// Without a bundler (a local node), the node estimates the call; these are the other gas limits
const LOCAL_GAS = { verificationGasLimit: 500_000n, preVerificationGas: 50_000n, paymasterVerificationGasLimit: 100_000n };

/**
 * Sponsorship limits. The operator estimates the gas itself, so the limits guard against operations
 * whose call is expensive: the paymaster's deposit pays for every operation the operator signs
 * for, up to its gas limits times maxFeePerGas.
 */
const DEFAULT_POLICY = Object.freeze({
  validFor: 600, // seconds a sponsorship stays valid
  maxGas: 5_000_000n, // the sum of the operation's gas limits
  maxCost: ethers.parseEther('0.5'), // the gas limits times maxFeePerGas, in wei
});

const NUMERIC_FIELDS = [
  'nonce', 'callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas',
  'maxPriorityFeePerGas', 'paymasterVerificationGasLimit', 'paymasterPostOpGasLimit',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// bigints as hex quantities, so that the value can be sent as JSON
const toJson = (value) => JSON.parse(JSON.stringify(value, (key, v) => (typeof v === 'bigint' ? ethers.toQuantity(v) : v)));

const plainLog = (log) => ({ address: ethers.getAddress(log.address), topics: [...log.topics], data: log.data });

// A call or an estimate that reverted. ethers marks a revert with CALL_EXCEPTION; Hardhat's
// in-process provider throws an error of its own.
const isRevert = (error) =>
  error?.code === 'CALL_EXCEPTION' || /VM Exception while processing transaction|execution reverted/i.test(error?.message || '');

function revertReason(error) {
  if (error.reason) return error.reason;
  const match = /reverted with reason string '([^']*)'/.exec(error.message || '');
  return match ? match[1] : '';
}

// An estimate that failed because of the operation itself (its call reverts), not because the
// bundler or the node could not be reached
const wouldFail = (error) => isRevert(error) || /^Bundler error in eth_estimateUserOperationGas: (?!HTTP )/.test(error.message || '');

/**
 * A request the operator refuses (`code` says why), or an operation that was included but whose
 * execution failed (EXECUTION_FAILED, with the result in `data`). `status` is the HTTP status that
 * OperatorClient.handle answers with.
 *
 * Codes: INVALID_REQUEST, NOT_ALLOWED (not an allowed Runner call), WOULD_FAIL (the call reverts),
 * OVER_LIMIT (the sponsorship policy), NOT_SPONSORED (not prepared by this operator, or changed
 * since), EXPIRED, INVALID_PROOF, EXECUTION_FAILED. A member (the member module) also gets
 * INTERNAL, when the operator answered 500.
 */
class OperatorError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'OperatorError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }

  get status() {
    if (this.code === 'EXECUTION_FAILED') return 422;
    return this.code === 'INTERNAL' ? 500 : 400;
  }
}

/**
 * The hash the VerifyingPaymaster's signer signs, as VerifyingPaymaster.getHash computes it: every
 * field of the operation except the signature and the paymaster data, with the chain id, the
 * paymaster and the time range.
 * @param {Object} userOp - UserOperation (unpacked fields)
 * @param {Object} params - { chainId, paymaster, validUntil, validAfter }
 * @returns {string} - bytes32
 */
function paymasterHash(userOp, { chainId, paymaster, validUntil, validAfter }) {
  const packed = packUserOp(userOp);
  const paymasterGasLimits = ethers.concat([
    ethers.toBeHex(userOp.paymasterVerificationGasLimit, 16),
    ethers.toBeHex(userOp.paymasterPostOpGasLimit, 16),
  ]);
  return ethers.keccak256(coder.encode(
    ['address', 'uint256', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'uint256', 'bytes32', 'uint256', 'address', 'uint48', 'uint48'],
    [
      packed.sender, packed.nonce, ethers.keccak256(packed.initCode), ethers.keccak256(packed.callData),
      packed.accountGasLimits, paymasterGasLimits, packed.preVerificationGas, packed.gasFees,
      chainId, paymaster, validUntil, validAfter,
    ]
  ));
}

// The operation with its numbers as bigints; a missing or malformed field is refused
function normalized(userOp) {
  if (userOp === null || typeof userOp !== 'object') throw new OperatorError('INVALID_REQUEST', 'userOp must be an object');
  const op = { ...userOp };
  for (const key of NUMERIC_FIELDS) {
    try {
      op[key] = BigInt(userOp[key]);
    } catch {
      throw new OperatorError('INVALID_REQUEST', `userOp.${key} is missing or not a number`);
    }
    if (op[key] < 0n) throw new OperatorError('INVALID_REQUEST', `userOp.${key} is negative`);
  }
  for (const key of ['sender', 'paymaster']) {
    if (typeof userOp[key] !== 'string' || !ethers.isAddress(userOp[key])) {
      throw new OperatorError('INVALID_REQUEST', `userOp.${key} must be an address`);
    }
  }
  for (const key of ['callData', 'paymasterData', 'signature']) {
    if (typeof userOp[key] !== 'string' || !ethers.isHexString(userOp[key]) || userOp[key].length % 2 !== 0) {
      throw new OperatorError('INVALID_REQUEST', `userOp.${key} must be hex data`);
    }
  }
  return op;
}

/**
 * The operator's client
 */
class OperatorClient {
  /**
   * @param {Object} config - Configuration
   * @param {ethers.Signer} config.signer - The operator, connected to a provider: the registry's
   *   owner, the RunnerFactory's admin and the paymaster's signer
   * @param {Object} [config.deployment] - The deployment record (default: the Polygon Amoy
   *   deployment, AMOY_DEPLOYMENT from the contracts module)
   * @param {string} [config.bundlerUrl] - ERC-4337 bundler (with Alchemy, the RPC URL). Without
   *   one, submit calls the EntryPoint's handleOps itself, as on a local node.
   * @param {string} [config.runner] - The Runner to use (default: the record's first)
   * @param {Object} [config.policy] - Sponsorship limits; see DEFAULT_POLICY
   * @param {number} [config.receiptTimeout=180000] - How long submit waits for the receipt (ms)
   * @param {number} [config.pollInterval=3000] - How often it asks the bundler for the receipt,
   *   and how long it waits before sending again after AA24 (ms)
   */
  constructor(config = {}) {
    const { signer, deployment = AMOY_DEPLOYMENT, bundlerUrl, runner, policy = {} } = config;
    if (!signer || !signer.provider) throw new Error('OperatorClient: config.signer must be a signer connected to a provider');
    const c = deployment.contracts || {};
    for (const name of ['Registry', 'EntryPoint', 'RunnerFactory', 'VerifyingPaymaster']) {
      if (!c[name]) throw new Error(`OperatorClient: the deployment record has no ${name}`);
    }
    const runnerAddress = runner || (c.Runner && c.Runner[0]);
    if (!runnerAddress) throw new Error('OperatorClient: the deployment record has no Runner');

    this.signer = signer;
    this.provider = signer.provider;
    this.deployment = deployment;
    this.bundlerUrl = bundlerUrl;
    this.receiptTimeout = config.receiptTimeout ?? 180_000;
    this.pollInterval = config.pollInterval ?? 3000;
    const merged = { ...DEFAULT_POLICY, ...policy };
    this.policy = { validFor: Number(merged.validFor), maxGas: BigInt(merged.maxGas), maxCost: BigInt(merged.maxCost) };
    if (!(this.policy.validFor > EXPIRY_MARGIN)) {
      throw new Error(`OperatorClient: policy.validFor must be more than ${EXPIRY_MARGIN} seconds`);
    }

    this.addresses = {
      registry: ethers.getAddress(c.Registry),
      entryPoint: ethers.getAddress(c.EntryPoint),
      runnerFactory: ethers.getAddress(c.RunnerFactory),
      paymaster: ethers.getAddress(c.VerifyingPaymaster),
      runner: ethers.getAddress(runnerAddress),
    };
    const at = (address, abi) => new ethers.Contract(address, abi, signer);
    this.contracts = {
      registry: at(this.addresses.registry, ABIs.MerkleRegistry),
      entryPoint: at(this.addresses.entryPoint, ABIs.EntryPoint),
      runnerFactory: at(this.addresses.runnerFactory, ABIs.RunnerFactory),
      paymaster: at(this.addresses.paymaster, ABIs.VerifyingPaymaster),
      runner: at(this.addresses.runner, ABIs.Runner),
    };
    this.userOps = new UserOpClient({
      provider: this.provider,
      bundlerUrl,
      entryPointAddress: this.addresses.entryPoint,
      chainId: deployment.chainId,
    });
    this._queue = Promise.resolve();
    this._readyPromise = null;
  }

  // The operator's address, the chain (checked against the record) and the paymaster's signer
  _ready() {
    if (!this._readyPromise) {
      this._readyPromise = (async () => {
        const [{ chainId }, address, paymasterSigner] = await Promise.all([
          this.provider.getNetwork(),
          this.signer.getAddress(),
          this.contracts.paymaster.verifyingSigner(),
        ]);
        if (this.deployment.chainId != null && BigInt(this.deployment.chainId) !== chainId) {
          throw new Error(`OperatorClient: the signer is on chain ${chainId}, the deployment on chain ${this.deployment.chainId}`);
        }
        this.chainId = chainId;
        this.address = ethers.getAddress(address);
        this.paymasterSigner = ethers.getAddress(paymasterSigner);
      })();
      this._readyPromise.catch(() => { this._readyPromise = null; });
    }
    return this._readyPromise;
  }

  // The operator's transactions, one at a time: each waits until the previous one is mined, so
  // that requests handled at the same time never get the same nonce. Resolves with the receipt.
  _transact(send) {
    const mined = this._queue.then(async () => (await send()).wait());
    this._queue = mined.then(() => undefined, () => undefined);
    return mined;
  }

  // ---- operations of members ----

  /**
   * Fill in a member's Runner operation and sign it for the paymaster. The operation must call
   * execute(dest, 0, data) on the Runner with an allowed dest (Runner.isAllowedCall), and stay
   * within the policy. The nonce takes a new random nonce key, so that operations of different
   * members never replace each other.
   * @param {Object} request - { sender: the Runner, callData: Runner.execute(dest, 0, data) }
   * @returns {Promise<Object>} - The UserOperation (numbers as bigints) with the paymaster's
   *   signature and an empty signature field; the member proves membership for its hash
   * @throws {OperatorError} - A refused request
   */
  async prepare(request) {
    await this._ready();
    const { sender, callData } = request ?? {};
    if (typeof sender !== 'string' || !ethers.isAddress(sender)) throw new OperatorError('INVALID_REQUEST', 'sender must be an address');
    if (typeof callData !== 'string' || !ethers.isHexString(callData)) throw new OperatorError('INVALID_REQUEST', 'callData must be hex data');
    if (this.paymasterSigner !== this.address) {
      throw new Error(`OperatorClient: the paymaster's signer is ${this.paymasterSigner}, not this operator (${this.address})`);
    }
    await this._checkCall(sender, callData);

    const { timestamp } = await this.provider.getBlock('latest');
    const validUntil = timestamp + this.policy.validFor;
    const template = { ...getDefaultUserOp(this.addresses.runner, this.addresses.paymaster, { validUntil }), callData };
    if (!this.bundlerUrl) Object.assign(template, LOCAL_GAS);
    let filled;
    try {
      filled = await this.userOps.fillUserOp(template, { nonceKey: randomNonceKey() });
    } catch (error) {
      if (!wouldFail(error)) throw error;
      throw new OperatorError('WOULD_FAIL', `The operation would fail: ${error.shortMessage || error.message}`);
    }
    const userOp = { ...filled };
    for (const key of NUMERIC_FIELDS) userOp[key] = BigInt(filled[key]);

    const gas = userOp.verificationGasLimit + userOp.callGasLimit + userOp.preVerificationGas
      + userOp.paymasterVerificationGasLimit + userOp.paymasterPostOpGasLimit;
    if (gas > this.policy.maxGas) {
      throw new OperatorError('OVER_LIMIT', `The operation needs up to ${gas} gas; this operator sponsors up to ${this.policy.maxGas}`);
    }
    const cost = gas * userOp.maxFeePerGas;
    if (cost > this.policy.maxCost) {
      throw new OperatorError('OVER_LIMIT', `The operation may cost up to ${ethers.formatEther(cost)}; this operator sponsors up to ${ethers.formatEther(this.policy.maxCost)}`);
    }

    const timeRange = coder.encode(['uint48', 'uint48'], [validUntil, 0]);
    const hash = paymasterHash(userOp, { chainId: this.chainId, paymaster: this.addresses.paymaster, validUntil, validAfter: 0 });
    userOp.paymasterData = ethers.concat([timeRange, await this.signer.signMessage(ethers.getBytes(hash))]);
    userOp.signature = '0x';
    return userOp;
  }

  /**
   * Pre-verify a member's proof for an operation this operator prepared, send the operation, and
   * wait for its receipt. Nothing is sent unless the operation is one this operator signed, it has
   * not expired, and the proof is valid for its hash: the proof is checked with a call first.
   * @param {Object} request - { userOp: as prepare returned it, proof: the Runner signature
   *   abi.encode(pA, pB, pC, root) made for messageFromHash(userOpHash) }
   * @returns {Promise<{userOpHash: string, preVerifyTransactionHash: string|null,
   *   transactionHash: string, success: boolean, actualGasCost: bigint, actualGasUsed: bigint,
   *   reason: string, logs: Array<{address: string, topics: string[], data: string}>}>}
   *   preVerifyTransactionHash is null if the proof had been pre-verified before
   * @throws {OperatorError} - A refused request; EXECUTION_FAILED if the operation was included
   *   but its execution failed
   */
  async submit(request) {
    await this._ready();
    const userOp = normalized(request?.userOp);
    const { proof } = request;
    if (typeof proof !== 'string' || !ethers.isHexString(proof) || ethers.dataLength(proof) !== PROOF_LENGTH) {
      throw new OperatorError('INVALID_REQUEST', `proof must be the Runner signature abi.encode(pA, pB, pC, root), ${PROOF_LENGTH} bytes`);
    }
    if (ethers.dataLength(userOp.signature) !== 0) {
      throw new OperatorError('INVALID_REQUEST', 'userOp.signature must be empty: the Runner checks the pre-verified proof instead');
    }
    await this._checkSponsorship(userOp);
    await this._checkCall(userOp.sender, userOp.callData); // the allowlist may have changed since prepare
    const userOpHash = getUserOpHash(userOp, this.addresses.entryPoint, this.chainId);

    let preVerifyTransactionHash = null;
    if (!(await this.contracts.runner.verifiedOps(userOpHash))) {
      await this._checkProof(proof, userOpHash);
      preVerifyTransactionHash = (await this._transact(() => this.contracts.runner.preVerifySignature(proof, userOpHash))).hash;
    }
    const included = this.bundlerUrl ? await this._sendToBundler(userOp, userOpHash) : await this._handleOps(userOp, userOpHash);
    const result = { userOpHash, preVerifyTransactionHash, ...included };
    if (!result.success) {
      const reason = result.reason && result.reason !== '0x' ? `: ${result.reason}` : '';
      throw new OperatorError('EXECUTION_FAILED', `The operation was included (transaction ${result.transactionHash}) but its execution failed${reason}`, result);
    }
    return result;
  }

  /**
   * Serve a member's request given as JSON, e.g. the body of an HTTP POST:
   *   { method: 'prepare', params: { sender, callData } }  -> the UserOperation in the RPC form
   *   { method: 'submit', params: { userOp, proof } }       -> submit's result, numbers as hex
   *   { method: 'leaves' }                                  -> the registered leaves, as hex
   * Registering members is not among them: whom to admit is the operator's decision, behind its
   * own authentication (registerMember).
   * @param {Object} request - The parsed JSON body
   * @returns {Promise<{status: number, body: Object, cause?: Error}>} - The HTTP status and the JSON
   *   body: { result } or { error: { code, message, data? } }. For an unexpected error the status
   *   is 500 and the body says only "Internal error", since the error's text may contain the RPC or
   *   bundler URL with its API key; `cause` is that error, for the server's log.
   */
  async handle(request) {
    const ok = (result) => ({ status: 200, body: { result: toJson(result) } });
    try {
      const { method, params } = request ?? {};
      if (method === 'prepare') return ok(toRpcUserOp(await this.prepare(params)));
      if (method === 'submit') {
        let userOp;
        try {
          userOp = fromRpcUserOp(params?.userOp);
        } catch (error) {
          throw new OperatorError('INVALID_REQUEST', error.message);
        }
        return ok(await this.submit({ userOp, proof: params.proof }));
      }
      if (method === 'leaves') return ok(await this.getLeaves());
      throw new OperatorError('INVALID_REQUEST', `Unknown method ${method}: expected prepare, submit or leaves`);
    } catch (error) {
      if (error instanceof OperatorError) {
        const body = { error: { code: error.code, message: error.message } };
        if (error.data !== undefined) body.error.data = toJson(error.data);
        return { status: error.status, body };
      }
      return { status: 500, body: { error: { code: 'INTERNAL', message: 'Internal error' } }, cause: error };
    }
  }

  // The Runner may make this call, and this operator sponsors operations of this sender
  async _checkCall(sender, callData) {
    if (ethers.getAddress(sender) !== this.addresses.runner) {
      throw new OperatorError('NOT_ALLOWED', `This operator sponsors operations of the Runner ${this.addresses.runner} only`);
    }
    const iface = this.contracts.runner.interface;
    let dest;
    let value;
    let data;
    try {
      [dest, value, data] = iface.decodeFunctionData('execute', callData);
    } catch {
      throw new OperatorError('NOT_ALLOWED', 'callData must call execute(dest, 0, data) on the Runner');
    }
    if (iface.encodeFunctionData('execute', [dest, value, data]) !== callData.toLowerCase()) {
      throw new OperatorError('INVALID_REQUEST', 'callData is not in the standard ABI encoding');
    }
    if (value !== 0n) throw new OperatorError('NOT_ALLOWED', 'A Runner operation may not send ETH: value must be 0');
    if (!(await this.contracts.runner.isAllowedCall(dest, value))) {
      throw new OperatorError('NOT_ALLOWED', `The Runner may not call ${dest}: it is not on the Runner's allowlist`);
    }
  }

  // The paymaster data holds this operator's signature over the operation as it is, and it has
  // not expired
  async _checkSponsorship(userOp) {
    const notOurs = new OperatorError('NOT_SPONSORED', 'The operation was not prepared by this operator, or was changed after it was prepared');
    if (ethers.getAddress(userOp.paymaster) !== this.addresses.paymaster) throw notOurs;
    const data = ethers.getBytes(userOp.paymasterData);
    if (data.length !== TIME_RANGE_LENGTH + SIGNATURE_LENGTH) throw notOurs;
    const timeRange = ethers.hexlify(data.slice(0, TIME_RANGE_LENGTH));
    const [validUntil, validAfter] = coder.decode(['uint48', 'uint48'], timeRange);
    if (coder.encode(['uint48', 'uint48'], [validUntil, validAfter]) !== timeRange) throw notOurs;
    const hash = paymasterHash(userOp, { chainId: this.chainId, paymaster: this.addresses.paymaster, validUntil, validAfter });
    let signer = null;
    try {
      signer = ethers.verifyMessage(ethers.getBytes(hash), ethers.hexlify(data.slice(TIME_RANGE_LENGTH)));
    } catch {
      // not a signature
    }
    if (signer !== this.address) throw notOurs;
    const { timestamp } = await this.provider.getBlock('latest');
    if (validUntil !== 0n && validUntil < BigInt(timestamp + EXPIRY_MARGIN)) {
      throw new OperatorError('EXPIRED', 'The sponsorship has expired, or is about to: prepare the operation again');
    }
  }

  // The proof shows membership for this operation (a call, so that no gas is spent on a bad proof)
  async _checkProof(proof, userOpHash) {
    let valid = false;
    let reason = '';
    try {
      valid = await this.contracts.runner.verifyProof(proof, userOpHash);
    } catch (error) {
      if (!isRevert(error)) throw error;
      if (revertReason(error)) reason = `: ${revertReason(error)}`; // e.g. "Invalid Merkle root" for an old root
    }
    if (!valid) throw new OperatorError('INVALID_PROOF', `The proof does not show membership for this operation${reason}`);
  }

  async _sendToBundler(userOp, userOpHash) {
    for (let attempt = 1; ; attempt++) {
      try {
        const { result } = await this.userOps.sendUserOperation(userOp);
        if (String(result).toLowerCase() !== userOpHash.toLowerCase()) {
          throw new Error(`The bundler returned the userOpHash ${result}, expected ${userOpHash}`);
        }
        break;
      } catch (error) {
        // the bundler's node may not have the block with preVerifySignature yet
        if (!/AA24/.test(error.message) || attempt >= BUNDLER_ATTEMPTS) throw error;
        await sleep(this.pollInterval);
      }
    }
    const deadline = Date.now() + this.receiptTimeout;
    for (;;) {
      const receipt = await this.userOps.getUserOperationReceipt(userOpHash);
      if (receipt) {
        return {
          transactionHash: receipt.receipt.transactionHash,
          success: Boolean(receipt.success),
          actualGasCost: BigInt(receipt.actualGasCost),
          actualGasUsed: BigInt(receipt.actualGasUsed),
          reason: receipt.reason || '0x',
          logs: (receipt.logs || []).map(plainLog),
        };
      }
      if (Date.now() >= deadline) throw new Error(`The bundler has no receipt for ${userOpHash} after ${this.receiptTimeout / 1000} s`);
      await sleep(this.pollInterval);
    }
  }

  // Without a bundler: the operator calls handleOps itself and is the beneficiary
  async _handleOps(userOp, userOpHash) {
    const { entryPoint } = this.contracts;
    const receipt = await this._transact(() => entryPoint.handleOps([packUserOp(userOp)], this.address));
    let event = null;
    let revert = null;
    for (const log of receipt.logs) {
      if (ethers.getAddress(log.address) !== this.addresses.entryPoint) continue;
      const parsed = entryPoint.interface.parseLog(log);
      if (!parsed || parsed.args.userOpHash !== userOpHash) continue;
      if (parsed.name === 'UserOperationEvent') event = parsed;
      if (parsed.name === 'UserOperationRevertReason') revert = parsed;
    }
    if (!event) throw new Error(`handleOps emitted no UserOperationEvent for ${userOpHash}`);
    return {
      transactionHash: receipt.hash,
      success: event.args.success,
      actualGasCost: event.args.actualGasCost,
      actualGasUsed: event.args.actualGasUsed,
      reason: revert ? revert.args.revertReason : '0x',
      logs: receipt.logs.map(plainLog),
    };
  }

  // ---- members ----

  /**
   * Admit a member: add their leaf to the registry, unless it is there already. The member computes
   * the leaf from their secret (calculateLeaf in the identity module) and hands over only the leaf.
   * @param {bigint|string} leaf - The member's leaf
   * @returns {Promise<{leaf: bigint, index: number, alreadyRegistered: boolean, transactionHash: string|null}>}
   */
  async registerMember(leaf) {
    let value;
    try {
      value = BigInt(leaf);
    } catch {
      throw new TypeError('registerMember: leaf must be a number');
    }
    if (value < 0n || value >= FIELD_SIZE) throw new RangeError('registerMember: leaf must be a field element (0 <= leaf < p)');
    const index = (await this.getLeaves()).indexOf(value);
    if (index >= 0) return { leaf: value, index, alreadyRegistered: true, transactionHash: null };

    const { registry } = this.contracts;
    const receipt = await this._transact(() => registry.registerUser(value));
    const event = receipt.logs.map((log) => registry.interface.parseLog(log)).find((parsed) => parsed && parsed.name === 'UserRegistered');
    return { leaf: value, index: Number(event.args.index), alreadyRegistered: false, transactionHash: receipt.hash };
  }

  /**
   * The registered leaves in the order of the tree, from the registry's events since the
   * deployment's startBlock
   * @returns {Promise<bigint[]>}
   */
  async getLeaves() {
    const { registry } = this.contracts;
    const events = await registry.queryFilter(registry.filters.UserRegistered(), this.deployment.startBlock ?? 0);
    return events.sort((a, b) => Number(a.args.index) - Number(b.args.index)).map((event) => BigInt(event.args.leaf));
  }

  // ---- the Runner's allowlist ----

  /**
   * Whether members may make the Runner call `dest` with `value`
   * @param {string} dest
   * @param {bigint} [value=0n]
   * @returns {Promise<boolean>}
   */
  async isAllowedCall(dest, value = 0n) {
    return this.contracts.runner.isAllowedCall(dest, value);
  }

  /**
   * Allow (or disallow) members to make the Runner call a fixed contract
   * @param {string} target
   * @param {boolean} [allowed=true]
   * @returns {Promise<string>} - The transaction hash
   */
  async allowTarget(target, allowed = true) {
    const receipt = await this._transact(() => this.contracts.runnerFactory.allowRunnerTarget(this.addresses.runner, target, allowed));
    return receipt.hash;
  }

  /**
   * Allow (or disallow) calls to every contract with this code hash: contracts that each member
   * deploys a copy of, such as UserData. Proxies share their code, so the code hash of a proxy
   * would allow every proxy of its kind; the Runner's own code hash is refused for this reason.
   * @param {string} codehash - keccak256 of the contract's runtime code
   * @param {boolean} [allowed=true]
   * @returns {Promise<string>} - The transaction hash
   */
  async allowCodehash(codehash, allowed = true) {
    if (allowed && codehash.toLowerCase() === ethers.keccak256(await this.provider.getCode(this.addresses.runner))) {
      throw new Error("allowCodehash: this is the code hash of the Runner's proxy, shared by every Runner and every MyAccount");
    }
    const receipt = await this._transact(() => this.contracts.runnerFactory.allowRunnerCodehash(this.addresses.runner, codehash, allowed));
    return receipt.hash;
  }

  /**
   * Allow (or disallow) calls to every contract with the code of the contract at `address`
   * (see allowCodehash)
   * @param {string} address - A deployed contract, e.g. a UserData
   * @param {boolean} [allowed=true]
   * @returns {Promise<string>} - The transaction hash
   */
  async allowCodeOf(address, allowed = true) {
    const code = await this.provider.getCode(address);
    if (ethers.dataLength(code) === 0) throw new Error(`allowCodeOf: there is no contract at ${address}`);
    return this.allowCodehash(ethers.keccak256(code), allowed);
  }

  // ---- funds ----

  /**
   * The paymaster's EntryPoint deposit, which pays for the operations it sponsors
   * @returns {Promise<bigint>} - wei
   */
  async getPaymasterDeposit() {
    return this.contracts.entryPoint.balanceOf(this.addresses.paymaster);
  }

  /**
   * Add to the paymaster's deposit
   * @param {bigint} amount - wei
   * @returns {Promise<string>} - The transaction hash
   */
  async depositToPaymaster(amount) {
    return (await this._transact(() => this.contracts.paymaster.deposit({ value: amount }))).hash;
  }

  /**
   * Withdraw from the paymaster's deposit (the paymaster's owner only)
   * @param {bigint} amount - wei
   * @param {string} [to] - Default: the operator
   * @returns {Promise<string>} - The transaction hash
   */
  async withdrawPaymasterDeposit(amount, to) {
    await this._ready();
    return (await this._transact(() => this.contracts.paymaster.withdrawTo(to ?? this.address, amount))).hash;
  }

  /**
   * Withdraw ETH that the Runner holds, to the RunnerFactory's admin
   * @param {bigint} amount - wei
   * @returns {Promise<string>} - The transaction hash
   */
  async withdrawFromRunner(amount) {
    return (await this._transact(() => this.contracts.runnerFactory.withdrawFromRunner(this.addresses.runner, amount))).hash;
  }

  /**
   * Withdraw the Runner's EntryPoint deposit, to the RunnerFactory's admin
   * @param {bigint} amount - wei
   * @returns {Promise<string>} - The transaction hash
   */
  async withdrawRunnerDeposit(amount) {
    return (await this._transact(() => this.contracts.runnerFactory.withdrawDepositFromRunner(this.addresses.runner, amount))).hash;
  }

  // ---- the operator's role ----

  /**
   * Hand the operator's role to another key: the registry's ownership, the RunnerFactory's admin
   * role and the paymaster's ownership (its deposit and stake). The paymaster's signer cannot
   * change: it is fixed when the paymaster is deployed. To sponsor operations with the new key,
   * deploy a new paymaster; until the new owner withdraws the old paymaster's deposit, the old key
   * can still sign for it.
   * @param {string} newAdmin - The new operator's address
   * @returns {Promise<{Registry: string, RunnerFactory: string, VerifyingPaymaster: string}>} - The
   *   transaction hashes
   */
  async transferAdmin(newAdmin) {
    if (typeof newAdmin !== 'string' || !ethers.isAddress(newAdmin) || BigInt(newAdmin) === 0n) {
      throw new TypeError('transferAdmin: newAdmin must be a non-zero address');
    }
    const to = ethers.getAddress(newAdmin);
    const { registry, runnerFactory, paymaster } = this.contracts;
    const steps = [
      ['Registry', () => registry.transferOwnership(to)],
      ['RunnerFactory', () => runnerFactory.setAdmin(to)],
      ['VerifyingPaymaster', () => paymaster.transferOwnership(to)],
    ];
    const done = {};
    for (const [name, send] of steps) {
      try {
        done[name] = (await this._transact(send)).hash;
      } catch (error) {
        const sofar = Object.keys(done).join(', ') || 'nothing';
        throw new Error(`transferAdmin: ${name} failed (${error.shortMessage || error.message}); transferred so far: ${sofar}`, { cause: error });
      }
    }
    return done;
  }
}

module.exports = {
  OperatorClient,
  OperatorError,
  DEFAULT_POLICY,
  paymasterHash,
};
