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

module.exports = {
  // Deployment of the whole system (operator side)
  deploy,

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
  generateSecret: secret.generateSecret,
  createSmartAccount: identity.createSmartAccount,
  registerUser: identity.registerUser,
  generateProof: zkp.generateRegistrationProof,
  getUserOpHash: userOp.getUserOpHash,
  packUserOp: userOp.packUserOp,
};
