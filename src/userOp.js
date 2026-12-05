/**
 * UserOperation Module (EIP-4337)
 *
 * Handles UserOperation creation, packing, hashing, and submission
 * @module userOp
 */

const { ethers } = require('ethers');

/**
 * Default values for UserOperation fields
 */
const DefaultsForUserOp = {
  sender: ethers.ZeroAddress,
  nonce: 0,
  initCode: '0x',
  callData: '0x',
  callGasLimit: 0,
  verificationGasLimit: 150000,
  preVerificationGas: 21000,
  maxFeePerGas: 0,
  maxPriorityFeePerGas: 1e9,
  paymaster: ethers.ZeroAddress,
  paymasterData: '0x',
  paymasterVerificationGasLimit: 3e5,
  paymasterPostOpGasLimit: 0,
  signature: '0x',
};

/**
 * A well-formed ECDSA signature (from a throwaway key) that stands in for the paymaster's
 * signature while the gas is estimated. A signature that recovers no address, such as 65 zero
 * bytes, makes the VerifyingPaymaster revert; a wrong signer only fails its check, which the
 * estimate tolerates. It has the real signature's length, so preVerificationGas stays the same.
 */
const DUMMY_SIGNATURE = new ethers.SigningKey(ethers.id('identity-privacy-sdk dummy signer'))
  .sign(ethers.id('gas estimate')).serialized;

// VerifyingPaymaster data: abi.encode(validUntil, validAfter), then the signer's signature.
const encodeTimeRange = (validUntil = 0, validAfter = 0) =>
  ethers.AbiCoder.defaultAbiCoder().encode(['uint48', 'uint48'], [validUntil, validAfter]);

/**
 * Fill missing UserOperation fields with defaults
 * @param {Object} op - Partial UserOperation
 * @param {Object} defaults - Default values (optional)
 * @returns {Object} - Complete UserOperation
 */
function fillUserOpDefaults(op, defaults = DefaultsForUserOp) {
  const partial = { ...op };

  // Remove null/undefined values
  for (const key in partial) {
    if (partial[key] == null) {
      delete partial[key];
    }
  }

  return { ...defaults, ...partial };
}

/**
 * Pack account gas limits into bytes32
 * @param {number|bigint} verificationGasLimit
 * @param {number|bigint} callGasLimit
 * @returns {string} - Packed bytes32
 */
function packAccountGasLimits(verificationGasLimit, callGasLimit) {
  const verificationGasLimitHex = ethers.zeroPadValue(ethers.toBeHex(verificationGasLimit), 16);
  const callGasLimitHex = ethers.zeroPadValue(ethers.toBeHex(callGasLimit), 16);
  return ethers.concat([verificationGasLimitHex, callGasLimitHex]);
}

/**
 * Pack paymaster data
 * @param {string} paymaster - Paymaster address
 * @param {number|bigint} paymasterVerificationGasLimit
 * @param {number|bigint} postOpGasLimit
 * @param {string} paymasterData - Additional data
 * @returns {string} - Packed paymaster data
 */
function packPaymasterData(paymaster, paymasterVerificationGasLimit, postOpGasLimit, paymasterData) {
  return ethers.concat([
    paymaster,
    ethers.zeroPadValue(ethers.toBeHex(paymasterVerificationGasLimit), 16),
    ethers.zeroPadValue(ethers.toBeHex(postOpGasLimit), 16),
    paymasterData,
  ]);
}

// Whether the operation names a paymaster (the zero address counts as none).
function hasPaymaster(userOp) {
  return userOp.paymaster != null && userOp.paymaster !== '0x' && BigInt(userOp.paymaster) !== 0n;
}

// The initCode, given as such or as factory and factoryData (the v0.7 RPC fields).
function initCodeOf(userOp) {
  if (userOp.factory) return ethers.concat([userOp.factory, userOp.factoryData || '0x']);
  return userOp.initCode || '0x';
}

