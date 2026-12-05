/**
 * OperatorClient on the Hardhat network, against the contracts deployed by deploySystem: sponsoring
 * (prepare), pre-verifying and submitting (submit) through the bundler stand-in and without a
 * bundler, the JSON interface (handle), and the operator's management functions.
 */
const path = require('path');
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { deploySystem, artifactsFromDir } = require('../../src/deploy');
const { OperatorClient, OperatorError, DEFAULT_POLICY, paymasterHash } = require('../../src/operator');
const { ZKPClient, messageFromHash } = require('../../src/zkp');
const { generateSecret, deriveRegistrySecrets } = require('../../src/secret');
const { getCallData, getUserOpHash, packUserOp, fromRpcUserOp } = require('../../src/userOp');
const { startBundler } = require('./bundlerStub');

const ROOT = path.join(__dirname, '..', '..');
const coder = ethers.AbiCoder.defaultAbiCoder();
const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/;
const HASH = /^0x[0-9a-f]{64}$/;

describe('OperatorClient', function () {
  this.timeout(600000);
  const artifacts = artifactsFromDir(path.join(ROOT, 'artifacts'));
  const zkp = new ZKPClient({ circuitsPath: path.join(ROOT, 'build', 'circuits') });
  const MEMBER = deriveRegistrySecrets(generateSecret()); // the registered member's leaf inputs
  let operatorSigner; // deploys; registry owner, RunnerFactory admin, paymaster signer
  let other; // anyone else
  let submitter; // the bundler stand-in's account
  let record;
  let c;
  let at;
  let bundler;
  let operator; // through the bundler stand-in
  let local; // without a bundler: handleOps
  let counter; // on the Runner's allowlist
  let stranger; // not on it

  const increment = () => counter.interface.encodeFunctionData('increment');
  const callOf = async (contract, data, value = 0) => getCallData(await contract.getAddress(), value, data);
  const anyProof = () => ethers.hexlify(ethers.randomBytes(288)); // a proof of the right length
  const prepareIncrement = async (client = operator) =>
    client.prepare({ sender: c.Runner[0], callData: await callOf(counter, increment()) });

  // The member's membership proof for the operation's hash
  async function prove(userOp) {
    const userOpHash = getUserOpHash(userOp, c.EntryPoint, record.chainId);
    const leaves = await operator.getLeaves();
    return (await zkp.generateRegistrationProof({ ...MEMBER, leaves, message: messageFromHash(userOpHash) })).proof;
  }

  // An OperatorError with this code, and no transaction from the operator
  async function expectRefusal(action, code) {
    const nonce = await ethers.provider.getTransactionCount(operatorSigner.address);
    const error = await action().then(() => null, (e) => e);
    expect(error, `expected ${code}`).to.be.instanceOf(OperatorError);
    expect(error.code, error.message).to.equal(code);
    expect(await ethers.provider.getTransactionCount(operatorSigner.address), 'the operator sent a transaction').to.equal(nonce);
    return error;
  }

  before(async () => {
    [operatorSigner, other, submitter] = await ethers.getSigners();
    record = await deploySystem(operatorSigner, { artifacts, paymasterDeposit: ethers.parseEther('2') });
    c = record.contracts;
    at = (name, address, runner = operatorSigner) => new ethers.Contract(address, artifacts(name).abi, runner);
    const Counter = await ethers.getContractFactory('Counter');
    counter = await Counter.deploy(0);
    stranger = await Counter.deploy(0);
    bundler = await startBundler(at('EntryPoint', c.EntryPoint), submitter);
    operator = new OperatorClient({ signer: operatorSigner, deployment: record, bundlerUrl: bundler.url, pollInterval: 10 });
    local = new OperatorClient({ signer: operatorSigner, deployment: record });
    await operator.allowTarget(await counter.getAddress());
    await operator.registerMember(await zkp.calculateLeaf(MEMBER.secret, MEMBER.nullifier));
  });

  after(async () => {
    if (bundler) await bundler.close();
  });

  describe('prepare', () => {
    it("fills in a Runner operation and signs it for the paymaster", async () => {
      const op = await prepareIncrement();

      expect(op.sender).to.equal(c.Runner[0]);
      expect(op.paymaster).to.equal(c.VerifyingPaymaster);
      expect(op.signature).to.equal('0x');
      expect(op.nonce >> 64n, 'a random nonce key').to.not.equal(0n);
      for (const key of ['callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas', 'paymasterVerificationGasLimit']) {
        expect(typeof op[key], key).to.equal('bigint');
      }
      const [validUntil, validAfter] = coder.decode(['uint48', 'uint48'], ethers.dataSlice(op.paymasterData, 0, 64));
      const { timestamp } = await ethers.provider.getBlock('latest');
      expect(Number(validUntil)).to.be.closeTo(timestamp + DEFAULT_POLICY.validFor, 5);
      expect(validAfter).to.equal(0n);
      // the operator signed what the paymaster checks
      const onChain = await at('VerifyingPaymaster', c.VerifyingPaymaster).getHash(packUserOp(op), validUntil, validAfter);
      expect(paymasterHash(op, { chainId: record.chainId, paymaster: c.VerifyingPaymaster, validUntil, validAfter })).to.equal(onChain);
      expect(ethers.verifyMessage(ethers.getBytes(onChain), ethers.dataSlice(op.paymasterData, 64))).to.equal(operatorSigner.address);
    });

    it('takes a new nonce key for every operation', async () => {
      const [a, b] = [await prepareIncrement(), await prepareIncrement()];
      expect(a.nonce >> 64n).to.not.equal(b.nonce >> 64n);
    });

    it('refuses operations of another sender', async () => {
      await expectRefusal(async () => operator.prepare({ sender: other.address, callData: await callOf(counter, increment()) }), 'NOT_ALLOWED');
    });

    it('refuses a call other than execute', async () => {
      await expectRefusal(() => operator.prepare({ sender: c.Runner[0], callData: increment() }), 'NOT_ALLOWED');
    });

    it('refuses a call that sends ETH', async () => {
      await expectRefusal(async () => operator.prepare({ sender: c.Runner[0], callData: await callOf(counter, increment(), 1) }), 'NOT_ALLOWED');
    });

    it('refuses a contract that is not on the allowlist, and the EntryPoint', async () => {
      await expectRefusal(async () => operator.prepare({ sender: c.Runner[0], callData: await callOf(stranger, increment()) }), 'NOT_ALLOWED');
      await expectRefusal(() => operator.prepare({ sender: c.Runner[0], callData: getCallData(c.EntryPoint, 0, '0x') }), 'NOT_ALLOWED');
    });

    it('refuses a callData that is not in the standard encoding', async () => {
      const callData = ethers.concat([await callOf(counter, increment()), '0x00']);
      await expectRefusal(() => operator.prepare({ sender: c.Runner[0], callData }), 'INVALID_REQUEST');
    });

    it('refuses a malformed request', async () => {
      await expectRefusal(() => operator.prepare({ sender: 'nobody', callData: '0x' }), 'INVALID_REQUEST');
      await expectRefusal(() => operator.prepare({ sender: c.Runner[0], callData: 'calldata' }), 'INVALID_REQUEST');
      await expectRefusal(() => operator.prepare(undefined), 'INVALID_REQUEST');
    });

    it('refuses an operation beyond the policy', async () => {
      const overGas = new OperatorClient({ signer: operatorSigner, deployment: record, bundlerUrl: bundler.url, policy: { maxGas: 100_000n } });
      const overCost = new OperatorClient({ signer: operatorSigner, deployment: record, bundlerUrl: bundler.url, policy: { maxCost: 1000n } });
      expect((await expectRefusal(() => prepareIncrement(overGas), 'OVER_LIMIT')).message).to.match(/gas/);
      expect((await expectRefusal(() => prepareIncrement(overCost), 'OVER_LIMIT')).message).to.match(/cost/);
    });

    it('refuses an operation whose call reverts', async () => {
      // init code that reverts: the node's estimate fails (the bundler stand-in always estimates)
      await expectRefusal(() => local.prepare({ sender: c.Runner[0], callData: getCallData(ethers.ZeroAddress, 0, '0xfe') }), 'WOULD_FAIL');
    });

    it('refuses to work with a deployment on another chain', async () => {
      const elsewhere = new OperatorClient({ signer: operatorSigner, deployment: { ...record, chainId: 1 } });
      await expect(prepareIncrement(elsewhere)).to.be.rejectedWith(/the signer is on chain 31337, the deployment on chain 1/);
    });
  });

  describe('submit', () => {
    it('pre-verifies the proof, sends the operation to the bundler and returns the receipt', async () => {
      const count = await counter.getCount();
      const depositBefore = await operator.getPaymasterDeposit();
      const op = await prepareIncrement();

      const result = await operator.submit({ userOp: op, proof: await prove(op) });

      expect(result.success).to.equal(true);
      expect(result.userOpHash).to.equal(await at('EntryPoint', c.EntryPoint).getUserOpHash(packUserOp(op)));
      expect(result.preVerifyTransactionHash).to.match(HASH);
      expect(result.transactionHash).to.match(HASH);
      expect(await at('Runner', c.Runner[0]).verifiedOps(result.userOpHash)).to.equal(true);
      expect(await counter.getCount()).to.equal(count + 1n);
      expect(result.logs.some((log) => log.address === counter.target)).to.equal(true);
      expect(await operator.getPaymasterDeposit()).to.equal(depositBefore - result.actualGasCost);
    });

    it('sends again while the bundler does not see the pre-verification (AA24)', async () => {
      const lagging = await startBundler(at('EntryPoint', c.EntryPoint), submitter, { aa24Failures: 2 });
      try {
        const client = new OperatorClient({ signer: operatorSigner, deployment: record, bundlerUrl: lagging.url, pollInterval: 10 });
        const op = await prepareIncrement(client);

        expect((await client.submit({ userOp: op, proof: await prove(op) })).success).to.equal(true);
        expect(lagging.requests.filter((r) => r.method === 'eth_sendUserOperation')).to.have.length(3);
      } finally {
        await lagging.close();
      }
    });

    it('without a bundler, calls handleOps itself', async () => {
      const count = await counter.getCount();
      const op = await prepareIncrement(local);

      const result = await local.submit({ userOp: op, proof: await prove(op) });

      expect(result.success).to.equal(true);
      expect((await ethers.provider.getTransaction(result.transactionHash)).from).to.equal(operatorSigner.address);
      expect(await counter.getCount()).to.equal(count + 1n);
    });

    it('does not pre-verify a proof that was pre-verified before', async () => {
      const op = await prepareIncrement(local);
      const proof = await prove(op);
      await (await at('Runner', c.Runner[0], other).preVerifySignature(proof, getUserOpHash(op, c.EntryPoint, record.chainId))).wait();

      const result = await local.submit({ userOp: op, proof });

      expect(result.success).to.equal(true);
      expect(result.preVerifyTransactionHash).to.equal(null);
    });

    it('throws EXECUTION_FAILED when the operation was included but its execution failed', async () => {
      // the stand-in's estimate lets init code that reverts through
      const op = await operator.prepare({ sender: c.Runner[0], callData: getCallData(ethers.ZeroAddress, 0, '0xfe') });

      const error = await operator.submit({ userOp: op, proof: await prove(op) }).then(() => null, (e) => e);

      expect(error).to.be.instanceOf(OperatorError);
      expect(error.code).to.equal('EXECUTION_FAILED');
      expect(error.status).to.equal(422);
      expect(error.data.success).to.equal(false);
      expect(error.data.transactionHash).to.match(HASH);
    });

    it('refuses an operation that another key signed for the paymaster', async () => {
      const op = await prepareIncrement();
      const [validUntil] = coder.decode(['uint48', 'uint48'], ethers.dataSlice(op.paymasterData, 0, 64));
      const hash = paymasterHash(op, { chainId: record.chainId, paymaster: c.VerifyingPaymaster, validUntil, validAfter: 0 });
      op.paymasterData = ethers.concat([ethers.dataSlice(op.paymasterData, 0, 64), await other.signMessage(ethers.getBytes(hash))]);

      // checked before the proof, so any proof will do
      await expectRefusal(() => operator.submit({ userOp: op, proof: anyProof() }), 'NOT_SPONSORED');
    });

    it('refuses an operation changed after it was prepared', async () => {
      const op = await prepareIncrement();

      for (const changed of [
        { ...op, callGasLimit: op.callGasLimit + 1n },
        { ...op, callData: await callOf(counter, counter.interface.encodeFunctionData('getCount')) },
        { ...op, nonce: op.nonce + 1n },
        { ...op, paymasterData: ethers.concat([coder.encode(['uint48', 'uint48'], [0, 0]), ethers.dataSlice(op.paymasterData, 64)]) },
      ]) {
        await expectRefusal(() => operator.submit({ userOp: changed, proof: anyProof() }), 'NOT_SPONSORED');
      }
    });

    it('refuses an expired sponsorship', async () => {
      const shortLived = new OperatorClient({ signer: operatorSigner, deployment: record, bundlerUrl: bundler.url, pollInterval: 10, policy: { validFor: 40 } });
      const op = await prepareIncrement(shortLived);
      const proof = await prove(op);
      await ethers.provider.send('evm_increaseTime', [20]); // within the margin before the end
      await ethers.provider.send('evm_mine', []);

      await expectRefusal(() => shortLived.submit({ userOp: op, proof }), 'EXPIRED');
    });

    it('refuses an invalid proof, and a proof made for another operation', async () => {
      const op = await prepareIncrement();
      const another = await prepareIncrement();

      const error = await expectRefusal(() => operator.submit({ userOp: op, proof: anyProof() }), 'INVALID_PROOF');
      expect(error.message).to.match(/Invalid Merkle root/);
      await expectRefusal(async () => operator.submit({ userOp: op, proof: await prove(another) }), 'INVALID_PROOF');
    });

    it('refuses a malformed request', async () => {
      const op = await prepareIncrement();
      const proof = await prove(op);
      await expectRefusal(() => operator.submit({ userOp: op, proof: '0x1234' }), 'INVALID_REQUEST');
      await expectRefusal(() => operator.submit({ userOp: { ...op, signature: '0x01' }, proof }), 'INVALID_REQUEST');
      await expectRefusal(() => operator.submit({ userOp: { ...op, callGasLimit: undefined }, proof }), 'INVALID_REQUEST');
      await expectRefusal(() => operator.submit({ proof }), 'INVALID_REQUEST');
    });

    it('refuses a call that was taken off the allowlist after it was prepared', async () => {
      const op = await prepareIncrement();
      const proof = await prove(op);
      await operator.allowTarget(await counter.getAddress(), false);
      try {
        await expectRefusal(() => operator.submit({ userOp: op, proof }), 'NOT_ALLOWED');
      } finally {
        await operator.allowTarget(await counter.getAddress(), true);
      }
    });

    it('sends the transactions of simultaneous requests one after the other', async () => {
      const ops = [await prepareIncrement(local), await prepareIncrement(local)];
      const proofs = [await prove(ops[0]), await prove(ops[1])];
      const count = await counter.getCount();

      const results = await Promise.all(ops.map((op, i) => local.submit({ userOp: op, proof: proofs[i] })));

      expect(results.map((r) => r.success)).to.deep.equal([true, true]);
      expect(await counter.getCount()).to.equal(count + 2n);
    });
  });

  describe('handle', () => {
    const viaJson = (value) => JSON.parse(JSON.stringify(value));

    it('serves prepare and submit as JSON', async () => {
      const count = await counter.getCount();
      const prepared = await operator.handle(viaJson({ method: 'prepare', params: { sender: c.Runner[0], callData: await callOf(counter, increment()) } }));
      expect(prepared.status).to.equal(200);
      const rpcOp = viaJson(prepared.body).result;
      for (const key of ['nonce', 'callGasLimit', 'maxFeePerGas']) expect(rpcOp[key], key).to.match(QUANTITY);

      const proof = await prove(fromRpcUserOp(rpcOp));
      const submitted = await operator.handle(viaJson({ method: 'submit', params: { userOp: rpcOp, proof } }));

      expect(submitted.status).to.equal(200);
      const result = viaJson(submitted.body).result;
      expect(result.success).to.equal(true);
      expect(result.actualGasCost).to.match(QUANTITY);
      expect(result.userOpHash).to.match(HASH);
      expect(await counter.getCount()).to.equal(count + 1n);
    });

    it('serves the leaves', async () => {
      const { status, body } = await operator.handle({ method: 'leaves' });
      expect(status).to.equal(200);
      expect(body.result.map(BigInt)).to.deep.equal(await operator.getLeaves());
    });

    it('answers a refused request with 400 and the reason', async () => {
      const refused = await operator.handle({ method: 'prepare', params: { sender: c.Runner[0], callData: await callOf(stranger, increment()) } });
      expect(refused.status).to.equal(400);
      expect(refused.body.error.code).to.equal('NOT_ALLOWED');
      expect((await operator.handle({ method: 'register', params: {} })).body.error.code).to.equal('INVALID_REQUEST');
      expect((await operator.handle({ method: 'submit', params: { userOp: { sender: 'x' }, proof: '0x' } })).body.error.code).to.equal('INVALID_REQUEST');
      expect((await operator.handle(null)).status).to.equal(400);
    });

    it('answers a failed execution with 422 and its receipt', async () => {
      const prepared = await operator.handle({ method: 'prepare', params: { sender: c.Runner[0], callData: getCallData(ethers.ZeroAddress, 0, '0xfe') } });
      const rpcOp = prepared.body.result;

      const { status, body } = await operator.handle({ method: 'submit', params: { userOp: rpcOp, proof: await prove(fromRpcUserOp(rpcOp)) } });

      expect(status).to.equal(422);
      expect(body.error.code).to.equal('EXECUTION_FAILED');
      expect(body.error.data.success).to.equal(false);
      expect(body.error.data.actualGasCost).to.match(QUANTITY);
    });

    it('answers an unexpected error with 500, without its text', async () => {
      const offline = new OperatorClient({ signer: operatorSigner, deployment: record, bundlerUrl: 'http://127.0.0.1:9' });

      const response = await offline.handle({ method: 'prepare', params: { sender: c.Runner[0], callData: await callOf(counter, increment()) } });

      expect(response.status).to.equal(500);
      expect(response.body).to.deep.equal({ error: { code: 'INTERNAL', message: 'Internal error' } });
      expect(response.cause).to.be.instanceOf(Error);
    });
  });

  describe('members', () => {
    it('registers a leaf once', async () => {
      const newcomer = deriveRegistrySecrets(generateSecret());
      const leaf = await zkp.calculateLeaf(newcomer.secret, newcomer.nullifier);
      const count = (await operator.getLeaves()).length;

      const first = await operator.registerMember(leaf);
      const second = await operator.registerMember(leaf.toString());

      expect(first).to.include({ leaf, index: count, alreadyRegistered: false });
      expect(first.transactionHash).to.match(HASH);
      expect(second).to.deep.equal({ leaf, index: count, alreadyRegistered: true, transactionHash: null });
      expect((await operator.getLeaves())[count]).to.equal(leaf);
    });

    it('refuses a leaf that is not a field element', async () => {
      await expect(operator.registerMember(2n ** 254n)).to.be.rejectedWith(RangeError);
      await expect(operator.registerMember('leaf')).to.be.rejectedWith(TypeError);
    });
  });

  describe("the Runner's allowlist", () => {
    it('allows and disallows a contract', async () => {
      const target = await stranger.getAddress();
      expect(await operator.isAllowedCall(target)).to.equal(false);
      await operator.allowTarget(target);
      expect(await operator.isAllowedCall(target)).to.equal(true);
      expect(await operator.isAllowedCall(target, 1n)).to.equal(false);
      await operator.allowTarget(target, false);
      expect(await operator.isAllowedCall(target)).to.equal(false);
    });

    it('allows every contract with the code of a given one', async () => {
      const Counter = await ethers.getContractFactory('Counter');
      const [one, two] = [await Counter.deploy(1), await Counter.deploy(2)];

      await operator.allowCodeOf(await one.getAddress());

      expect(await operator.isAllowedCall(await two.getAddress())).to.equal(true);
      await operator.allowCodeOf(await one.getAddress(), false);
      expect(await operator.isAllowedCall(await two.getAddress())).to.equal(false);
      await expect(operator.allowCodeOf(other.address)).to.be.rejectedWith(/no contract/);
    });

    it("refuses the code hash of the Runner's proxy", async () => {
      await expect(operator.allowCodeOf(c.Runner[0])).to.be.rejectedWith(/shared by every Runner/);
    });
  });

  describe('funds', () => {
    it("adds to and withdraws from the paymaster's deposit", async () => {
      const deposit = await operator.getPaymasterDeposit();
      await operator.depositToPaymaster(ethers.parseEther('1'));
      expect(await operator.getPaymasterDeposit()).to.equal(deposit + ethers.parseEther('1'));

      const balance = await ethers.provider.getBalance(other.address);
      await operator.withdrawPaymasterDeposit(ethers.parseEther('0.5'), other.address);
      expect(await ethers.provider.getBalance(other.address)).to.equal(balance + ethers.parseEther('0.5'));
      expect(await operator.getPaymasterDeposit()).to.equal(deposit + ethers.parseEther('0.5'));
    });

    it("withdraws the Runner's ETH and its EntryPoint deposit", async () => {
      await (await other.sendTransaction({ to: c.Runner[0], value: ethers.parseEther('0.3') })).wait();
      const entryPoint = at('EntryPoint', c.EntryPoint, other);
      await (await entryPoint.depositTo(c.Runner[0], { value: ethers.parseEther('0.2') })).wait();

      await operator.withdrawFromRunner(ethers.parseEther('0.3'));
      await operator.withdrawRunnerDeposit(ethers.parseEther('0.2'));

      expect(await ethers.provider.getBalance(c.Runner[0])).to.equal(0n);
      expect(await entryPoint.balanceOf(c.Runner[0])).to.equal(0n);
    });
  });

  describe('transferAdmin', () => {
    it('hands over the registry, the RunnerFactory and the paymaster', async () => {
      const own = await deploySystem(operatorSigner, { artifacts });
      const previous = new OperatorClient({ signer: operatorSigner, deployment: own });
      const next = new OperatorClient({ signer: other, deployment: own });

      const hashes = await previous.transferAdmin(other.address);

      expect(Object.keys(hashes)).to.deep.equal(['Registry', 'RunnerFactory', 'VerifyingPaymaster']);
      expect(await at('MerkleRegistry', own.contracts.Registry).owner()).to.equal(other.address);
      expect(await at('RunnerFactory', own.contracts.RunnerFactory).admin()).to.equal(other.address);
      expect(await at('VerifyingPaymaster', own.contracts.VerifyingPaymaster).owner()).to.equal(other.address);
      await next.allowTarget(await counter.getAddress());
      await expect(previous.allowTarget(await stranger.getAddress())).to.be.rejected;
      // the paymaster's signer is still the old key
      await expect(next.prepare({ sender: own.contracts.Runner[0], callData: await callOf(counter, increment()) }))
        .to.be.rejectedWith(/the paymaster's signer is 0x[0-9a-fA-F]{40}, not this operator/);
      await expect(previous.transferAdmin(ethers.ZeroAddress)).to.be.rejectedWith(TypeError);
    });
  });
});
