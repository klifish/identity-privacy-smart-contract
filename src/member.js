/**
 * Member Module
 *
 * The member's side of operations through the shared Runner. It runs on the member's device, with
 * the member's secret, and talks to the operator's server (OperatorClient.handle in the operator
 * module). An operation takes two requests to the operator:
 *   1. prepare: the member names the call; the operator fills in the operation and signs it for
 *      its paymaster;
 *   2. submit: the member checks that the operation makes that call, proves membership for the
 *      operation's hash, and hands over the proof; the operator pre-verifies it and sends the
 *      operation.
 * The secret never leaves the device. The operator sees the call and the proof, and the proof does
 * not show which member made it.
 *
 * On top of this: calling and deploying contracts through the Runner, creating and updating the
 * member's UserData, and ERC-1271 signatures by the member's MyAccount.
 * @module member
 */

const { ethers } = require('ethers');
const { ABIs, AMOY_DEPLOYMENT } = require('./contracts');
const { ZKPClient, calculateLeaf, computeCommitment, messageFromHash } = require('./zkp');
const { parseSecret, deriveRegistrySecrets, deriveAccountSecret, deriveUserDataSecret } = require('./secret');
const { fromRpcUserOp, getUserOpHash, toRpcUserOp } = require('./userOp');
const { OperatorError } = require('./operator');
const USER_DATA = require('./artifacts/UserData.json');

const coder = ethers.AbiCoder.defaultAbiCoder();
const ERC1271_MAGIC_VALUE = '0x1626ba7e';
const CONTRACT_DEPLOYED = ethers.id('ContractDeployed(address)');
const COMMITMENT_ABI = ['function GetCommitment() external view returns (uint256)'];
// Every UserData made from the bytecode this package carries has this code hash
const USER_DATA_CODEHASH = ethers.keccak256(USER_DATA.deployedBytecode);
// The fields an operation needs before its hash can be computed
const OPERATION_FIELDS = [
  'nonce', 'callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas',
  'maxPriorityFeePerGas', 'paymasterVerificationGasLimit', 'paymasterPostOpGasLimit',
];

// The messages the contracts derive for a proof (UserData.updateMessage, MyAccount.signatureMessage),
// computed here for the address the member means. Asked of the contract at that address, a
// contract that only pretends to be a UserData or a MyAccount could answer with the message of
// the member's real one, and have the member prove for it.
function userDataUpdateMessage(chainId, userData, data, nonce) {
  return messageFromHash(ethers.keccak256(coder.encode(
    ['string', 'uint256', 'address', 'bytes32', 'uint256'],
    ['UserData.update', chainId, userData, ethers.keccak256(ethers.toUtf8Bytes(data)), nonce]
  )));
}

function accountSignatureMessage(chainId, account, hash) {
  return messageFromHash(ethers.keccak256(coder.encode(
    ['string', 'uint256', 'address', 'bytes32'],
    ['MyAccount.isValidSignature', chainId, account, hash]
  )));
}

// The result of an answer in the format of OperatorClient.handle; its error as an OperatorError
function resultOf(body, status) {
  if (body && typeof body === 'object' && body.error && typeof body.error === 'object') {
    throw new OperatorError(String(body.error.code), String(body.error.message), body.error.data);
  }
  if (!body || typeof body !== 'object' || !('result' in body) || status < 200 || status >= 300) {
    throw new Error(`The operator answered with HTTP ${status} and no result`);
  }
  return body.result;
}

/**
 * The operator's server over HTTP, as MemberClient talks to it: every request is a POST of
 * { method, params } as JSON, which the server answers with OperatorClient.handle.
 * @param {string} url - The server's endpoint
 * @param {Object} [options]
 * @param {Object} [options.headers] - Sent with every request, e.g. the application's session token
 * @param {Function} [options.fetch] - Default: the global fetch (Node.js 18 and browsers)
 * @returns {Function} (method, params) => Promise of the result. An error answer throws an
 *   OperatorError with the operator's code.
 */
