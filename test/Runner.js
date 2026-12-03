const { expect } = require("chai");
const circomlibjs = require("circomlibjs");
const { ethers } = require("hardhat");
const merkleTree = require('fixed-merkle-tree');
const { setupHasher, hashLeftRight } = require('../scripts/utilities/hasher');
const { ZKPClient, messageFromHash } = require("../src/zkp");
const { randomNonceKey } = require("../src/userOp");
const { CIRCUITS, EP_ARTIFACT, proofVariants, buildUserOp } = require("./testutils");


describe('Runner', function () {
    const SEED = "mimcsponge";
    const MERKLE_TREE_LEVEL = process.env.MERKLE_TREE_LEVEL
    const SECRET = "hello world";
    const NULLIFIER = 0n;
    const zkp = new ZKPClient({ circuitsPath: CIRCUITS });

    let registerVerifier;
    let entryPoint;
    let entryPointContract;
    let runnerFactory;
    let runner;
    let registry;
    let hasher;
    let hasherOffChain;
    let signer;

    const registeredLeaves = async () => (await registry.queryFilter(registry.filters.UserRegistered()))
        .sort((a, b) => Number(a.args.index - b.args.index))
        .map((event) => event.args.leaf);
    // Runner signature abi.encode(pA, pB, pC, root), made for `message`.
    const registrationProof = async (secret, nullifier, message) =>
        (await zkp.generateRegistrationProof({ secret, nullifier, leaves: await registeredLeaves(), message })).proof;
    const runnerOp = async (to, value, nonceKey) => buildUserOp(entryPointContract, await runner.getAddress(),
        runner.interface.encodeFunctionData("execute", [to, value, "0x"]), nonceKey);

    before(async () => {
        signer = (await ethers.getSigners())[0];
        hasherOffChain = await setupHasher();
    });

    it("Should deploy the RegisterGroth16Verifier", async () => {
        const RegisterVerifierContract = await ethers.getContractFactory("RegisterGroth16Verifier");

        registerVerifier = await RegisterVerifierContract.deploy();

        const registerVerifierAddress = await registerVerifier.getAddress();

        expect(registerVerifierAddress).to.be.a.properAddress;
    });

    it("Should deploy a hasher", async () => {
        const bytecode = circomlibjs.mimcSpongecontract.createCode(SEED, 220);
        const abi = circomlibjs.mimcSpongecontract.abi;
        let HasherContract = new ethers.ContractFactory(
            abi,
            bytecode,
            signer
        );

        hasher = await HasherContract.deploy();
        const hasherAddress = await hasher.getAddress();
        expect(hasherAddress).to.be.a.properAddress;

    });

    it("Should deploy a registry", async () => {
        const hasherAddress = await hasher.getAddress();
        const verifierAddress = await registerVerifier.getAddress();
        const RegistryContract = await ethers.getContractFactory("MerkleRegistry");
        registry = await RegistryContract.deploy(MERKLE_TREE_LEVEL, hasherAddress, verifierAddress);

        const registryAddress = await registry.getAddress();
        expect(registryAddress).to.be.properAddress;

        const levels = await registry.getLevels();
        expect(levels).to.equal(MERKLE_TREE_LEVEL);
    });

    it("Should deploy the EntryPoint", async () => {
        const EntryPointFactoryContract = await ethers.getContractFactory("EntryPointFactory");
        entryPointFactory = await EntryPointFactoryContract.deploy();

        await entryPointFactory.deployEntryPoint();

        const filter = entryPointFactory.filters.EntryPointDeployed();
        const events = await entryPointFactory.queryFilter(filter);

        entryPoint = events[0].args.entryPointAddress;
        entryPointContract = await ethers.getContractAt(EP_ARTIFACT, entryPoint);

        expect(events.length).to.be.equal(1);
        expect(events[0].args.entryPointAddress).to.be.a.properAddress;

    });

    it("Should deploy the RunnerFactory", async () => {
        const RunnerFactoryContract = await ethers.getContractFactory("RunnerFactory");
        const registryAddress = await registry.getAddress()
        runnerFactory = await RunnerFactoryContract.deploy(entryPoint, registryAddress);

        const runnerFactoryAddress = await runnerFactory.getAddress();
        expect(runnerFactoryAddress).to.be.a.properAddress;

        const runnerImplementationAddress = await runnerFactory.runnerImplementation();
        expect(runnerImplementationAddress).to.be.a.properAddress;
    });

    it("Should create a new Runner by admin", async () => {
        const runnerFactoryAddress = await runnerFactory.getAddress();
        await runnerFactory.createAccount();


        const filter = runnerFactory.filters.RunnerCreated();
        const events = await runnerFactory.queryFilter(filter);
        expect(events.length).to.be.greaterThan(0);

        const latestEvent = events[events.length - 1];

        const runnerAddress = latestEvent.args.runnerAddress;
        const RunnerContract = await ethers.getContractFactory("Runner");
        runner = RunnerContract.attach(runnerAddress);

        const entryPointAddress = await runner.entryPoint();
        expect(entryPointAddress).to.be.equal(entryPoint);

        const registryAddress = await runner.registry();
        expect(registryAddress).to.be.equal(await registry.getAddress());

        const owner = await runner.owner();
        expect(owner).to.be.equal(runnerFactoryAddress);
    });

    it("Should not be able to create a new Runner by non-admin", async () => {
        let signer1 = (await ethers.getSigners())[1]; // In default hardhat network, the first account is used to deploy runnerFactory, so the first account is the admin

        await expect(runnerFactory.connect(signer1).createAccount()).to.be.revertedWith("Only admin can call this function");
    });

    it("Should register a new user", async () => {
        const leaf = await zkp.calculateLeaf(SECRET, NULLIFIER);

        await expect(registry.registerUser(leaf)).to.emit(registry, 'UserRegistered').withArgs(leaf, 0);
    });


    it("Should construct a Merkle tree off-chain", async () => {
        const treeOffChain = new merkleTree.MerkleTree(MERKLE_TREE_LEVEL, await registeredLeaves(), { hashFunction: (left, right) => hashLeftRight(hasherOffChain, left, right) });
        expect(await registry.isKnownRoot(treeOffChain.root)).to.be.true;
    });

    it("Should verify a registration proof only for the message it was made for", async () => {
        const message = messageFromHash(ethers.id("some operation"));
        const { proofComponents: { pA, pB, pC, pubSignals } } = await zkp.generateRegistrationProof({
            secret: SECRET, nullifier: NULLIFIER, leaves: await registeredLeaves(), message,
        });

        expect(await registry.verify(pA, pB, pC, pubSignals)).to.equal(true);
        expect(await registry.verify(pA, pB, pC, [pubSignals[0], messageFromHash(ethers.id("another operation"))])).to.equal(false);
    });

    it("should be able to call transfer", async () => {
        const runnerAddress = await runner.getAddress();
        const balanceBefore = await ethers.provider.getBalance(runnerAddress);

        await signer.sendTransaction({ from: signer.address, to: runnerAddress, value: ethers.parseEther("1") });
        const balanceAfter = await ethers.provider.getBalance(runnerAddress);
        expect(balanceAfter).to.be.equal(balanceBefore + ethers.parseEther("1"));
    });

    it("Should be able to withdraw funds from the Runner", async () => {
        const runnerAddress = await runner.getAddress();
        const balanceBefore = await ethers.provider.getBalance(runnerAddress);

        const tx = await runnerFactory.withdrawFromRunner(runnerAddress, ethers.parseEther("1"));
        await tx.wait();
        const balanceAfter = await ethers.provider.getBalance(runnerAddress);
        expect(balanceAfter).to.be.equal(balanceBefore - ethers.parseEther("1"));

    });

    // The full flow: proof made for the userOpHash -> preVerifySignature -> EntryPoint.handleOps -> execute.
    it("Should run a UserOperation whose proof was made for its userOpHash", async () => {
        await (await signer.sendTransaction({ to: await runner.getAddress(), value: ethers.parseEther("3") })).wait();
        const recipient = ethers.Wallet.createRandom().address;
        const op = await runnerOp(recipient, ethers.parseEther("0.1"), randomNonceKey());
        const userOpHash = await entryPointContract.getUserOpHash(op);
        const proof = await registrationProof(SECRET, NULLIFIER, messageFromHash(userOpHash));

        expect(await runner.verifyProof(proof, userOpHash)).to.equal(true);
        await (await runner.preVerifySignature(proof, userOpHash)).wait();
        await (await runner.preVerifySignature(proof, userOpHash)).wait(); // repeating (e.g. front-running) is a no-op
        await (await entryPointContract.handleOps([op], signer.address)).wait();

        expect(await ethers.provider.getBalance(recipient)).to.equal(ethers.parseEther("0.1"));
    });

    // The rebinding attack: take a user's proof, re-encode it, and attach it to your own operation.
    it("Should not let a proof (or a re-encoded copy) authorize another UserOperation", async () => {
        const attacker = (await ethers.getSigners())[2];
        const usersOp = await runnerOp(ethers.Wallet.createRandom().address, ethers.parseEther("0.1"), randomNonceKey());
        const proof = await registrationProof(SECRET, NULLIFIER, messageFromHash(await entryPointContract.getUserOpHash(usersOp)));

        const attackersOp = await runnerOp(attacker.address, ethers.parseEther("1"), randomNonceKey());
        const attackersHash = await entryPointContract.getUserOpHash(attackersOp);
        const copies = { "as is": proof, ...(await proofVariants(proof, "register")) };
        for (const [name, copy] of Object.entries(copies)) {
            await expect(runner.connect(attacker).preVerifySignature(copy, attackersHash), name).to.be.revertedWith("Invalid proof");
        }
        expect(await runner.verifiedOps(attackersHash)).to.equal(false);
        await expect(entryPointContract.connect(attacker).handleOps([attackersOp], attacker.address)).to.be.reverted; // AA24 signature error
    });

    // With one nonce sequence, the first operation to land would invalidate the other's nonce and proof.
    it("Should run operations that two users prepared at the same time (random nonce keys)", async () => {
        await (await registry.registerUser(await zkp.calculateLeaf("second user", 1n))).wait();
        const [recipientA, recipientB] = [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address];
        const opA = await runnerOp(recipientA, ethers.parseEther("0.2"), randomNonceKey());
        const opB = await runnerOp(recipientB, ethers.parseEther("0.3"), randomNonceKey());
        const hashA = await entryPointContract.getUserOpHash(opA);
        const hashB = await entryPointContract.getUserOpHash(opB);

        await (await runner.preVerifySignature(await registrationProof(SECRET, NULLIFIER, messageFromHash(hashA)), hashA)).wait();
        await (await runner.preVerifySignature(await registrationProof("second user", 1n, messageFromHash(hashB)), hashB)).wait();
        await (await entryPointContract.handleOps([opA, opB], signer.address)).wait();

        expect(await ethers.provider.getBalance(recipientA)).to.equal(ethers.parseEther("0.2"));
        expect(await ethers.provider.getBalance(recipientB)).to.equal(ethers.parseEther("0.3"));
    });
});
