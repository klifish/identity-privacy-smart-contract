const { expect } = require("chai");
const { ethers } = require("hardhat");
const { ZKPClient, messageFromHash, computeCommitment } = require("../src/zkp");
const { generateSecret, deriveAccountSecret, deriveUserDataSecret } = require("../src/secret");
const { CIRCUITS, EP_ARTIFACT, proofVariants, buildUserOp } = require("./testutils");

describe('MyAccount Smart Contract', function () {
    const secret = generateSecret(); // the member's
    const zkp = new ZKPClient({ circuitsPath: CIRCUITS });
    let entryPoint;
    let entryPointContract;
    let verifier;
    let myAccountFactory
    let myAccount

    // Commitment number n of the account is that of the value derived for countId n; the current
    // one is number countId - 1, so countId tells the client which value a proof needs right now.
    const valueFor = (countId) => deriveAccountSecret(secret, { countId });
    const commitmentFor = async (countId) => computeCommitment(valueFor(countId));
    const currentValue = async () => valueFor((await myAccount.GetCountId()) - 1n);
    const anotherMembersCommitment = async () => computeCommitment(deriveAccountSecret(generateSecret()));
    // Commitment proof, abi.encode(pA, pB, pC), made for `message`.
    const commitmentProof = async (value, message) =>
        (await zkp.generateCommitmentProof(value, { message })).proof;

    it("Should deploy the Verifier", async () => {
        const VerifierContract = await ethers.getContractFactory("CommitmentGroth16Verifier");
        verifier = await VerifierContract.deploy();

        const verifierAddress = await verifier.getAddress();

        expect(verifierAddress).to.be.a.properAddress;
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

    it("Should deploy the MyAccountFactory", async () => {
        const MyAccountFactoryContract = await ethers.getContractFactory("MyAccountFactory");
        myAccountFactory = await MyAccountFactoryContract.deploy(entryPoint, await verifier.getAddress(), 0);

        const myAccountFactoryAddress = await myAccountFactory.getAddress();

        expect(myAccountFactoryAddress).to.be.a.properAddress;

        const accountImplementationAddress = await myAccountFactory.accountImplementation();
        expect(accountImplementationAddress).to.be.a.properAddress;
    });

    it("Should get different account addresses for different salts", async () => {
        const commitment1 = await commitmentFor(0);
        const commitment2 = await computeCommitment(deriveAccountSecret(secret, { accountIndex: 1 }));

        const addresses = new Set([
            await myAccountFactory.getSender(commitment1, 1),
            await myAccountFactory.getSender(commitment1, 2),
            await myAccountFactory.getSender(commitment2, 1),
            await myAccountFactory.getSender(commitment2, 2),
        ]);
        expect(addresses.size).to.equal(4);
    });

    it("Should create a new MyAccount", async () => {

        const commitment = await commitmentFor(0);
        const salt = 1;

        await myAccountFactory.createAccount(commitment, salt);

        let filter = myAccountFactory.filters.AccountCreated();
        let events = await myAccountFactory.queryFilter(filter);
        const eventLength1 = events.length;

        const MyAccount = await ethers.getContractFactory("MyAccount");
        myAccount = MyAccount.attach(events[events.length - 1].args.accountAddress);

        const entryPointAddress = await myAccount.entryPoint();
        expect(entryPointAddress).to.be.equal(entryPoint);

        // Try to create another account with the same commitment and salt
        await myAccountFactory.createAccount(commitment, salt);
        filter = myAccountFactory.filters.AccountCreated();
        events = await myAccountFactory.queryFilter(filter);
        const eventLength2 = events.length;
        expect(eventLength2).to.be.equal(eventLength1); // No more new account should be created

        // Try to create another account with same commitment and different salt
        const saltNew = 2;
        await myAccountFactory.createAccount(commitment, saltNew);
        filter = myAccountFactory.filters.AccountCreated();
        events = await myAccountFactory.queryFilter(filter);
        const eventLength3 = events.length;
        expect(eventLength3).to.be.equal(eventLength2 + 1); // More new account should be created


        // Try to create another account with different commitment and same salt
        const commitmentNew = await anotherMembersCommitment();
        await myAccountFactory.createAccount(commitmentNew, salt);
        filter = myAccountFactory.filters.AccountCreated();
        events = await myAccountFactory.queryFilter(filter);
        const eventLength4 = events.length;
        expect(eventLength4).to.be.equal(eventLength3 + 1); // More new account should be created

    });

    // ERC-1271 replaces verifyOwnership: the verifier picks the hash, the account "signs" it with a proof.
    it("Should accept an ERC-1271 signature made for the given hash", async () => {
        const hash = ethers.id("login challenge 1");
        const proof = await commitmentProof(await currentValue(), await myAccount.signatureMessage(hash));

        expect(await myAccount.isValidSignature(hash, proof)).to.equal("0x1626ba7e");
    })

    it("Should reject an ERC-1271 signature for another hash or from another secret", async () => {
        const hash = ethers.id("login challenge 2");
        const proof = await commitmentProof(await currentValue(), await myAccount.signatureMessage(hash));
        expect(await myAccount.isValidSignature(ethers.id("another challenge"), proof)).to.equal("0xffffffff");

        // A proof for the plain hash (as one authorizing a UserOperation would be) is no signature over it.
        const plain = await commitmentProof(await currentValue(), messageFromHash(hash));
        expect(await myAccount.isValidSignature(hash, plain)).to.equal("0xffffffff");

        const wrongSecret = await commitmentProof(deriveAccountSecret(generateSecret()), await myAccount.signatureMessage(hash));
        expect(await myAccount.isValidSignature(hash, wrongSecret)).to.equal("0xffffffff");
    })

    it("Should be able to update the commitment", async () => {
        const countId = await myAccount.GetCountId();
        const commitmentOld = await myAccount.GetCommitment();
        const commitmentToBeUpdated = await commitmentFor(countId);

        const proof = await commitmentProof(valueFor(countId - 1n), await myAccount.rotationMessage(commitmentToBeUpdated));
        await (await myAccount.UpdateCommitment(proof, commitmentToBeUpdated)).wait();

        const commitmentUpdated = await myAccount.GetCommitment();
        expect(commitmentUpdated).to.be.equal(commitmentToBeUpdated);
        expect(commitmentOld).to.be.not.equal(commitmentUpdated);
        expect(await myAccount.GetCountId()).to.be.equal(countId + 1n); // the rotation itself advances countId
    });

    // Rotation must keep working with no manual step: countId tells the client which value is current.
    it("Should rotate the commitment again using the advanced countId", async () => {
        const countId = await myAccount.GetCountId();
        const newCommitment = await commitmentFor(countId);

        const proof = await commitmentProof(valueFor(countId - 1n), await myAccount.rotationMessage(newCommitment));
        await (await myAccount.UpdateCommitment(proof, newCommitment)).wait();

        expect(await myAccount.GetCommitment()).to.be.equal(newCommitment);
        expect(await myAccount.GetCountId()).to.be.equal(countId + 1n);
    });

    // A rotation proof covers the new commitment and countId: an observer can neither redirect nor replay it.
    it("Should not let a rotation proof install another commitment or be replayed", async () => {
        const attacker = await ethers.provider.getSigner(2);
        const countId = await myAccount.GetCountId();
        const ownersCommitment = await commitmentFor(countId);
        const attackersCommitment = await anotherMembersCommitment();
        const proof = await commitmentProof(valueFor(countId - 1n), await myAccount.rotationMessage(ownersCommitment));

        // e.g. copied from the owner's pending transaction, as is or re-encoded
        const copies = { "as is": proof, ...(await proofVariants(proof, "commitment")) };
        for (const [name, copy] of Object.entries(copies)) {
            await expect(myAccount.connect(attacker).UpdateCommitment(copy, attackersCommitment), name)
                .to.be.revertedWith("Invalid proof");
        }

        // Anyone may relay the owner's rotation, but only to the commitment it was made for, and only once.
        await (await myAccount.connect(attacker).UpdateCommitment(proof, ownersCommitment)).wait();
        expect(await myAccount.GetCommitment()).to.be.equal(ownersCommitment);
        await expect(myAccount.UpdateCommitment(proof, ownersCommitment)).to.be.revertedWith("Invalid proof");
    });

    // countId must move only together with the commitment, or clients derive the wrong value and get locked out.
    it("Should not let anyone change countId outside UpdateCommitment", async () => {
        const attacker = await ethers.provider.getSigner(2);
        const countIdBefore = await myAccount.GetCountId();

        const increaseCountId = ethers.id("IncreaseCountId()").slice(0, 10); // selector of the removed public function
        await expect(attacker.sendTransaction({ to: await myAccount.getAddress(), data: increaseCountId })).to.be.reverted;

        expect(await myAccount.GetCountId()).to.be.equal(countIdBefore);
    });

    // The Commitment module is its own contract: calling it directly must not skip the account's checks.
    it("Should reject commitment updates that bypass the account", async () => {
        const attacker = await ethers.provider.getSigner(2);
        const commitmentModule = await ethers.getContractAt("Commitment", await myAccount.commitmentModule());
        const commitmentBefore = await myAccount.GetCommitment();

        await expect(
            commitmentModule.connect(attacker).UpdateCommitment(await anotherMembersCommitment())
        ).to.be.revertedWith("Commitment: caller is not the owner");

        expect(await myAccount.GetCommitment()).to.be.equal(commitmentBefore);
        expect(await commitmentModule.owner()).to.be.equal(await myAccount.getAddress());
    });

    // execute() only accepts calls from the EntryPoint; tests call it as the EntryPoint via impersonation.
    async function asEntryPoint() {
        await ethers.provider.send("hardhat_impersonateAccount", [entryPoint]);
        await ethers.provider.send("hardhat_setBalance", [entryPoint, "0x56BC75E2D63100000"]); // 100 ETH for gas
        return ethers.getSigner(entryPoint);
    }

    it('Should reject execute from anyone other than the EntryPoint', async () => {
        const signer = await ethers.provider.getSigner(0);
        const attacker = await ethers.provider.getSigner(2);
        await (await signer.sendTransaction({ to: await myAccount.getAddress(), value: ethers.parseEther("1") })).wait();

        await expect(
            myAccount.connect(attacker).execute(attacker.address, ethers.parseEther("1"), '0x')
        ).to.be.revertedWith("account: not from EntryPoint");
        await expect(
            myAccount.connect(attacker).execute(ethers.ZeroAddress, 0, '0x00')
        ).to.be.revertedWith("account: not from EntryPoint");
    })

    it('Should be able to call transfer via the EntryPoint', async () => {

        // signer -> myAccount -> signer1
        const signer = await ethers.provider.getSigner(0);
        const signer1 = await ethers.provider.getSigner(1);
        const myAccountAddress = await myAccount.getAddress();

        // Send 10 ETH to myAccount
        await (await signer.sendTransaction({ to: myAccountAddress, value: ethers.parseEther("10") })).wait();

        // Send 1 ETH from myAccount to signer1
        const balanceBefore = await ethers.provider.getBalance(signer1.address);
        await (await myAccount.connect(await asEntryPoint()).execute(signer1.address, ethers.parseEther("1"), '0x')).wait();

        const balanceAfter = await ethers.provider.getBalance(signer1.address);
        expect(balanceAfter - balanceBefore).to.be.equal(ethers.parseEther("1"));
    })

    it('Should be able to deploy a new contract via the EntryPoint', async () => {
        const signer = await ethers.provider.getSigner(0);
        const myAccountAddress = await myAccount.getAddress();

        await (await signer.sendTransaction({ to: myAccountAddress, value: ethers.parseEther("10") })).wait();

        const userDataContract = await ethers.getContractFactory("UserData");
        const verifierAddress = await verifier.getAddress();
        const commitment = await computeCommitment(deriveUserDataSecret(secret));
        const deployUserData = await userDataContract.getDeployTransaction(verifierAddress, commitment, "My User Data");

        await (await myAccount.connect(await asEntryPoint()).execute(ethers.ZeroAddress, ethers.parseEther("0"), deployUserData.data)).wait();

        const filter = myAccount.filters.ContractDeployed();
        const events = await myAccount.queryFilter(filter);
        expect(events.length).to.be.equal(1);
        expect(events[0].args.newContract).to.be.a.properAddress;

    });

    // The full flow: proof made for the userOpHash -> preVerifySignature -> EntryPoint.handleOps -> execute.
    it("Should run a UserOperation whose proof was made for its userOpHash", async () => {
        const [owner] = await ethers.getSigners();
        const recipient = ethers.Wallet.createRandom().address;
        const op = await buildUserOp(entryPointContract, await myAccount.getAddress(),
            myAccount.interface.encodeFunctionData("execute", [recipient, ethers.parseEther("0.5"), "0x"]));
        const userOpHash = await entryPointContract.getUserOpHash(op);
        const proof = await commitmentProof(await currentValue(), messageFromHash(userOpHash));

        await (await myAccount.preVerifySignature(proof, userOpHash)).wait();
        await (await myAccount.preVerifySignature(proof, userOpHash)).wait(); // repeating (e.g. front-running) is a no-op
        await (await entryPointContract.handleOps([op], owner.address)).wait();

        expect(await ethers.provider.getBalance(recipient)).to.equal(ethers.parseEther("0.5"));
    });

    // The PoC attack: take a used proof, re-encode it, and attach it to your own operation.
    it("Should not let a proof (or a re-encoded copy) authorize another UserOperation", async () => {
        const attacker = await ethers.provider.getSigner(2);
        const account = await myAccount.getAddress();
        const opTo = async (to) => buildUserOp(entryPointContract, account,
            myAccount.interface.encodeFunctionData("execute", [to, ethers.parseEther("1"), "0x"]));

        const ownersOp = await opTo(ethers.Wallet.createRandom().address);
        const proof = await commitmentProof(await currentValue(), messageFromHash(await entryPointContract.getUserOpHash(ownersOp)));

        const attackersOp = await opTo(attacker.address);
        const attackersHash = await entryPointContract.getUserOpHash(attackersOp);
        const copies = { "as is": proof, ...(await proofVariants(proof, "commitment")) };
        for (const [name, copy] of Object.entries(copies)) {
            await expect(myAccount.connect(attacker).preVerifySignature(copy, attackersHash), name)
                .to.be.revertedWith("Invalid proof");
        }
        expect(await myAccount.verifiedOps(attackersHash)).to.equal(false);
        await expect(entryPointContract.connect(attacker).handleOps([attackersOp], attacker.address)).to.be.reverted; // AA24 signature error
    });
});