function httpOperator(url, options = {}) {
  const { headers = {}, fetch: fetchFn = globalThis.fetch } = options;
  if (typeof url !== 'string' || url === '') throw new TypeError("httpOperator: url must be the address of the operator's server");
  if (typeof fetchFn !== 'function') throw new TypeError('httpOperator: there is no global fetch; pass options.fetch');
  return async (method, params) => {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(params === undefined ? { method } : { method, params }),
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      // not JSON, e.g. the error page of a proxy
    }
    return resultOf(body, response.status);
  };
}

// How to reach the operator: its server's URL, an OperatorClient in the same process, or a
// function (method, params) => result
function transportFor(operator) {
  if (typeof operator === 'string') return httpOperator(operator);
  if (typeof operator === 'function') return operator;
  if (operator && typeof operator.handle === 'function') {
    // The same JSON as over HTTP
    return async (method, params) => {
      const request = JSON.parse(JSON.stringify(params === undefined ? { method } : { method, params }));
      const { status, body, cause } = await operator.handle(request);
      if (cause) throw cause; // in the same process, the error's text is no secret
      return resultOf(body, status);
    };
  }
  throw new TypeError(
    "MemberClient: config.operator must be the URL of the operator's server, an OperatorClient, or a function (method, params) => result"
  );
}

// submit's result, with its numbers as bigints
function submitResult(json) {
  try {
    return { ...json, actualGasCost: BigInt(json.actualGasCost), actualGasUsed: BigInt(json.actualGasUsed) };
  } catch {
    throw new Error('The operator answered submit with a malformed result');
  }
}

/**
 * A member's client
 */
class MemberClient {
  #secret;

  /**
   * @param {Object} config - Configuration
   * @param {string} config.secret - The member's secret (see the secret module). It stays in this
   *   object, and leaves it only as proofs.
   * @param {string|Function|Object} [config.operator] - The operator: the URL of its server (see
   *   httpOperator), an OperatorClient in the same process, or a function (method, params) =>
   *   result. Needed for operations through the Runner.
   * @param {ethers.Provider} [config.provider] - Reads the chain: the registered leaves, and the
   *   state of UserData and MyAccount contracts. Nothing is sent through it, so any RPC endpoint
   *   will do. Without one, the leaves come from the operator, and updateUserData and
   *   signAsAccount cannot be used.
   * @param {Object} [config.deployment] - The deployment record (default: AMOY_DEPLOYMENT)
   * @param {string} [config.runner] - The Runner (default: the record's first)
   * @param {string} [config.circuitsPath] - see ZKPClient
   * @param {Object} [config.circuitFiles] - see ZKPClient
   */
  constructor(config = {}) {
    const { secret, operator, provider = null, deployment = AMOY_DEPLOYMENT, runner } = config;
    this.#secret = parseSecret(secret);
    this._send = operator === undefined ? null : transportFor(operator);
    if (provider !== null && typeof provider?.getNetwork !== 'function') {
      throw new TypeError('MemberClient: config.provider must be an ethers provider');
    }
    this.provider = provider;
    this.deployment = deployment;

    const c = deployment.contracts || {};
    for (const name of ['Registry', 'EntryPoint', 'VerifyingPaymaster']) {
      if (!c[name]) throw new Error(`MemberClient: the deployment record has no ${name}`);
    }
    if (deployment.chainId == null) throw new Error('MemberClient: the deployment record has no chainId');
    const runnerAddress = runner || (c.Runner && c.Runner[0]);
    if (!runnerAddress) throw new Error('MemberClient: the deployment record has no Runner');
    const optional = (address) => (address ? ethers.getAddress(address) : null);
    this.chainId = BigInt(deployment.chainId);
    this.addresses = {
      registry: ethers.getAddress(c.Registry),
      entryPoint: ethers.getAddress(c.EntryPoint),
      paymaster: ethers.getAddress(c.VerifyingPaymaster),
      runner: ethers.getAddress(runnerAddress),
      commitmentVerifier: optional(c.CommitmentVerifier),
      accountFactory: optional(c.AccountFactory),
    };
    // The UserData the deployment allows on the Runner, by code hash
    this.userDataCodehash = (deployment.runnerAllowlist?.codehashes?.UserData ?? USER_DATA_CODEHASH).toLowerCase();
    this.zkp = new ZKPClient({
      circuitsPath: config.circuitsPath,
      circuitFiles: config.circuitFiles,
      merkleTreeLevel: deployment.merkleTreeLevels,
    });
    this._runner = new ethers.Interface(ABIs.Runner);
    this._readyPromise = null;
  }

