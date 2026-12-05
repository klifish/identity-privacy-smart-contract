/**
 * MemberClient on the Hardhat network, against the contracts deployed by deploySystem and an
 * OperatorClient (without a bundler: it calls handleOps itself) served over HTTP, as an application
 * would serve it: operations through the Runner, UserData, ERC-1271 signatures, and what a member
 * refuses to prove.
 */
const http = require('http');
const path = require('path');
const util = require('util');
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { deploySystem, artifactsFromDir } = require('../../src/deploy');
const { ABIs } = require('../../src/contracts');
const { OperatorClient, OperatorError } = require('../../src/operator');
const { MemberClient, httpOperator } = require('../../src/member');
const { IdentityClient } = require('../../src/identity');
const { generateSecret } = require('../../src/secret');
const { getCallData } = require('../../src/userOp');
const SHIPPED_USER_DATA = require('../../src/artifacts/UserData.json');
const AMOY = require('../../deployments/amoy.json');

const ROOT = path.join(__dirname, '..', '..');
const CIRCUITS = path.join(ROOT, 'build', 'circuits');
const HASH = /^0x[0-9a-f]{64}$/;
const ERC1271_MAGIC_VALUE = '0x1626ba7e';

describe('MemberClient', function () {
  this.timeout(600000);
  const artifacts = artifactsFromDir(path.join(ROOT, 'artifacts'));
  const SECRET = generateSecret(); // the registered member's
  let operatorSigner;
  let record;
  let c;
  let operator; // OperatorClient without a bundler
  let server; // serves operator.handle over HTTP
  let url;
  let member; // the registered member, through HTTP
  let counter; // on the Runner's allowlist
  let stranger; // not on it
  let identity;

  const at = (name, address) => new ethers.Contract(address, artifacts(name).abi, ethers.provider);
  const increment = () => counter.interface.encodeFunctionData('increment');
  const newMember = (config = {}) => new MemberClient({
    secret: generateSecret(), operator: url, provider: ethers.provider, deployment: record, circuitsPath: CIRCUITS, ...config,
  });
  const operatorNonce = () => ethers.provider.getTransactionCount(operatorSigner.address);

  // The operator's server, as an application would run it
  function serve(client) {
    const s = http.createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      const { status, body: answer } = await client.handle(JSON.parse(body));
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer));
    });
    return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s)));
  }

  before(async () => {
    [operatorSigner] = await ethers.getSigners();
    record = await deploySystem(operatorSigner, { artifacts, paymasterDeposit: ethers.parseEther('2') });
    c = record.contracts;
    operator = new OperatorClient({ signer: operatorSigner, deployment: record });
    server = await serve(operator);
    url = `http://127.0.0.1:${server.address().port}/`;
    const Counter = await ethers.getContractFactory('Counter');
    counter = await Counter.deploy(0);
    stranger = await Counter.deploy(0);
    await operator.allowTarget(await counter.getAddress());
    member = newMember({ secret: SECRET });
    await operator.registerMember(await member.getLeaf());
    identity = new IdentityClient({ signer: operatorSigner, accountFactoryAddress: c.AccountFactory, registryAddress: c.Registry });
  });

  after(async () => {
    if (!server) return;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  describe('operations through the Runner', () => {
    it('creates a UserData and updates it', async () => {
      const created = await member.createUserData('first');

      expect(created.success).to.equal(true);
      expect(created.userOpHash).to.match(HASH);
      expect(created.preVerifyTransactionHash).to.match(HASH);
      expect(created.actualGasCost).to.be.a('bigint');
      const userData = at('UserData', created.address);
      expect(await userData.read()).to.equal('first');
      expect(ethers.keccak256(await ethers.provider.getCode(created.address))).to.equal(record.runnerAllowlist.codehashes.UserData);

      const updated = await member.updateUserData(created.address, 'second');

      expect(updated.success).to.equal(true);
      expect(await userData.read()).to.equal('second');
      expect(await userData.nonce()).to.equal(1n);
    });

    it("keeps the member's UserData apart, and refuses another member's before sending anything", async () => {
      const { address } = await member.createUserData('one', { index: 1 });
      const other = newMember();
      await operator.registerMember(await other.getLeaf());
      const nonce = await operatorNonce();

      await expect(member.updateUserData(address, 'x')).to.be.rejectedWith(/is not the member's UserData number 0/);
      await expect(other.updateUserData(address, 'x', { index: 1 })).to.be.rejectedWith(/is not the member's UserData number 1/);
      await expect(member.updateUserData(await counter.getAddress(), 'x')).to.be.rejectedWith(/There is no UserData of this deployment/);
      expect(await operatorNonce()).to.equal(nonce);

      await member.updateUserData(address, 'two', { index: 1 });
      expect(await at('UserData', address).read()).to.equal('two');
    });

    it('calls and deploys contracts', async () => {
      const before = await counter.getCount();

      const called = await member.callThroughRunner(await counter.getAddress(), increment());

      expect(called.success).to.equal(true);
      expect(await counter.getCount()).to.equal(before + 1n);

      const { data: initCode } = await (await ethers.getContractFactory('Counter')).getDeployTransaction(7);
      const deployed = await member.deployThroughRunner(initCode);

      expect(await (await ethers.getContractAt('Counter', deployed.address)).getCount()).to.equal(7n);
    });

    it("passes on the operator's refusal", async () => {
      const error = await member.callThroughRunner(await stranger.getAddress(), increment()).then(() => null, (e) => e);

      expect(error).to.be.instanceOf(OperatorError);
      expect(error.code).to.equal('NOT_ALLOWED');
      expect(error.status).to.equal(400);
    });

    it('passes on a failed execution, with its result', async () => {
      const honest = httpOperator(url);
      const failed = {
        userOpHash: ethers.ZeroHash, preVerifyTransactionHash: null, transactionHash: ethers.ZeroHash, success: false,
        actualGasCost: '0x10', actualGasUsed: '0x20', reason: '0x', logs: [],
      };
      const failing = newMember({
        secret: SECRET,
        operator: async (method, params) => {
          if (method === 'submit') throw new OperatorError('EXECUTION_FAILED', 'The execution failed', failed);
          return honest(method, params);
        },
      });

      const error = await failing.callThroughRunner(await counter.getAddress(), increment()).then(() => null, (e) => e);

      expect(error).to.be.instanceOf(OperatorError);
      expect(error.code).to.equal('EXECUTION_FAILED');
      expect(error.status).to.equal(422);
      expect(error.data.actualGasCost).to.equal(16n);
      expect(error.data.success).to.equal(false);
    });

    it('does not prove an operation that the operator changed', async () => {
      const honest = httpOperator(url);
      const otherCall = getCallData(await stranger.getAddress(), 0, increment());
      const changes = {
        sender: (op) => ({ ...op, sender: c.Registry }),
        callData: (op) => ({ ...op, callData: otherCall }),
        factory: (op) => ({ ...op, factory: c.AccountFactory, factoryData: '0x' }),
        paymaster: (op) => ({ ...op, paymaster: c.Registry }),
        signature: (op) => ({ ...op, signature: '0x01' }),
      };
      for (const [field, change] of Object.entries(changes)) {
        const methods = [];
        const tampered = newMember({
          secret: SECRET,
          operator: async (method, params) => {
            methods.push(method);
            const result = await honest(method, params);
            return method === 'prepare' ? change(result) : result;
          },
        });

        await expect(tampered.callThroughRunner(await counter.getAddress(), increment()), field)
          .to.be.rejectedWith(`differs from the request (${field})`);
        expect(methods, field).to.deep.equal(['prepare']);
      }

      const malformed = newMember({ secret: SECRET, operator: async () => ({ sender: c.Runner[0], nonce: 'one' }) });
      await expect(malformed.callThroughRunner(await counter.getAddress(), increment())).to.be.rejectedWith(/malformed operation/);
    });

    it('without a provider, takes the leaves from the operator', async () => {
      const offChain = new MemberClient({ secret: SECRET, operator, deployment: record, circuitsPath: CIRCUITS });

      expect(await offChain.getLeaves()).to.deep.equal(await member.getLeaves());
      expect(await offChain.isRegistered()).to.equal(true);
      expect((await offChain.callThroughRunner(await counter.getAddress(), increment())).success).to.equal(true);
      await expect(offChain.updateUserData(await counter.getAddress(), 'x')).to.be.rejectedWith(/configure a provider/);
      await expect(offChain.signAsAccount(ethers.ZeroHash)).to.be.rejectedWith(/configure a provider/);
    });
  });

  describe('httpOperator', () => {
    const answer = (status, json, seen = []) => async (target, init) => {
      seen.push({ target, init });
      return { status, json: async () => (json instanceof Error ? Promise.reject(json) : json) };
    };

    it('posts the request as JSON, with the given headers', async () => {
      const seen = [];
      const send = httpOperator('https://operator.example/api', { headers: { authorization: 'Bearer t' }, fetch: answer(200, { result: ['0x1'] }, seen) });

      expect(await send('leaves')).to.deep.equal(['0x1']);
      expect(seen[0].target).to.equal('https://operator.example/api');
      expect(seen[0].init.method).to.equal('POST');
      expect(seen[0].init.headers).to.deep.equal({ 'content-type': 'application/json', authorization: 'Bearer t' });
      expect(JSON.parse(seen[0].init.body)).to.deep.equal({ method: 'leaves' });
    });

    it("throws the operator's errors as OperatorError", async () => {
      const refused = await httpOperator(url)('prepare', { sender: c.Runner[0], callData: '0x' }).then(() => null, (e) => e);
      expect(refused).to.be.instanceOf(OperatorError);
      expect(refused.code).to.equal('NOT_ALLOWED');

      const internal = await httpOperator(url, { fetch: answer(500, { error: { code: 'INTERNAL', message: 'Internal error' } }) })('leaves')
        .then(() => null, (e) => e);
      expect(internal).to.be.instanceOf(OperatorError);
      expect(internal.status).to.equal(500);

      await expect(httpOperator(url, { fetch: answer(502, new SyntaxError('Unexpected token <')) })('leaves'))
        .to.be.rejectedWith('The operator answered with HTTP 502 and no result');
    });
  });

  describe('ERC-1271 signatures', () => {
    it("signs as the member's account", async () => {
      const { address } = await identity.createSmartAccount(SECRET);
      await identity.createSmartAccount(SECRET, { accountIndex: 1 });
      const hash = ethers.id('a challenge');

      const { account, signature } = await member.signAsAccount(hash);

      expect(account).to.equal(address);
      const myAccount = new ethers.Contract(account, ABIs.MyAccount, ethers.provider);
      expect(await myAccount.isValidSignature(hash, signature)).to.equal(ERC1271_MAGIC_VALUE);
      expect(await myAccount.isValidSignature(ethers.id('another challenge'), signature)).to.not.equal(ERC1271_MAGIC_VALUE);

      const second = await member.signAsAccount(hash, { accountIndex: 1 });
      expect(second.account).to.not.equal(account);
      expect(await myAccount.isValidSignature(hash, second.signature)).to.not.equal(ERC1271_MAGIC_VALUE);
    });

    it('refuses an account that is not the member\'s', async () => {
      const { address } = await identity.createSmartAccount(generateSecret());

      await expect(member.signAsAccount(ethers.ZeroHash, { account: address })).to.be.rejectedWith(/is not the member's account number 0/);
      await expect(member.signAsAccount(ethers.ZeroHash, { accountIndex: 7 })).to.be.rejectedWith(/There is no account at/);
    });
  });

  describe('configuration', () => {
    it('carries the UserData that the Amoy deployment allows on the Runner', () => {
      const compiled = artifacts('UserData');
      const message = 'src/artifacts/UserData.json differs from the compiled contract (npm run sdk:artifacts)';
      expect(SHIPPED_USER_DATA.abi, message).to.deep.equal(compiled.abi);
      expect(SHIPPED_USER_DATA.bytecode, message).to.equal(compiled.bytecode);
      expect(SHIPPED_USER_DATA.deployedBytecode, message).to.equal(compiled.deployedBytecode);
      expect(ethers.keccak256(SHIPPED_USER_DATA.deployedBytecode)).to.equal(AMOY.runnerAllowlist.codehashes.UserData);
    });

    it('refuses to create a UserData that the deployment does not allow', async () => {
      const deployment = { ...record, runnerAllowlist: { ...record.runnerAllowlist, codehashes: { UserData: ethers.ZeroHash } } };

      await expect(newMember({ secret: SECRET, deployment }).createUserData('x')).to.be.rejectedWith(/not this package's/);
    });

    it('checks the secret, the operator and the chain', async () => {
      expect(() => newMember({ secret: 'a password' })).to.throw(TypeError, /generateSecret/);
      expect(() => newMember({ operator: 42 })).to.throw(TypeError, /config.operator/);
      await expect(newMember({ operator: undefined }).callThroughRunner(await counter.getAddress(), increment()))
        .to.be.rejectedWith(/no operator is configured/);
      await expect(newMember({ deployment: { ...record, chainId: 1 } }).getLeaves())
        .to.be.rejectedWith(/the provider is on chain 31337, the deployment on chain 1/);
    });

    it('keeps the secret out of sight', () => {
      expect(util.inspect(member, { depth: 3 })).to.not.include(SECRET.slice(2));
      expect(JSON.stringify(Object.keys(member))).to.not.include('secret');
    });
  });
});
