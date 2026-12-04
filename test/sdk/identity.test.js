/**
 * Identity Module Tests
 *
 * - Unit tests for calculateLeaf (the member's registry leaf)
 * - The IdentityClient against the contracts, on Hardhat's in-process network
 *
 *   npx hardhat test test/sdk/identity.test.js
 */

const { expect } = require('chai');
const { ethers } = require('hardhat');
const circomlibjs = require('circomlibjs');
const path = require('path');
const { IdentityClient, calculateLeaf } = require('../../src/identity');
const { ZKPClient, messageFromHash, calculateLeaf: leafOf, computeCommitment } = require('../../src/zkp');
const { generateSecret, deriveRegistrySecrets, deriveAccountSecret } = require('../../src/secret');

/**
 * Unit Tests - No blockchain required
 */
describe('Identity Module - Unit Tests', function () {
  this.timeout(30000);

  describe('calculateLeaf', function () {
    it("should be the leaf of the member's derived registry secret and nullifier", async function () {
      const secret = generateSecret();
      const { secret: leafSecret, nullifier } = deriveRegistrySecrets(secret);

      expect(await calculateLeaf(secret)).to.equal(await leafOf(leafSecret, nullifier));
    });

    it('should be the same for the same secret and differ between members', async function () {
      const secret = generateSecret();

      expect(await calculateLeaf(secret)).to.equal(await calculateLeaf(secret));
      expect(await calculateLeaf(secret)).to.not.equal(await calculateLeaf(generateSecret()));
    });

    it('should refuse a secret a person chose', async function () {
      await expect(calculateLeaf('my-secret')).to.be.rejectedWith(/0x followed by 64 hex digits/);
    });
  });

  describe('IdentityClient', function () {
    it('should be importable', function () {
      expect(typeof IdentityClient).to.equal('function');
    });

    it('should throw error when creating without config', function () {
      expect(() => new IdentityClient({})).to.throw(Error);
    });
  });
});

/**
 * Integration Tests - the contracts on Hardhat's in-process network
 */