/**
 * The UserOperation in the form the v0.7 bundler RPC methods take (eth_sendUserOperation,
 * eth_estimateUserOperationGas): numbers as hex quantities, the initCode as factory and
 * factoryData, and the paymaster fields only when there is a paymaster. Fields that are not set
 * are left out.
 * @param {Object} userOp - UserOperation (unpacked fields)
 * @returns {Object} - JSON-serializable RPC object
 */
function toRpcUserOp(userOp) {
  const rpc = { sender: userOp.sender };
  if (userOp.nonce != null) rpc.nonce = ethers.toQuantity(userOp.nonce);
  const initCode = ethers.getBytes(initCodeOf(userOp));
  if (initCode.length > 0) {
    rpc.factory = ethers.getAddress(ethers.hexlify(initCode.slice(0, 20)));
    rpc.factoryData = ethers.hexlify(initCode.slice(20));
  }
  rpc.callData = userOp.callData ?? '0x';
  for (const key of ['callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas', 'maxPriorityFeePerGas']) {
    if (userOp[key] != null) rpc[key] = ethers.toQuantity(userOp[key]);
  }
  if (hasPaymaster(userOp)) {
    rpc.paymaster = ethers.getAddress(userOp.paymaster);
    for (const key of ['paymasterVerificationGasLimit', 'paymasterPostOpGasLimit']) {
      if (userOp[key] != null) rpc[key] = ethers.toQuantity(userOp[key]);
    }
    rpc.paymasterData = userOp.paymasterData ?? '0x';
  }
  rpc.signature = userOp.signature ?? '0x';
  return rpc;
}

const RPC_QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/;

/**
 * The inverse of toRpcUserOp: numbers as bigints, addresses checksummed. Fields that are not set
 * stay unset. Throws a TypeError for a field of the wrong form, so that a server can refuse a
 * malformed request.
 * @param {Object} rpc - UserOperation in the v0.7 RPC form (e.g. parsed from JSON)
 * @returns {Object} - UserOperation (unpacked fields)
 */
function fromRpcUserOp(rpc) {
  if (rpc === null || typeof rpc !== 'object') throw new TypeError('UserOperation: expected an object');
  const address = (key) => {
    if (typeof rpc[key] !== 'string' || !ethers.isAddress(rpc[key])) throw new TypeError(`UserOperation.${key} must be an address`);
    return ethers.getAddress(rpc[key]);
  };
  const data = (key) => {
    const value = rpc[key] ?? '0x';
    if (typeof value !== 'string' || !ethers.isHexString(value) || value.length % 2 !== 0) {
      throw new TypeError(`UserOperation.${key} must be hex data`);
    }
    return value.toLowerCase();
  };
  const quantity = (key) => {
    if (typeof rpc[key] !== 'string' || !RPC_QUANTITY.test(rpc[key])) throw new TypeError(`UserOperation.${key} must be a hex quantity`);
    return BigInt(rpc[key]);
  };

  const userOp = { sender: address('sender') };
  if (rpc.nonce != null) userOp.nonce = quantity('nonce');
  if (rpc.factory != null) {
    userOp.factory = address('factory');
    userOp.factoryData = data('factoryData');
  }
  userOp.callData = data('callData');
  for (const key of ['callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas', 'maxPriorityFeePerGas']) {
    if (rpc[key] != null) userOp[key] = quantity(key);
  }
  if (rpc.paymaster != null) {
    userOp.paymaster = address('paymaster');
    for (const key of ['paymasterVerificationGasLimit', 'paymasterPostOpGasLimit']) {
      if (rpc[key] != null) userOp[key] = quantity(key);
    }
    userOp.paymasterData = data('paymasterData');
  }
  userOp.signature = data('signature');
  return userOp;
}

/**
 * Pack UserOperation into EIP-4337 v0.7 format
 * @param {Object} userOp - UserOperation object
 * @returns {Object} - Packed UserOperation
 */
