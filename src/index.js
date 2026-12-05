/**
 * Identity Privacy SDK
 *
 * A SDK for privacy-preserving identity management on blockchain
 * using Zero-Knowledge Proofs and EIP-4337 Account Abstraction.
 *
 * @module identity-privacy-sdk
 */

const secret = require('./secret');
const identity = require('./identity');
const userOp = require('./userOp');
const zkp = require('./zkp');
const contracts = require('./contracts');
const utils = require('./utils');
const deploy = require('./deploy');
const operator = require('./operator');
const member = require('./member');

// Shorthand properties below, so that Node.js finds every name for `import { ... }` from an ES module
const { generateSecret } = secret;
const { createSmartAccount, registerUser } = identity;
const { generateRegistrationProof: generateProof } = zkp;
const { getUserOpHash, packUserOp } = userOp;

module.exports = {
  // Deployment of the whole system (operator side)
  deploy,

  // The operator's server: sponsoring, pre-verifying and submitting members' operations
  operator,

  // The member's device: operations through the Runner, UserData, ERC-1271 signatures
  member,

  // Member secrets and the values derived from them
  secret,

  // Identity management
  identity,

  // UserOperation handling (EIP-4337)
  userOp,

  // Zero-Knowledge Proof utilities
  zkp,

  // Contract addresses management
  contracts,

  // Utility functions
  utils,

  // Re-export commonly used functions for convenience
  generateSecret,
  createSmartAccount,
  registerUser,
  generateProof,
  getUserOpHash,
  packUserOp,
};