describe('Identity Module - Integration Tests', function () {
  this.timeout(120000);

  const MERKLE_TREE_LEVEL = 20;
  const ENTRY_POINT = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
  const SEED = 'mimcsponge';
  const circuitsPath = path.join(__dirname, '..', '..', 'build', 'circuits');

  let identityClient;
  let registry;

  before(async function () {
    const [deployer] = await ethers.getSigners();
    const deploy = async (factory, ...args) => (await factory.deploy(...args)).waitForDeployment();

    const hasher = await deploy(new ethers.ContractFactory(
      circomlibjs.mimcSpongecontract.abi, circomlibjs.mimcSpongecontract.createCode(SEED, 220), deployer));
    const registerVerifier = await deploy(await ethers.getContractFactory('RegisterGroth16Verifier'));
    const commitmentVerifier = await deploy(await ethers.getContractFactory('CommitmentGroth16Verifier'));
    registry = await deploy(await ethers.getContractFactory('MerkleRegistry'),
      MERKLE_TREE_LEVEL, await hasher.getAddress(), await registerVerifier.getAddress());
    const accountFactory = await deploy(await ethers.getContractFactory('MyAccountFactory'),
      ENTRY_POINT, await commitmentVerifier.getAddress(), 0);

    identityClient = new IdentityClient({
      signer: deployer,
      accountFactoryAddress: await accountFactory.getAddress(),
      registryAddress: await registry.getAddress(),
    });
  });

  describe('getSender', function () {
    const commitmentOf = async (secret) => computeCommitment(deriveAccountSecret(secret));

    it('should return a valid address for a commitment', async function () {
      const predictedAddress = await identityClient.getSender(await commitmentOf(generateSecret()), 1);
      expect(ethers.isAddress(predictedAddress)).to.be.true;
    });

    it('should return same address for same commitment and salt', async function () {
      const commitment = await commitmentOf(generateSecret());
      expect(await identityClient.getSender(commitment, 1)).to.equal(await identityClient.getSender(commitment, 1));
    });

    it('should return different addresses for different salts', async function () {
      const commitment = await commitmentOf(generateSecret());
      expect(await identityClient.getSender(commitment, 1)).to.not.equal(await identityClient.getSender(commitment, 2));
    });

    it('should return different addresses for different commitments', async function () {
      const address1 = await identityClient.getSender(await commitmentOf(generateSecret()), 1);
      const address2 = await identityClient.getSender(await commitmentOf(generateSecret()), 1);
      expect(address1).to.not.equal(address2);
    });
  });

  describe('createSmartAccount', function () {
    it('should create an account whose commitment is that of the derived value', async function () {
      const secret = generateSecret();

      const result = await identityClient.createSmartAccount(secret, { salt: 1 });

      expect(result.deployed).to.be.true;
      expect(ethers.isAddress(result.address)).to.be.true;
      expect(result.commitment).to.equal(await computeCommitment(deriveAccountSecret(secret, { accountIndex: 0, countId: 0 })));
      const account = await ethers.getContractAt('MyAccount', result.address);
      expect(await account.GetCommitment()).to.equal(result.commitment);
      expect(await account.countId()).to.equal(1n); // the current commitment is number countId - 1 = 0
    });

    it('should return existing account without force flag', async function () {
      const secret = generateSecret();

      const result1 = await identityClient.createSmartAccount(secret, { salt: 1 });
      expect(result1.deployed).to.be.true;

      const result2 = await identityClient.createSmartAccount(secret, { salt: 1 });
      expect(result2.deployed).to.be.false;
      expect(result2.address).to.equal(result1.address);
    });

    it('should give the member separate accounts by accountIndex', async function () {
      const secret = generateSecret();

      const result0 = await identityClient.createSmartAccount(secret, { accountIndex: 0 });
      const result1 = await identityClient.createSmartAccount(secret, { accountIndex: 1 });

      expect(result1.deployed).to.be.true;
      expect(result1.address).to.not.equal(result0.address);
      expect(result1.commitment).to.not.equal(result0.commitment);
    });

    it('should create accounts with different salts', async function () {
      const secret = generateSecret();

      const result1 = await identityClient.createSmartAccount(secret, { salt: 1 });
      const result2 = await identityClient.createSmartAccount(secret, { salt: 2 });

      expect(result1.address).to.not.equal(result2.address);
    });

    it('should refuse the former countId option', async function () {
      await expect(identityClient.createSmartAccount(generateSecret(), { countId: 1 })).to.be.rejectedWith(/accountIndex/);
    });

    // The whole chain: the commitment the client put in the account, and a proof made with the
    // value it was derived from (here an ERC-1271 signature).
    it('should create an account that accepts a proof made with the derived value', async function () {
      const secret = generateSecret();
      const { address } = await identityClient.createSmartAccount(secret, { accountIndex: 2 });
      const account = await ethers.getContractAt('MyAccount', address);
      const hash = ethers.id('login challenge');
      const zkp = new ZKPClient({ circuitsPath });
      const signWith = async (value) =>
        (await zkp.generateCommitmentProof(value, { message: await account.signatureMessage(hash) })).proof;

      const current = deriveAccountSecret(secret, { accountIndex: 2, countId: (await account.countId()) - 1n });
      expect(await account.isValidSignature(hash, await signWith(current))).to.equal('0x1626ba7e');
      // the value of another account of the same member is no signature for this one
      expect(await account.isValidSignature(hash, await signWith(deriveAccountSecret(secret)))).to.equal('0xffffffff');
    });
  });

  describe('registerUser', function () {
    const secret = generateSecret();

    it("should register the member's leaf", async function () {
      const result = await identityClient.registerUser(secret);

      expect(result.success).to.be.true;
      expect(result.alreadyRegistered).to.be.false;
      expect(result.leaf).to.equal(await calculateLeaf(secret));
      expect(await identityClient.getRegisteredLeaves()).to.include(result.leaf);
    });

    it('should detect already registered user', async function () {
      const result = await identityClient.registerUser(secret);

      expect(result.success).to.be.true;
      expect(result.alreadyRegistered).to.be.true;
    });

    it('should register another member under another leaf', async function () {
      const result = await identityClient.registerUser(generateSecret());

      expect(result.alreadyRegistered).to.be.false;
      expect(result.leaf).to.not.equal(await calculateLeaf(secret));
    });
  });

  describe('registerUserWithLeaf', function () {
    it('should register a user with a pre-calculated leaf', async function () {
      const leaf = await calculateLeaf(generateSecret());

      const result = await identityClient.registerUserWithLeaf(leaf);

      expect(result.success).to.be.true;
      expect(result.alreadyRegistered).to.be.false;
    });

    it('should detect already registered leaf', async function () {
      const leaf = await calculateLeaf(generateSecret());

      const result1 = await identityClient.registerUserWithLeaf(leaf);
      expect(result1.alreadyRegistered).to.be.false;

      const result2 = await identityClient.registerUserWithLeaf(leaf);
      expect(result2.alreadyRegistered).to.be.true;
    });
  });

  describe('getRegisteredLeaves', function () {
    it('should return all registered leaves', async function () {
      const leaves = await identityClient.getRegisteredLeaves();

      expect(Array.isArray(leaves)).to.be.true;
      expect(leaves.length).to.be.greaterThan(0);
      leaves.forEach((leaf) => {
        expect(typeof leaf).to.equal('bigint');
      });
    });

    it('should include newly registered leaves', async function () {
      const leavesBefore = await identityClient.getRegisteredLeaves();

      const newLeaf = await calculateLeaf(generateSecret());
      await identityClient.registerUserWithLeaf(newLeaf);

      const leavesAfter = await identityClient.getRegisteredLeaves();
      expect(leavesAfter.length).to.equal(leavesBefore.length + 1);
      expect(leavesAfter).to.include(newLeaf);
    });
  });

  describe('isKnownRoot', function () {
    it('should return true for valid root after registration', async function () {
      await identityClient.registerUser(generateSecret());

      expect(await identityClient.isKnownRoot(await identityClient.getCurrentRoot())).to.be.true;
    });

    it('should return false for invalid root', async function () {
      expect(await identityClient.isKnownRoot(12345678901234567890n)).to.be.false;
    });
  });

  describe('proveRegistration - ZKP verification', function () {
    const secret = generateSecret();
    const message = messageFromHash(ethers.id('identity test operation')); // e.g. a userOpHash

    before(async function () {
      await identityClient.registerUser(secret);
    });

    it('should generate a registration proof the registry accepts', async function () {
      const result = await identityClient.proveRegistration(secret, { circuitsPath, message });

      expect(result.proof).to.have.all.keys('pA', 'pB', 'pC', 'pubSignals');
      expect(result.serializedProof).to.match(/^0x/);
      expect(await identityClient.isKnownRoot(result.root)).to.be.true;
      expect(await identityClient.verifyRegistration(result.proof)).to.be.true;
      // and only for its message
      const { pA, pB, pC, pubSignals } = result.proof;
      expect(await registry.verify(pA, pB, pC, [pubSignals[0], message + 1n])).to.be.false;
    });

    it('should complete full prove and verify workflow', async function () {
      const result = await identityClient.proveAndVerifyRegistration(secret, { circuitsPath, message });

      expect(result.isValid).to.be.true;
      expect(result).to.have.property('root');
    });

    it('should refuse to prove for a member that is not registered', async function () {
      await expect(identityClient.proveRegistration(generateSecret(), { circuitsPath, message }))
        .to.be.rejectedWith(/Not a member/);
    });

    it('should require a message', async function () {
      await expect(identityClient.proveRegistration(secret, { circuitsPath })).to.be.rejectedWith(/message is required/);
    });
  });
});