  // The provider is on the deployment's chain
  _ready() {
    if (!this.provider) return Promise.resolve();
    if (!this._readyPromise) {
      this._readyPromise = this.provider.getNetwork().then(({ chainId }) => {
        if (chainId !== this.chainId) {
          throw new Error(`MemberClient: the provider is on chain ${chainId}, the deployment on chain ${this.chainId}`);
        }
      });
      this._readyPromise.catch(() => { this._readyPromise = null; });
    }
    return this._readyPromise;
  }

  _request(method, params) {
    if (!this._send) throw new Error('MemberClient: no operator is configured (config.operator)');
    return this._send(method, params);
  }

  _requireProvider(name) {
    if (!this.provider) throw new Error(`MemberClient.${name} reads the chain: configure a provider (config.provider)`);
    return this.provider;
  }

  /**
   * The member's registry leaf: what the member hands to the operator to be registered
   * (OperatorClient.registerMember). It shows nothing about the secret.
   * @returns {Promise<bigint>}
   */
  async getLeaf() {
    const { secret, nullifier } = deriveRegistrySecrets(this.#secret);
    return calculateLeaf(secret, nullifier);
  }

  /**
   * The registered leaves in the order of the tree: from the registry's events since the record's
   * startBlock, or, without a provider, from the operator
   * @returns {Promise<bigint[]>}
   */
  async getLeaves() {
    if (!this.provider) {
      const leaves = await this._request('leaves');
      if (!Array.isArray(leaves)) throw new Error('The operator answered leaves without a list');
      return leaves.map((leaf) => BigInt(leaf));
    }
    await this._ready();
    const registry = new ethers.Contract(this.addresses.registry, ABIs.MerkleRegistry, this.provider);
    const events = await registry.queryFilter(registry.filters.UserRegistered(), this.deployment.startBlock ?? 0);
    return events.sort((a, b) => Number(a.args.index) - Number(b.args.index)).map((event) => BigInt(event.args.leaf));
  }

  /**
   * Whether the member's leaf is registered
   * @returns {Promise<boolean>}
   */
  async isRegistered() {
    const [leaf, leaves] = await Promise.all([this.getLeaf(), this.getLeaves()]);
    return leaves.includes(leaf);
  }

  /**
   * Have the Runner call a contract, as an operation the operator sponsors. The contract must be on
   * the Runner's allowlist. It sees the Runner as msg.sender, whichever member made the call.
   * @param {string} target - The contract
   * @param {string} data - The call data, e.g. from contract.interface.encodeFunctionData
   * @returns {Promise<Object>} - submit's result (see OperatorClient.submit)
   * @throws {OperatorError} - The operator refused the operation, or its execution failed
   *   (EXECUTION_FAILED, with the result in `data`)
   */
  async callThroughRunner(target, data) {
    if (typeof target !== 'string' || !ethers.isAddress(target) || BigInt(target) === 0n) {
      throw new TypeError('callThroughRunner: target must be the address of a contract (deployThroughRunner deploys one)');
    }
    if (typeof data !== 'string' || !ethers.isHexString(data, true)) throw new TypeError('callThroughRunner: data must be hex data');
    return this._throughRunner(ethers.getAddress(target), data);
  }

  /**
   * Have the Runner deploy a contract, as an operation the operator sponsors
   * @param {string} initCode - The contract's bytecode followed by its constructor arguments
   * @returns {Promise<Object>} - submit's result, and the new contract's `address`
   */
  async deployThroughRunner(initCode) {
    if (typeof initCode !== 'string' || !ethers.isHexString(initCode, true) || ethers.dataLength(initCode) === 0) {
      throw new TypeError("deployThroughRunner: initCode must be a contract's init code");
    }
    const result = await this._throughRunner(ethers.ZeroAddress, initCode);
    const log = result.logs.find((entry) =>
      ethers.getAddress(entry.address) === this.addresses.runner && entry.topics[0] === CONTRACT_DEPLOYED);
    if (!log) throw new Error(`The operation ${result.userOpHash} was executed, but the Runner reported no deployment`);
    return { ...result, address: ethers.getAddress(ethers.dataSlice(log.topics[1], 12)) };
  }

  /**
   * Create one of the member's UserData through the Runner. It stores `data` and the commitment
   * of deriveUserDataSecret(secret, { index }); only that value can update it.
   * @param {string} data
   * @param {Object} [options]
   * @param {number|bigint} [options.index=0] - Which of the member's UserData
   * @returns {Promise<Object>} - submit's result, and the UserData's `address`
   */
  async createUserData(data, options = {}) {
    if (typeof data !== 'string') throw new TypeError('createUserData: data must be a string');
    if (!this.addresses.commitmentVerifier) throw new Error('MemberClient: the deployment record has no CommitmentVerifier');
    if (USER_DATA_CODEHASH !== this.userDataCodehash) {
      throw new Error(
        `The deployment allows the UserData with code hash ${this.userDataCodehash} on the Runner, not this package's ` +
        `(${USER_DATA_CODEHASH}): the member could not update it`
      );
    }
    const commitment = await computeCommitment(deriveUserDataSecret(this.#secret, { index: options.index ?? 0 }));
    const args = coder.encode(['address', 'uint256', 'string'], [this.addresses.commitmentVerifier, commitment, data]);
    return this.deployThroughRunner(ethers.concat([USER_DATA.bytecode, args]));
  }

  /**
   * Update one of the member's UserData through the Runner, with a proof made for the new data
   * @param {string} address - The UserData
   * @param {string} data - The new data
   * @param {Object} [options]
   * @param {number|bigint} [options.index=0] - Which of the member's UserData it is
   * @returns {Promise<Object>} - submit's result
   */
  async updateUserData(address, data, options = {}) {
    const provider = this._requireProvider('updateUserData');
    if (typeof address !== 'string' || !ethers.isAddress(address)) throw new TypeError('updateUserData: address must be the address of a UserData');
    if (typeof data !== 'string') throw new TypeError('updateUserData: data must be a string');
    await this._ready();
    const target = ethers.getAddress(address);
    const index = options.index ?? 0;
    if (ethers.keccak256(await provider.getCode(target)) !== this.userDataCodehash) {
      throw new Error(`There is no UserData of this deployment at ${target}`);
    }
    const userData = new ethers.Contract(target, USER_DATA.abi, provider);
    const value = deriveUserDataSecret(this.#secret, { index });
    const commitment = new ethers.Contract(await userData.commitment(), COMMITMENT_ABI, provider);
    if ((await commitment.GetCommitment()) !== (await computeCommitment(value))) {
      throw new Error(`The UserData at ${target} is not the member's UserData number ${index}`);
    }
    const message = userDataUpdateMessage(this.chainId, target, data, await userData.nonce());
    const { proof } = await this.zkp.generateCommitmentProof(value, { message });
    return this.callThroughRunner(target, userData.interface.encodeFunctionData('update', [data, proof]));
  }

  /**
   * An ERC-1271 signature of `hash` by one of the member's accounts (MyAccount): a commitment
   * proof, made with the account's current commitment, for the account's signatureMessage(hash).
   * Whoever checks it calls isValidSignature(hash, signature) on the account. No transaction is
   * sent, and the operator is not involved.
   * @param {string} hash - 32 bytes, e.g. a challenge chosen by whoever checks the signature
   * @param {Object} [options]
   * @param {number|bigint} [options.accountIndex=0] - Which of the member's accounts
   * @param {number|bigint} [options.salt=1] - The salt the account was created with
   * @param {string} [options.account] - The account's address, if it was not created with this
   *   salt by the record's AccountFactory
   * @returns {Promise<{account: string, signature: string}>}
   */
  async signAsAccount(hash, options = {}) {
    const provider = this._requireProvider('signAsAccount');
    if (typeof hash !== 'string' || !ethers.isHexString(hash, 32)) throw new TypeError('signAsAccount: hash must be 32 bytes of hex');
    await this._ready();
    const { accountIndex = 0, salt = 1 } = options;
    let { account } = options;
    if (account === undefined) {
      if (!this.addresses.accountFactory) throw new Error('MemberClient: the deployment record has no AccountFactory');
      const factory = new ethers.Contract(this.addresses.accountFactory, ABIs.MyAccountFactory, provider);
      account = await factory.getSender(await computeCommitment(deriveAccountSecret(this.#secret, { accountIndex })), salt);
    }
    if (typeof account !== 'string' || !ethers.isAddress(account)) throw new TypeError('signAsAccount: options.account must be an address');
    account = ethers.getAddress(account);
    if (ethers.dataLength(await provider.getCode(account)) === 0) throw new Error(`There is no account at ${account}`);

    // The current commitment is number countId - 1 (see MyAccount.UpdateCommitment)
    const myAccount = new ethers.Contract(account, ABIs.MyAccount, provider);
    const value = deriveAccountSecret(this.#secret, { accountIndex, countId: (await myAccount.GetCountId()) - 1n });
    if ((await myAccount.GetCommitment()) !== (await computeCommitment(value))) {
      throw new Error(`The account at ${account} is not the member's account number ${accountIndex}`);
    }
    const { proof: signature } = await this.zkp.generateCommitmentProof(value, {
      message: accountSignatureMessage(this.chainId, account, hash),
    });
    if ((await myAccount.isValidSignature(hash, signature)) !== ERC1271_MAGIC_VALUE) {
      throw new Error(`The account at ${account} does not accept the signature`);
    }
    return { account, signature };
  }

  // An operation of the Runner: prepare, check, prove, submit
  async _throughRunner(dest, data) {
    await this._ready();
    const callData = this._runner.encodeFunctionData('execute', [dest, 0, data]);
    const prepared = await this._request('prepare', { sender: this.addresses.runner, callData });
    const userOp = this._checkPrepared(prepared, callData);
    const userOpHash = getUserOpHash(userOp, this.addresses.entryPoint, this.chainId);
    const { proof } = await this.zkp.generateRegistrationProof({
      ...deriveRegistrySecrets(this.#secret),
      leaves: await this.getLeaves(),
      message: messageFromHash(userOpHash),
    });

    let result;
    try {
      result = submitResult(await this._request('submit', { userOp: toRpcUserOp(userOp), proof }));
    } catch (error) {
      if (error instanceof OperatorError && error.code === 'EXECUTION_FAILED' && error.data) {
        try {
          error.data = submitResult(error.data);
        } catch {
          // keep the data as the operator sent it
        }
      }
      throw error;
    }
    if (String(result.userOpHash).toLowerCase() !== userOpHash) {
      throw new Error(`The operator reported the operation ${result.userOpHash}, not ${userOpHash}`);
    }
    return result;
  }

  // The operation the operator prepared must make the call the member asked for, as an operation
  // of the deployment's Runner sponsored by its paymaster: the proof authorizes whatever operation
  // it is made for.
  _checkPrepared(prepared, callData) {
    let userOp;
    try {
      userOp = fromRpcUserOp(prepared);
    } catch (error) {
      throw new Error(`The operator answered prepare with a malformed operation: ${error.message}`);
    }
    const differs = (field) => new Error(`The operation the operator prepared differs from the request (${field}); it was not proved`);
    if (userOp.sender !== this.addresses.runner) throw differs('sender');
    if (userOp.callData !== callData.toLowerCase()) throw differs('callData');
    if (userOp.factory !== undefined) throw differs('factory');
    if (userOp.paymaster !== this.addresses.paymaster) throw differs('paymaster');
    if (userOp.signature !== '0x') throw differs('signature');
    for (const key of OPERATION_FIELDS) {
      if (typeof userOp[key] !== 'bigint') throw new Error(`The operator answered prepare with an operation without ${key}`);
    }
    return userOp;
  }
}

module.exports = {
  MemberClient,
  httpOperator,
};