function packUserOp(userOp) {
  const accountGasLimits = packAccountGasLimits(userOp.verificationGasLimit, userOp.callGasLimit);
  const gasFees = packAccountGasLimits(userOp.maxPriorityFeePerGas, userOp.maxFeePerGas);

  let paymasterAndData = '0x';
  if (hasPaymaster(userOp)) {
    paymasterAndData = packPaymasterData(
      userOp.paymaster,
      userOp.paymasterVerificationGasLimit,
      userOp.paymasterPostOpGasLimit,
      userOp.paymasterData || '0x'
    );
  }

  return {
    sender: userOp.sender,
    nonce: userOp.nonce,
    callData: userOp.callData,
    accountGasLimits,
    initCode: initCodeOf(userOp),
    preVerificationGas: userOp.preVerificationGas,
    gasFees,
    paymasterAndData,
    signature: userOp.signature,
  };
}

/**
 * Encode UserOperation for hashing/signing
 * @param {Object} userOp - UserOperation object
 * @param {boolean} forSignature - Whether encoding for signature
 * @returns {string} - Encoded data
 */
function encodeUserOp(userOp, forSignature = true) {
  const packedUserOp = packUserOp(userOp);

  if (forSignature) {
    return ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'uint256', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'bytes32', 'bytes32'],
      [
        packedUserOp.sender,
        packedUserOp.nonce,
        ethers.keccak256(packedUserOp.initCode),
        ethers.keccak256(packedUserOp.callData),
        packedUserOp.accountGasLimits,
        packedUserOp.preVerificationGas,
        packedUserOp.gasFees,
        ethers.keccak256(packedUserOp.paymasterAndData),
      ]
    );
  } else {
    return ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'uint256', 'bytes', 'bytes', 'bytes32', 'uint256', 'bytes32', 'bytes', 'bytes'],
      [
        packedUserOp.sender,
        packedUserOp.nonce,
        packedUserOp.initCode,
        packedUserOp.callData,
        packedUserOp.accountGasLimits,
        packedUserOp.preVerificationGas,
        packedUserOp.gasFees,
        packedUserOp.paymasterAndData,
        packedUserOp.signature,
      ]
    );
  }
}

/**
 * Calculate UserOperation hash
 * @param {Object} op - UserOperation object
 * @param {string} entryPoint - EntryPoint contract address
 * @param {number|bigint} chainId - Chain ID
 * @returns {string} - UserOperation hash
 */
function getUserOpHash(op, entryPoint, chainId) {
  const userOpHash = ethers.keccak256(encodeUserOp(op, true));
  const enc = ethers.AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'address', 'uint256'],
    [userOpHash, entryPoint, chainId]
  );
  return ethers.keccak256(enc);
}

/**
 * Generate call data for account execute function
 * @param {string} dest - Destination address
 * @param {number|bigint} value - ETH value to send
 * @param {string} func - Encoded function call data
 * @returns {string} - Encoded execute call data
 */
function getCallData(dest, value, func) {
  const executeInterface = new ethers.Interface([
    'function execute(address dest, uint256 value, bytes calldata func) external',
  ]);
  return executeInterface.encodeFunctionData('execute', [dest, value, func]);
}

/**
 * A UserOperation template for `sender`. Gas limits and fees are left out for fillUserOp. With a
 * paymaster, the paymaster data holds the time range and DUMMY_SIGNATURE; the paymaster's signer
 * replaces it once the other fields are final.
 * @param {string} sender - Sender address
 * @param {string} [paymaster] - VerifyingPaymaster address
 * @param {Object} [options] - { validUntil, validAfter } for the paymaster data
 * @returns {Object} - UserOperation template
 */
function getDefaultUserOp(sender, paymaster, options = {}) {
  const { validUntil = 0, validAfter = 0 } = options;
  const userOp = { sender, callData: '0x', signature: '0x' };
  if (paymaster) {
    userOp.paymaster = paymaster;
    userOp.paymasterData = ethers.concat([encodeTimeRange(validUntil, validAfter), DUMMY_SIGNATURE]);
  }
  return userOp;
}

