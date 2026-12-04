/**
 * ZKP Module Integration Tests
 */

const assert = require('assert');
const path = require('path');
const snarkjs = require('snarkjs');

const { ZKPClient, messageFromHash, calculateLeaf, computeCommitment } = require('../../src/zkp');
const { generateSecret, deriveRegistrySecrets, deriveAccountSecret } = require('../../src/secret');

const FIELD_SIZE = BigInt(
  '21888242871839275222246405745257275088548364400416034343698204186575808495617'
);

describe('ZKP Module - Integration Tests', function () {
  this.timeout(300000);

  const circuitsPath = path.resolve(__dirname, '../../build/circuits');
  const client = new ZKPClient({ circuitsPath, merkleTreeLevel: 20 });
  const { secret, nullifier } = deriveRegistrySecrets(generateSecret());

  it('should generate and verify a registration proof', async function () {
    const leaf = await client.calculateLeaf(secret, nullifier);
    const leaves = [leaf, 2n, 3n, 4n];

    const merkleProof = await client.buildMerkleProof({ secret, nullifier, leaves });

    const message = messageFromHash('0x' + 'ab'.repeat(32)); // e.g. a userOpHash
    const input = {
      root: merkleProof.pathRoot,
      message,
      nullifier,
      secret,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    };

    const wasmPath = path.join(circuitsPath, 'register_js', 'register.wasm');
    const zkeyPath = path.join(circuitsPath, 'register_final.zkey');
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(
      input,
      wasmPath,
      zkeyPath
    );

    const verified = await client.verifyProofLocally(proof, publicSignals, 'register');
    assert.strictEqual(verified, true);
    // bound to the message
    const rebound = await client.verifyProofLocally(proof, [publicSignals[0], (message + 1n).toString()], 'register');
    assert.strictEqual(rebound, false);

    const result = await client.generateRegistrationProof({ secret, nullifier, leaves, message });
    assert.strictEqual(typeof result.proof, 'string');
    assert.strictEqual(result.proof.startsWith('0x'), true);
    assert.strictEqual(result.root, merkleProof.pathRoot);
    assert.deepStrictEqual(result.publicInputs, [merkleProof.pathRoot.toString(), message.toString()]);
  });

  it('should refuse to prove for a leaf that is not among the leaves', async function () {
    const leaves = [await calculateLeaf(secret, nullifier)];

    await assert.rejects(
      client.generateRegistrationProof({ secret, nullifier: nullifier + 1n, leaves, message: 1n }),
      /Not a member/
    );
  });

  it('should require a message', async function () {
    const leaves = [await calculateLeaf(secret, nullifier)];
    const value = deriveAccountSecret(generateSecret());

    await assert.rejects(client.generateRegistrationProof({ secret, nullifier, leaves }), /message is required/);
    await assert.rejects(client.generateCommitmentProof(value, {}), /message is required/);
    await assert.rejects(client.generateCommitmentProof(value, 'domain'), /options object/);
    // domain separation is in the derivation now
    await assert.rejects(client.generateCommitmentProof(value, { message: 1n, domain: 'UserData' }), /domain is no longer supported/);
  });

  it('should generate and verify a commitment proof', async function () {
    const value = deriveAccountSecret(generateSecret());
    const message = 7n;

    const wasmPath = path.join(circuitsPath, 'commitment_js', 'commitment.wasm');
    const zkeyPath = path.join(circuitsPath, 'commitment_final.zkey');
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(
      { secret: value, message },
      wasmPath,
      zkeyPath
    );

    const verified = await client.verifyProofLocally(proof, publicSignals, 'commitment');
    assert.strictEqual(verified, true);
    // public signals are [commitment, message]; the proof is bound to the message
    assert.strictEqual(publicSignals[1], message.toString());
    const rebound = await client.verifyProofLocally(proof, [publicSignals[0], '8'], 'commitment');
    assert.strictEqual(rebound, false);

    const result = await client.generateCommitmentProof(value, { message });
    assert.strictEqual(typeof result.proof, 'string');
    assert.strictEqual(result.proof.startsWith('0x'), true);
    assert.deepStrictEqual(result.publicInputs, publicSignals);
  });

  // A contract keeps computeCommitment(value), and the proof must show the same commitment or it
  // never verifies. Values up to p - 1 are hashed as they are, by both; nothing is reduced mod p.
  // (Before, a string of 32 bytes whose number was at least p failed this.) Random values cover
  // both signs of x (an earlier bug stored the packed point instead of x).
  it('should show computeCommitment(value) as the commitment, for values across the field', async function () {
    const values = [0n, 1n, (1n << 248n) - 1n, FIELD_SIZE - 1n,
      ...Array.from({ length: 8 }, () => deriveAccountSecret(generateSecret()))];

    for (const value of values) {
      const { publicInputs } = await client.generateCommitmentProof(value, { message: 0n });
      assert.strictEqual(BigInt(publicInputs[0]), await computeCommitment(value), `value ${value}`);
    }
  });
});