// The accounts of this system validate a proof that was pre-verified on chain
// (preVerifySignature). The bundler's estimate runs before that and takes the shorter path, so the
// verification gas gets a fixed addition; the other estimates get a percentage.
const VERIFICATION_GAS_MARGIN = 50_000n;
const withPercent = (value, percent) => (BigInt(value) * BigInt(percent)) / 100n;

/**
 * UserOperation client for building and sending operations
 */
class UserOpClient {
  /**
   * Create a UserOpClient
   * @param {Object} config - Configuration
   * @param {string} [config.rpcUrl] - RPC endpoint
   * @param {ethers.Provider} [config.provider] - Provider to use instead of rpcUrl
   * @param {string} [config.bundlerUrl] - ERC-4337 bundler endpoint (Alchemy: the RPC URL)
   * @param {string} config.entryPointAddress - EntryPoint (v0.7) address
   * @param {number|bigint} config.chainId - Chain ID
   */
  constructor(config) {
    this.provider = config.provider || new ethers.JsonRpcProvider(config.rpcUrl);
    this.bundlerUrl = config.bundlerUrl;
    this.entryPointAddress = config.entryPointAddress;
    this.chainId = config.chainId;
    this.requestId = 0;
  }

  /**
   * Calculate UserOp hash
   * @param {Object} userOp - UserOperation
   * @returns {string} - Hash
   */
  getUserOpHash(userOp) {
    return getUserOpHash(userOp, this.entryPointAddress, this.chainId);
  }

  /**
   * Pack a UserOperation
   * @param {Object} userOp - UserOperation
   * @returns {Object} - Packed UserOp
   */
  packUserOp(userOp) {
    return packUserOp(userOp);
  }

  /**
   * Call a JSON-RPC method of the bundler
   * @param {string} method - e.g. eth_sendUserOperation
   * @param {Array} params - JSON-serializable (see toRpcUserOp)
   * @returns {Promise<any>} - The result; a JSON-RPC error is thrown
   */
  async bundlerRequest(method, params) {
    if (!this.bundlerUrl) {
      throw new Error(`${method} needs a bundler: set bundlerUrl`);
    }
    const response = await fetch(this.bundlerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.requestId, method, params }),
    });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`Bundler error in ${method}: HTTP ${response.status} ${text.slice(0, 200)}`);
    }
    if (body.error) {
      const data = body.error.data ? ` ${JSON.stringify(body.error.data)}` : '';
      throw new Error(`Bundler error in ${method}: ${body.error.message || 'unknown error'}${data}`);
    }
    return body.result;
  }

  /**
   * Current fees. The priority fee is the larger of the node's (eth_maxPriorityFeePerGas) and the
   * minimum the bundler accepts (rundler_maxPriorityFeePerGas, on Alchemy's bundler), plus 10%.
   * maxFeePerGas is twice the base fee plus the priority fee, so the operation stays valid while
   * the base fee rises.
   * @returns {Promise<{maxFeePerGas: bigint, maxPriorityFeePerGas: bigint}>}
   */
  async getFees() {
    const [feeData, block] = await Promise.all([this.provider.getFeeData(), this.provider.getBlock('latest')]);
    let priorityFee = feeData.maxPriorityFeePerGas ?? BigInt(DefaultsForUserOp.maxPriorityFeePerGas);
    if (this.bundlerUrl) {
      try {
        const required = BigInt(await this.bundlerRequest('rundler_maxPriorityFeePerGas', []));
        if (required > priorityFee) priorityFee = required;
      } catch {
        // another bundler: the node's priority fee has to do
      }
    }
    priorityFee = withPercent(priorityFee, 110);
    return { maxPriorityFeePerGas: priorityFee, maxFeePerGas: (block.baseFeePerGas ?? 0n) * 2n + priorityFee };
  }

  /**
   * The bundler's gas estimate (eth_estimateUserOperationGas). The paymaster has not signed yet:
   * its signature is replaced by DUMMY_SIGNATURE, after the time range of the paymaster data.
   * @param {Object} userOp - UserOperation; its gas limits are ignored
   * @returns {Promise<{callGasLimit: bigint, verificationGasLimit: bigint, preVerificationGas: bigint,
   *   paymasterVerificationGasLimit?: bigint}>}
   */
  async estimateUserOperationGas(userOp) {
    const op = { ...userOp };
    for (const key of ['callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'paymasterVerificationGasLimit']) {
      delete op[key];
    }
    if (hasPaymaster(op)) {
      const data = ethers.getBytes(op.paymasterData || '0x');
      const timeRange = data.length >= 64 ? data.slice(0, 64) : encodeTimeRange();
      op.paymasterData = ethers.concat([timeRange, DUMMY_SIGNATURE]);
      op.paymasterPostOpGasLimit = op.paymasterPostOpGasLimit ?? DefaultsForUserOp.paymasterPostOpGasLimit;
    }
    const estimate = await this.bundlerRequest('eth_estimateUserOperationGas', [toRpcUserOp(op), this.entryPointAddress]);
    const gas = {
      callGasLimit: BigInt(estimate.callGasLimit),
      verificationGasLimit: BigInt(estimate.verificationGasLimit),
      preVerificationGas: BigInt(estimate.preVerificationGas),
    };
    if (estimate.paymasterVerificationGasLimit != null) {
      gas.paymasterVerificationGasLimit = BigInt(estimate.paymasterVerificationGasLimit);
    }
    return gas;
  }

  /**
   * Fill in the nonce, fees and gas limits that are not set. With a bundlerUrl the gas limits come
   * from the bundler's estimate, with margins; without one, the node estimates the call and the
   * other limits are defaults. Fill before the paymaster signs and before the proof is made: both
   * cover these fields.
   * @param {Object} userOp - Partial UserOperation
   * @param {Object|string} [options] - Options (a string is taken as getNonceFunction, the former
   *   second parameter)
   * @param {bigint} [options.nonceKey] - Take the nonce from this EntryPoint nonce key. Use a fresh
   *   randomNonceKey() for the shared Runner: users of one key sequence invalidate each other's
   *   pending operations (and with them the proofs made for their userOpHash)
   * @param {string} [options.getNonceFunction='getNonce'] - Account function for the key-0 nonce
   * @returns {Promise<Object>} - Filled UserOperation
   */
  async fillUserOp(userOp, options = {}) {
    const { nonceKey, getNonceFunction = 'getNonce' } =
      typeof options === 'string' ? { getNonceFunction: options } : options;
    const op1 = { ...userOp };

    // Get nonce if not provided
    if (op1.nonce == null) {
      if (nonceKey != null) {
        const entryPoint = new ethers.Contract(
          this.entryPointAddress,
          ['function getNonce(address sender, uint192 key) view returns (uint256)'],
          this.provider
        );
        op1.nonce = await entryPoint.getNonce(op1.sender, nonceKey);
      } else {
        const accountContract = new ethers.Contract(
          op1.sender,
          [`function ${getNonceFunction}() view returns(uint256)`],
          this.provider
        );
        op1.nonce = await accountContract[getNonceFunction]();
      }
    }

    if (op1.maxFeePerGas == null || op1.maxPriorityFeePerGas == null) {
      const fees = await this.getFees();
      if (op1.maxPriorityFeePerGas == null) {
        op1.maxPriorityFeePerGas = op1.maxFeePerGas == null || fees.maxPriorityFeePerGas <= BigInt(op1.maxFeePerGas)
          ? fees.maxPriorityFeePerGas
          : BigInt(op1.maxFeePerGas);
      }
      if (op1.maxFeePerGas == null) {
        op1.maxFeePerGas = fees.maxFeePerGas - fees.maxPriorityFeePerGas + BigInt(op1.maxPriorityFeePerGas);
      }
    }

    const paymaster = hasPaymaster(op1);
    const missing = ['callGasLimit', 'verificationGasLimit', 'preVerificationGas'].some((key) => op1[key] == null)
      || (paymaster && op1.paymasterVerificationGasLimit == null);
    if (missing && this.bundlerUrl) {
      const estimate = await this.estimateUserOperationGas(op1);
      op1.verificationGasLimit ??= estimate.verificationGasLimit + VERIFICATION_GAS_MARGIN;
      op1.callGasLimit ??= withPercent(estimate.callGasLimit, 120);
      op1.preVerificationGas ??= withPercent(estimate.preVerificationGas, 110);
      if (paymaster) {
        op1.paymasterVerificationGasLimit ??= withPercent(estimate.paymasterVerificationGasLimit ?? 100_000n, 120);
      }
    } else if (op1.callGasLimit == null && op1.callData != null) {
      // no bundler: the node estimates the call as the EntryPoint makes it
      op1.callGasLimit = await this.provider.estimateGas({
        from: this.entryPointAddress,
        to: op1.sender,
        data: op1.callData,
      });
    }
    if (paymaster) {
      op1.paymasterVerificationGasLimit ??= DefaultsForUserOp.paymasterVerificationGasLimit;
      op1.paymasterPostOpGasLimit ??= DefaultsForUserOp.paymasterPostOpGasLimit;
    }

    return fillUserOpDefaults(op1);
  }

  /**
   * Send a UserOperation to the bundler (eth_sendUserOperation with the v0.7 fields)
   * @param {Object} userOp - UserOperation to send
   * @returns {Promise<{result: string}>} - result: the userOpHash
   */
  async sendUserOperation(userOp) {
    const userOpHash = await this.bundlerRequest('eth_sendUserOperation', [toRpcUserOp(userOp), this.entryPointAddress]);
    return { result: userOpHash };
  }

  /**
   * The bundler's receipt of a UserOperation (eth_getUserOperationReceipt), or null while it is not
   * included. `success` is false if the execution failed: handleOps does not revert then.
   * @param {string} userOpHash - UserOperation hash
   * @returns {Promise<Object|null>}
   */
  async getUserOperationReceipt(userOpHash) {
    return this.bundlerRequest('eth_getUserOperationReceipt', [userOpHash]);
  }

  /**
   * Wait until the UserOperation is included and return its transaction hash. Throws if its
   * execution failed (the error's `receipt` is the bundler's receipt), or after maxAttempts.
   * @param {string} userOpHash - UserOperation hash
   * @param {number} maxAttempts - Max retry attempts
   * @param {number} delayMs - Delay between retries
   * @returns {Promise<string>} - Transaction hash
   */
  async waitForUserOperation(userOpHash, maxAttempts = 20, delayMs = 3000) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const receipt = await this.getUserOperationReceipt(userOpHash);
      if (receipt) {
        const transactionHash = receipt.receipt.transactionHash;
        if (!receipt.success) {
          const reason = receipt.reason && receipt.reason !== '0x' ? `: ${receipt.reason}` : '';
          const error = new Error(`UserOperation ${userOpHash} was included (transaction ${transactionHash}) but its execution failed${reason}`);
          error.receipt = receipt;
          throw error;
        }
        return transactionHash;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    throw new Error(`Timeout: UserOperation ${userOpHash} was not included after ${maxAttempts} attempts`);
  }
}

/**
 * A random 192-bit EntryPoint nonce key. With a fresh key per operation, operations sent through
 * the shared Runner neither collide nor reveal a per-user sequence number.
 * @returns {bigint}
 */
function randomNonceKey() {
  return BigInt(ethers.hexlify(ethers.randomBytes(24)));
}

module.exports = {
  randomNonceKey,
  DUMMY_SIGNATURE,
  DefaultsForUserOp,
  fillUserOpDefaults,
  packAccountGasLimits,
  packPaymasterData,
  packUserOp,
  toRpcUserOp,
  fromRpcUserOp,
  encodeUserOp,
  getUserOpHash,
  getCallData,
  getDefaultUserOp,
  UserOpClient,
};
